import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBackend, probeHealth, reconcilePid } from "../lib/backend-manager.mjs";

function harness(opt = {}) {
  const root = mkdtempSync(join(tmpdir(), "mgbe-"));
  const runtime = join(root, "rt");
  const data = join(root, "data");
  mkdirSync(runtime);
  mkdirSync(data);
  writeFileSync(join(data, "sentinel.txt"), "keep");
  const info = {
    origin: "http://127.0.0.1:18083",
    binPath: join(data, "bin", "gemini-web2api-go.exe"),
    pidFile: join(runtime, "backend.pid"),
    lockFile: join(runtime, "backend.lock"),
    dbPath: join(data, "gemini.db"),
  };
  const snap = () => ({ files: readdirSync(data).sort().join(","), mtime: statSync(data).mtimeMs });
  const before = snap();
  const children = [];
  const kills = [];
  let healthy = opt.healthy === true;
  const deps = {
    state: {}, graceMs: 5, pollMs: 10, readyTimeoutMs: 2000, lockStaleMs: 30000,
    probeFn: async () => healthy,
    isAliveFn: () => false,
    sleepFn: (ms) => new Promise((r) => { setTimeout(r, Math.min(ms, 5)); }),
    killFn: (child) => { kills.push(child); },
    spawnFn(bin, args, opts) {
      const child = {
        pid: 7100 + children.length, bin, args, opts, killed: false, unrefed: false,
        unref() { child.unrefed = true; }, kill() { child.killed = true; },
      };
      children.push(child);
      if (opt.upOnSpawn) healthy = true;
      return child;
    },
  };
  return { info, snap, before, children, kills, deps };
}

async function finish(h, run) {
  const root = join(h.info.pidFile, "..", "..");
  try { await run(); assert.deepEqual(h.snap(), h.before); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("probeHealth is true on any response and false on throw", { timeout: 2000 }, async () => {
  let url = "";
  assert.equal(await probeHealth("http://127.0.0.1:18083/", 40, {
    fetchImpl: async (u) => { url = u; return { status: 503 }; },
  }), true);
  assert.equal(url, "http://127.0.0.1:18083/v1/models");
  assert.equal(await probeHealth("http://127.0.0.1:9", 20, {
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  }), false);
});

test("healthy 18083 is reused with zero spawn and no pid write", { timeout: 2000 }, async () => {
  const h = harness({ healthy: true });
  await finish(h, async () => {
    assert.deepEqual(await reconcilePid(h.info, h.deps), { state: "reused" });
    assert.deepEqual(await ensureBackend(h.info, h.deps), { pid: null, spawnCount: 0, state: "reused" });
    assert.equal(h.children.length, 0);
    assert.equal(h.kills.length, 0);
    assert.equal(existsSync(h.info.pidFile), false);
    assert.equal(existsSync(h.info.lockFile), false);
  });
});

test("five cold starts spawn once and leave backendDataDir unchanged", { timeout: 2000 }, async () => {
  const h = harness({ upOnSpawn: true });
  await finish(h, async () => {
    assert.deepEqual(await reconcilePid(h.info, h.deps), { state: "absent" });
    const ps = Array.from({ length: 5 }, () => ensureBackend(h.info, h.deps));
    assert.equal(new Set(ps).size, 1);
    const outs = await Promise.all(ps);
    assert.equal(h.children.length, 1);
    const pid = h.children[0].pid;
    for (const out of outs) assert.deepEqual(out, { pid, spawnCount: 1, state: "started" });
    assert.equal(readFileSync(h.info.pidFile, "utf8"), `${pid}\n`);
    assert.equal(h.children[0].unrefed, true);
    assert.equal(h.children[0].opts.detached, true);
    assert.equal(h.children[0].opts.windowsHide, true);
    assert.equal(existsSync(h.info.lockFile), false);
    assert.equal(h.kills.length, 0);
  });
});

test("dead pid is cleared then ensureBackend writes a new pid", { timeout: 2000 }, async () => {
  const h = harness({ upOnSpawn: true });
  writeFileSync(h.info.pidFile, "42\n");
  const seen = [];
  h.deps.isAliveFn = (pid) => { seen.push(pid); return false; };
  await finish(h, async () => {
    assert.deepEqual(await reconcilePid(h.info, h.deps), { state: "stale_cleaned" });
    assert.deepEqual(seen, [42]);
    assert.equal(existsSync(h.info.pidFile), false);
    const out = await ensureBackend(h.info, h.deps);
    assert.equal(out.state, "started");
    assert.equal(readFileSync(h.info.pidFile, "utf8"), `${out.pid}\n`);
    assert.equal(h.kills.length, 0);
  });
});

test("living pid stays unkilled when the port never returns", { timeout: 2000 }, async () => {
  const h = harness();
  writeFileSync(h.info.pidFile, "42\n");
  const waits = [];
  let n = 0;
  h.deps.isAliveFn = () => true;
  h.deps.graceMs = 5;
  h.deps.sleepFn = async (ms) => { waits.push(ms); };
  h.deps.probeFn = async () => ++n >= 4;
  await finish(h, async () => {
    const out = await ensureBackend(h.info, h.deps);
    assert.equal(out.state, "started");
    assert.equal(h.kills.length, 0);
    assert.equal(h.children.length, 1);
    assert.equal(h.children[0].killed, false);
    assert.deepEqual(waits, [5]);
    assert.notEqual(readFileSync(h.info.pidFile, "utf8"), "42\n");
  });
});

test("missing exe rejects without uncaught and clears pid and lock", { timeout: 5000 }, async () => {
  const h = harness();
  const deps = { ...h.deps, readyTimeoutMs: 800 };
  delete deps.spawnFn;
  const crashes = [];
  const onEx = (err) => { crashes.push(err); };
  const onRe = (reason) => { crashes.push(reason); };
  process.on("uncaughtException", onEx);
  process.on("unhandledRejection", onRe);
  try {
    await finish(h, async () => {
      await assert.rejects(() => ensureBackend(h.info, deps), /backend spawn failed/);
      await new Promise((r) => { setTimeout(r, 100); });
      assert.equal(crashes.length, 0);
      assert.equal(existsSync(h.info.pidFile), false);
      assert.equal(existsSync(h.info.lockFile), false);
    });
  } finally {
    process.off("uncaughtException", onEx);
    process.off("unhandledRejection", onRe);
  }
});

test("ready timeout stops the child and removes pid and lock", { timeout: 2000 }, async () => {
  const h = harness();
  let clock = 0;
  h.deps.probeFn = async () => false;
  h.deps.nowFn = () => clock;
  h.deps.sleepFn = async (ms) => { clock += ms; };
  h.deps.readyTimeoutMs = 150;
  h.deps.pollMs = 10;
  await finish(h, async () => {
    await assert.rejects(() => ensureBackend(h.info, h.deps), /backend start timeout after 150ms/);
    assert.equal(h.children.length, 1);
    assert.equal(h.children[0].killed, true);
    assert.equal(h.kills.length, 1);
    assert.equal(existsSync(h.info.pidFile), false);
    assert.equal(existsSync(h.info.lockFile), false);
  });
});

test("spawn passes -config/-db, cwd and API_KEY/ADMIN_TOKEN from info", { timeout: 2000 }, async () => {
  const h = harness();
  h.info.configPath = join(h.info.dbPath, "..", "config.json");
  h.info.apiKey = "gw_test_key_value";
  h.info.adminToken = "4d_test_token";
  let got = null;
  h.deps.spawnFn = (bin, args, opts) => {
    got = { bin, args, opts };
    const child = { pid: 7300, unref() {}, kill() {}, on() {} };
    h.children.push(child);
    h.deps.probeFn = async () => true;
    return child;
  };
  await finish(h, async () => {
    await ensureBackend(h.info, h.deps);
    assert.deepEqual(got.args, ["-config", h.info.configPath, "-db", h.info.dbPath]);
    assert.equal(got.opts.cwd, join(h.info.dbPath, ".."));
    assert.equal(got.opts.detached, true);
    assert.equal(got.opts.env.API_KEY, "gw_test_key_value");
    assert.equal(got.opts.env.ADMIN_TOKEN, "4d_test_token");
  });
});
