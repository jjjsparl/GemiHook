import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKEND_RELEASE, binaryAsset, ensureProvisioned, sha256File } from "../lib/provision.mjs";
import { readLocalBackendInfo } from "../lib/config.mjs";
import GeminiWebShellPlugin from "../index.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const man = (sum) => ({
  version: "4.35.0-magpie.1", repository: "example/repo", tag: "backend-vtest",
  binaries: { "win32-x64": { asset: "app.exe", sha256: sum } },
});
const fresh = () => mkdtempSync(join(tmpdir(), "mgprov-"));
const done = (dir) => rmSync(dir, { recursive: true, force: true });
const opts = (fetchFn, manifest) => ({ fetchFn, manifest, platform: "win32", arch: "x64", downloadTimeoutMs: 1000 });
const binOf = (dir) => join(dir, "bin", "gemini-web2api-go.exe");
const mode600 = (file) => {
  const bits = statSync(file).mode & 0o777;
  assert.equal(process.platform === "win32" ? bits & 0o600 : bits, 0o600);
};
const noTmp = (dir) => assert.deepEqual(readdirSync(join(dir, "bin")).filter((n) => n.includes(".tmp-")), []);

test("empty dir creates files once and the second call is a no-op", async () => {
  const dir = fresh();
  const body = Buffer.from("fresh-bin");
  const manifest = man(sha(body));
  let hits = 0;
  const fetchFn = async (url) => {
    hits += 1;
    assert.equal(url, binaryAsset("win32", "x64", manifest).url);
    return new Response(body, { status: 200 });
  };
  try {
    const first = await ensureProvisioned(dir, opts(fetchFn, manifest));
    assert.equal(first.installed, true);
    assert.equal(first.verified, true);
    assert.equal(first.createdConfig, true);
    assert.equal(first.createdSecrets, true);
    assert.equal(first.version, "4.35.0-magpie.1");
    assert.equal(first.binPath, binOf(dir));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), {
      host: "127.0.0.1", port: 18083, log_requests: false, multi_turn: false, temporary_chat: true, strict_model: true,
    });
    const sec = JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8"));
    assert.match(sec.apiKey, /^gw_[0-9a-f]{64}$/);
    assert.match(sec.adminToken, /^[0-9a-f]{64}$/);
    mode600(join(dir, "secrets.json"));
    assert.equal(sha256File(binOf(dir)), sha(body));
    const snap = ["config.json", "secrets.json"].map((n) => readFileSync(join(dir, n)));
    const bin = readFileSync(binOf(dir));
    const second = await ensureProvisioned(dir, opts(fetchFn, manifest));
    assert.equal(second.installed, false);
    assert.equal(second.createdConfig, false);
    assert.equal(second.createdSecrets, false);
    assert.deepEqual(["config.json", "secrets.json"].map((n) => readFileSync(join(dir, n))), snap);
    assert.deepEqual(readFileSync(binOf(dir)), bin);
    assert.equal(hits, 1);
  } finally { done(dir); }
});

test("existing config secrets and binary are kept; bad hash is not replaced", async () => {
  const dir = fresh();
  const body = Buffer.from("kept-bin");
  const cfg = '{"host":"127.0.0.1","port":18084,"extra":1}\n';
  const sec = '{"apiKey":"legacy-key"}\n';
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "config.json"), cfg);
  writeFileSync(join(dir, "secrets.json"), sec);
  writeFileSync(binOf(dir), body);
  const fetchFn = async () => { throw new Error("download should not run"); };
  try {
    const info = readLocalBackendInfo(dir, join(dir, "rt"));
    assert.equal(info.adminToken, undefined);
    assert.equal(info.apiKey, "legacy-key");
    const out = await ensureProvisioned(dir, opts(fetchFn, man(sha(body))));
    assert.equal(out.installed, false);
    assert.equal(out.createdConfig, false);
    assert.equal(out.createdSecrets, false);
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), cfg);
    assert.equal(readFileSync(join(dir, "secrets.json"), "utf8"), sec);
    assert.equal(readLocalBackendInfo(dir).adminToken, undefined);
    writeFileSync(binOf(dir), Buffer.from("tampered"));
    await assert.rejects(() => ensureProvisioned(dir, opts(fetchFn, man(sha(body)))), /provision stage: verify/);
    assert.equal(readFileSync(binOf(dir), "utf8"), "tampered");
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: "legacy-key", adminToken: "tok" }));
    assert.equal(readLocalBackendInfo(dir).adminToken, "tok");
  } finally { done(dir); }
});

test("bad download does not land, keeps old bytes, drops temps, and hides secrets", async () => {
  const dir = fresh();
  const old = Buffer.from("old-bin");
  const apiKey = `gw_${"ab".repeat(32)}`;
  const adminToken = "cd".repeat(32);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey, adminToken }));
  writeFileSync(binOf(dir), old);
  const manifest = man(sha(Buffer.from("new-bin")));
  let hits = 0;
  const fetchFn = async () => { hits += 1; return new Response("nope", { status: 404 }); };
  try {
    await assert.rejects(() => ensureProvisioned(dir, opts(fetchFn, manifest)), (err) => {
      assert.match(err.message, /provision stage: verify/);
      assert.equal(`${err.message} ${err}`.includes(apiKey), false);
      assert.equal(`${err.message} ${err}`.includes(adminToken), false);
      return true;
    });
    assert.equal(hits, 0);
    assert.deepEqual(readFileSync(binOf(dir)), old);
    rmSync(binOf(dir));
    await assert.rejects(() => ensureProvisioned(dir, opts(fetchFn, manifest)), (err) => {
      assert.match(err.message, /provision stage: download/);
      assert.match(err.message, /404/);
      assert.equal(err.message.includes(apiKey) || err.message.includes(adminToken), false);
      return true;
    });
    assert.equal(hits, 1);
    assert.equal(exists(binOf(dir)), false);
    noTmp(dir);
    const bad = async () => new Response(Buffer.from("wrong"), { status: 200 });
    await assert.rejects(() => ensureProvisioned(dir, opts(bad, manifest)), /provision stage: verify/);
    assert.equal(exists(binOf(dir)), false);
    noTmp(dir);
    assert.equal(JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8")).apiKey, apiKey);
  } finally { done(dir); }
});

function exists(path) {
  try { statSync(path); return true; } catch { return false; }
}

test("binaryAsset names the pinned asset and rejects unknown platforms", () => {
  const asset = binaryAsset("linux", "arm64");
  assert.equal(BACKEND_RELEASE.version, "4.35.0-magpie.1");
  assert.equal(asset.asset, "gemini-web2api-go_v4.35.0-magpie.1_linux_arm64");
  assert.equal(asset.sha256, "f3bef2da1a1f10c1b145b31a86dd6016bbb3efc680cd01b0011a8d8e7b71e079");
  assert.equal(asset.url, "https://github.com/BUKOWSKIREAL/magpie-gemini-web/releases/download/backend-v4.35.0-magpie.1/gemini-web2api-go_v4.35.0-magpie.1_linux_arm64");
  assert.throws(() => binaryAsset("freebsd", "x64"), (err) => {
    assert.match(err.message, /unsupported platform freebsd-x64/);
    assert.match(err.message, /darwin-arm64/);
    assert.match(err.message, /win32-arm64/);
    return true;
  });
});

test("empty data dir provisions once; broken config.json does not", async () => {
  const empty = fresh();
  const broken = fresh();
  const logs = [];
  const prev = console.error;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  try {
    let n = 0;
    let release;
    const gate = new Promise((res) => { release = res; });
    const plugin = await GeminiWebShellPlugin(null, {
      backendDataDir: empty, runtimeDir: join(empty, "rt"), manageBackend: true,
    }, {
      ensureProvisionedFn: () => { n += 1; return gate; },
      ensureBackendFn: async () => {},
    });
    assert.equal(plugin.provider.id, "gemini-web");
    for (let i = 0; i < 4 && n < 1; i += 1) await Promise.resolve();
    assert.equal(n, 1);
    release();
    await gate;
    await Promise.resolve();
    writeFileSync(join(broken, "config.json"), "{bad");
    let m = 0;
    const plugin2 = await GeminiWebShellPlugin(null, {
      backendDataDir: broken, runtimeDir: join(broken, "rt"), manageBackend: true,
    }, { ensureProvisionedFn: async () => { m += 1; } });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(m, 0);
    assert.equal(plugin2.provider.id, "gemini-web");
    assert.equal(readFileSync(join(broken, "config.json"), "utf8"), "{bad");
    assert.equal(logs.join("\n").includes("gw_"), false);
  } finally {
    console.error = prev;
    done(empty);
    done(broken);
  }
});
