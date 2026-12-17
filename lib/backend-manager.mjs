import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
const rootSlot = { inflight: null };

function rm(file) {
  try { unlinkSync(file); } catch (e) { if (e?.code !== "ENOENT") throw e; }
}

function readPid(file) {
  try {
    const n = Number(String(readFileSync(file, "utf8")).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}

function aliveDefault(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

function delay(ms) { return new Promise((resolve) => { setTimeout(resolve, ms); }); }

function prober(deps) {
  return deps.probeFn ?? ((origin) => probeHealth(origin, deps.timeoutMs ?? 1500, deps));
}

export async function probeHealth(origin, timeoutMs = 1500, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    await fetchImpl(`${String(origin).replace(/\/+$/, "")}/v1/models`, { signal: ctrl.signal });
    return true;
  } catch { return false; } finally { clearTimeout(timer); }
}

export async function reconcilePid(info, deps = {}, aliveArg) {
  if (typeof deps === "function") deps = { probeFn: deps, isAliveFn: aliveArg };
  const probe = prober(deps);
  const alive = deps.isAliveFn ?? aliveDefault;
  const sleep = deps.sleepFn ?? delay;
  if (await probe(info.origin)) return { state: "reused" };
  if (!existsSync(info.pidFile)) return { state: "absent" };
  const pid = readPid(info.pidFile);
  if (pid != null && await alive(pid)) {
    await sleep(deps.graceMs ?? 1500);
    if (await probe(info.origin)) return { state: "reused" };
  }
  rm(info.pidFile);
  return { state: "stale_cleaned" };
}

function acquire(lockFile, staleMs, now) {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let i = 0; i < 4; i += 1) {
    try { closeSync(openSync(lockFile, "wx")); return true; } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      let fresh = false;
      try { fresh = now() - statSync(lockFile).mtimeMs < staleMs; } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw err;
      }
      if (fresh) return false;
      try { unlinkSync(lockFile); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    }
  }
  return false;
}

async function untilHealthy(info, deps, limit) {
  const probe = prober(deps);
  const sleep = deps.sleepFn ?? delay;
  const now = deps.nowFn ?? Date.now;
  const step = deps.pollMs ?? 100;
  const t0 = now();
  for (;;) {
    if (await probe(info.origin)) return true;
    if (now() - t0 >= limit) return false;
    await sleep(step);
  }
}

function stopChild(child, deps) {
  try { (deps.killFn ?? ((c) => c?.kill?.()))(child); } catch {}
  if (deps.killFn) try { child?.kill?.(); } catch {}
}

async function run(info, deps) {
  if ((await reconcilePid(info, deps)).state === "reused") {
    return { pid: readPid(info.pidFile), spawnCount: 0, state: "reused" };
  }
  const ready = deps.readyTimeoutMs ?? 15000;
  const now = deps.nowFn ?? Date.now;
  let owned = false;
  try {
    owned = acquire(info.lockFile, deps.lockStaleMs ?? 30000, now);
    if (!owned) {
      if (!(await untilHealthy(info, deps, ready))) throw new Error(`backend start timeout after ${ready}ms`);
      return { pid: readPid(info.pidFile), spawnCount: 0, state: "reused" };
    }
    if (await prober(deps)(info.origin)) return { pid: readPid(info.pidFile), spawnCount: 0, state: "reused" };
    const spawnFn = deps.spawnFn ?? spawn;
    const args = Array.isArray(deps.args) ? deps.args : backendArgs(info);
    const child = spawnFn(info.binPath, args, {
      detached: true, stdio: "ignore", windowsHide: true, cwd: deps.cwd ?? backendCwd(info),
      env: { ...process.env, ...backendEnv(info) },
    });
    const spawnFailed = new Promise((_, reject) => {
      if (child && typeof child.on === "function") {
        child.on("error", (err) => {
          reject(new Error(`backend spawn failed: ${err?.message ?? err}`));
        });
      }
    });
    const spawnResult = spawnFailed.then(() => ({}), (err) => ({ err }));
    if (!child || typeof child.pid !== "number") throw new Error("backend spawn failed");
    if (typeof child.unref === "function") child.unref();
    mkdirSync(dirname(info.pidFile), { recursive: true });
    writeFileSync(info.pidFile, `${child.pid}\n`);
    const outcome = await Promise.race([
      untilHealthy(info, deps, ready).then((ok) => ({ ok })),
      spawnResult,
    ]);
    if (outcome.err) {
      stopChild(child, deps);
      rm(info.pidFile);
      throw outcome.err;
    }
    if (!outcome.ok) {
      stopChild(child, deps);
      rm(info.pidFile);
      throw new Error(`backend start timeout after ${ready}ms`);
    }
    return { pid: child.pid, spawnCount: 1, state: "started" };
  } finally { if (owned) rm(info.lockFile); }
}

// Arguments that make the Go backend use the data dir our info points at.
// Without them the binary falls back to ./data/gemini.db on port 8083.
function backendArgs(info) {
  const out = [];
  if (info.configPath) out.push("-config", info.configPath);
  if (info.dbPath) out.push("-db", info.dbPath);
  return out;
}

// The Go backend locks its /v1 key from API_KEY/ADMIN_TOKEN (or --api-key/--admin-token)
// when given; otherwise it uses the mutable kv row in gemini.db, which is not necessarily
// the secrets.json key our auth hands out. Pass the secrets' pair so both sides agree.
function backendEnv(info) {
  const env = {};
  if (info.apiKey) env.API_KEY = String(info.apiKey);
  if (info.adminToken) env.ADMIN_TOKEN = String(info.adminToken);
  return env;
}

function backendCwd(info) {
  // Run inside the data dir so any relative default of the backend stays there.
  const db = info.dbPath ? String(info.dbPath) : "";
  if (!db) return undefined;
  return dirname(db);
}

export function ensureBackend(info, deps = {}) {
  const slot = deps.state ?? rootSlot;
  if (slot.inflight) return slot.inflight;
  slot.inflight = run(info, deps).finally(() => { slot.inflight = null; });
  return slot.inflight;
}
