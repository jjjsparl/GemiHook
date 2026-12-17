import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandHome, parseOptions, normalizeBaseURL, readLocalBackendInfo } from "../lib/config.mjs";
import { homedir } from "node:os";

const SECRET = "FAKE-SECRET-VALUE-123";

function temp(run) {
  const dir = mkdtempSync(join(tmpdir(), "mgcfg-"));
  try { return run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function noSecret(fn) {
  assert.throws(fn, (err) => {
    assert.equal(String(err && err.message).includes(SECRET), false);
    assert.equal(String(err).includes(SECRET), false);
    return true;
  });
}

test("defaults, normalized baseURL, pid and lock under .local", () => {
  assert.deepEqual(parseOptions(), {
    baseURL: "http://127.0.0.1:18083/v1", manageBackend: true,
    backendDataDir: "~/.local/share/magpie-gemini-web", runtimeDir: ".local",
    thinkingTimeoutMs: 90000, requestTimeoutMs: 180000, loopDetect: true,
    loopWindowLines: 12, loopRepeatThreshold: 4, repairToolJson: true,
    maxRepeatToolCalls: 3, defaultEffort: "", stripCitations: true,
    allowTools: true, allowImages: true, ipSlotFullRetryAfterMs: 900000,
  });
  assert.equal(normalizeBaseURL("http://127.0.0.1:18083/v1/"), "http://127.0.0.1:18083/v1");
  const raw = { baseURL: "https://example.com/v1/", manageBackend: false };
  const snap = { ...raw };
  const changed = parseOptions(raw);
  assert.deepEqual(raw, snap);
  assert.equal(changed.baseURL, "https://example.com/v1");
  temp((dir) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: "local-test-key" }));
    const info = readLocalBackendInfo(dir);
    assert.equal(info.baseURL, "http://127.0.0.1:18083/v1");
    assert.equal(info.pidFile, join(".local", "backend.pid"));
    assert.equal(info.lockFile, join(".local", "backend.lock"));
    assert.equal(info.binPath, join(dir, "bin", "gemini-web2api-go.exe"));
    assert.equal(info.dbPath, join(dir, "gemini.db"));
    const rt = join(dir, "run");
    const alt = readLocalBackendInfo(dir, rt);
    assert.equal(alt.pidFile, join(rt, "backend.pid"));
    assert.equal(alt.lockFile, join(rt, "backend.lock"));
    writeFileSync(join(dir, "config.json"), "{}");
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ api_key: "k2" }));
    assert.equal(readLocalBackendInfo(dir, rt).apiKey, "k2");
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ key: "k3" }));
    assert.equal(readLocalBackendInfo(dir).apiKey, "k3");
  });
});

test("rejects bad protocol, unknown fields, timeout order and ip slot bounds", () => {
  assert.throws(() => normalizeBaseURL("ftp://127.0.0.1/v1"));
  assert.throws(() => parseOptions({ baseURL: "file:///tmp/x" }));
  assert.throws(() => parseOptions({ nope: true }));
  assert.throws(() => parseOptions({ thinkingTimeoutMs: 200000, requestTimeoutMs: 100000 }));
  assert.throws(() => parseOptions({ ipSlotFullRetryAfterMs: 999 }));
  assert.throws(() => parseOptions({ ipSlotFullRetryAfterMs: 3600001 }));
  for (const n of [1000, 3600000]) assert.equal(parseOptions({ ipSlotFullRetryAfterMs: n }).ipSlotFullRetryAfterMs, n);
});

test("backend read errors never include secret fragments", () => {
  temp((dir) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
    noSecret(() => readLocalBackendInfo(dir));
    writeFileSync(join(dir, "secrets.json"), `{"apiKey":"${SECRET}"`);
    noSecret(() => readLocalBackendInfo(dir));
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ note: SECRET }));
    noSecret(() => readLocalBackendInfo(dir));
    writeFileSync(join(dir, "config.json"), `{"host":"${SECRET}"`);
    noSecret(() => readLocalBackendInfo(dir));
  });
});

test("expandHome expands ~ to the home dir and leaves other paths alone", () => {
  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("~/.local/share/magpie-gemini-web"), join(homedir(), ".local", "share", "magpie-gemini-web"));
  assert.equal(expandHome("~/x"), join(homedir(), "x"));
  assert.equal(expandHome("/abs/~/x"), "/abs/~/x");
  assert.equal(expandHome("relative/x"), "relative/x");
  assert.equal(expandHome("~user/x"), "~user/x");
});

test("readLocalBackendInfo resolves ~ paths to the real home dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "mghome-"));
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: "k-home" }));
    const info = readLocalBackendInfo(dir, join(dir, "rt"));
    assert.equal(info.configPath, join(dir, "config.json"));
    assert.equal(info.dbPath, join(dir, "gemini.db"));
    // "~" must never be joined as a literal folder name.
    let tildeErr = "";
    try { readLocalBackendInfo("~/definitely-not-a-real-dir-xyz", "~/definitely-not-a-real-rt"); }
    catch (e) { tildeErr = String(e.message); }
    assert.equal(tildeErr.includes("cannot read config.json"), true);
    assert.equal(tildeErr.includes("~"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
