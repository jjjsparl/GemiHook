import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REQUIRED_COOKIES, parseCookieInput, importCookie, adminCall } from "../lib/login.mjs";
import GeminiWebShellPlugin from "../index.mjs";

const NAMES = REQUIRED_COOKIES;
const VAL = Object.fromEntries(NAMES.map((name, i) => [name, `cv-${name.length}-${i}-unique`]));
const KEY = "gw-test-api-key-unique";
const ADM = "adm-test-token-unique";
function canon(names = NAMES) {
  return names.map((name) => `${name}=${VAL[name]}`).join("; ");
}
function header(names = NAMES) {
  return names.map((name) => `${name}=${VAL[name]}`).join("; ");
}
function rows(extra = "") {
  const lines = NAMES.map((name) => `${name}\t${VAL[name]}\t.google.com\t/`);
  lines.splice(1, 0, `NID\t${VAL.SID}-drop\texample.com\t/`);
  lines.push(`${NAMES[0]}\tsecond-value\tgoogle.com`);
  return `${extra}${lines.join("\n")}`;
}
function leak(text) {
  assert.equal(text.includes(VAL.SID), false);
  assert.equal(text.includes(VAL.OSID), false);
  assert.equal(text.includes(VAL["__Secure-1PSID"]), false);
  assert.equal(text.includes(KEY), false);
  assert.equal(text.includes(ADM), false);
}
function http(handler) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const path = String(url).split("/admin/api/")[1];
    calls.push({ path, method: init.method, body: init.body, headers: init.headers, redirect: init.redirect, signal: init.signal });
    const hit = await handler(path, init, calls);
    if (hit instanceof Error) throw hit;
    return { status: hit.status ?? 200, async text() { return JSON.stringify(hit.json ?? {}); } };
  };
  return { calls, fetchFn };
}
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "mglogin-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: KEY, adminToken: ADM }));
  const opts = { backendDataDir: dir, runtimeDir: join(dir, "rt"), manageBackend: false };
  return Promise.resolve(run(opts, dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("four paste formats, missing names, authuser bounds", () => {
  const quoted = `"cookie: ${header()}"`;
  assert.equal(parseCookieInput(quoted).cookie, canon());
  assert.equal(parseCookieInput(`cookie: "${header()}"`).cookie, canon());
  assert.equal(parseCookieInput(quoted).authuser, 0);
  const tab = parseCookieInput(rows());
  assert.equal(tab.cookie, canon());
  assert.equal(tab.cookie.includes("second-value"), false);
  assert.equal(tab.cookie.includes("drop"), false);
  const arr = NAMES.map((name) => ({ name, value: VAL[name], domain: "gemini.google.com" }));
  arr.push({ name: "NID", value: "drop-json", domain: "evil.com" });
  arr.push({ name: "NID", value: "kept-extra" });
  const parsedArr = parseCookieInput(JSON.stringify(arr));
  assert.equal(parsedArr.cookie, `${canon()}; NID=kept-extra`);
  const wrapped = parseCookieInput(JSON.stringify({ cookie: header(), authuser: "4" }));
  assert.equal(wrapped.cookie, canon());
  assert.equal(wrapped.authuser, 4);
  const flat = { authuser: 1 };
  for (const name of NAMES) flat[name] = VAL[name];
  assert.deepEqual(parseCookieInput(flat), { cookie: canon(), authuser: 1 });
  const bad = header(NAMES.filter((name) => name !== "OSID" && name !== "__Secure-1PSID"));
  assert.throws(() => parseCookieInput(bad), (err) => {
    assert.match(err.message, /缺少 __Secure-1PSID、OSID/);
    assert.match(err.message, /Network 面板/);
    leak(err.message);
    return true;
  });
  assert.throws(() => parseCookieInput(JSON.stringify({ cookie: header(), authuser: 10 })), /authuser/);
  assert.throws(() => parseCookieInput(JSON.stringify({ cookie: header(), authuser: "1.5" })), /authuser/);
  const dirty = JSON.stringify([{ name: "SID", value: `${VAL.SID};\u0001`, domain: ".google.com" }]);
  assert.throws(() => parseCookieInput(dirty), (err) => {
    leak(err.message);
    assert.equal(err.message.includes(";"), false);
    return true;
  });
});

test("importCookie posts then checks", async () => {
  const { calls, fetchFn } = http(async (path, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${ADM}`);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    if (path === "cookies") {
      const body = JSON.parse(init.body);
      assert.equal(body.cookie, canon());
      assert.equal(body.note, "Added by Magpie one-click setup");
      assert.equal(body.authuser, 0);
      assert.match(body.label, /^Magpie \d{4}-\d{2}-\d{2}$/);
      assert.equal(init.headers["Content-Type"], "application/json");
      return { json: { id: 7 } };
    }
    assert.equal(path, "cookies/7/check");
    return { json: { ok: true, detail: "ready" } };
  });
  const out = await importCookie("http://127.0.0.1:18083", ADM, { cookie: canon(), authuser: 0 }, { fetchFn, secrets: [KEY] });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST cookies", "POST cookies/7/check"]);
  assert.deepEqual(out, { id: 7, detail: "ready" });
});

test("failed check rolls back and keeps the original reason", async () => {
  const cookie = canon();
  const detail = `rejected ${VAL.OSID} ${ADM} ${KEY}`;
  const soft = http(async (path) => {
    if (path === "cookies") return { json: { id: 3 } };
    if (path === "cookies/3/check") return { json: { ok: false, detail, error: `bad ${VAL.SID}` } };
    assert.equal(path, "cookies/3");
    return { json: { ok: true } };
  });
  await assert.rejects(() => importCookie("http://127.0.0.1:9", ADM, { cookie, authuser: 0 }, { fetchFn: soft.fetchFn, secrets: [KEY] }), (err) => {
    assert.match(err.message, /rejected/);
    assert.equal(err.message.includes("rollback failed"), false);
    leak(err.message);
    return true;
  });
  assert.deepEqual(soft.calls.map((c) => `${c.method} ${c.path}`), ["POST cookies", "POST cookies/3/check", "DELETE cookies/3"]);
  const blown = http(async (path) => {
    if (path === "cookies") return { json: { id: 4 } };
    if (path === "cookies/4/check") throw Object.assign(new Error(`down ${cookie} ${ADM} ${KEY}`), { name: "Error" });
    throw new Error(`delete ${ADM} ${KEY} ${VAL.SID}`);
  });
  await assert.rejects(() => importCookie("http://127.0.0.1:9", ADM, { cookie, authuser: 0 }, { fetchFn: blown.fetchFn, secrets: [KEY] }), (err) => {
    assert.match(err.message, /无法连接后端/);
    assert.match(err.message, /rollback failed/);
    leak(err.message);
    return true;
  });
  assert.equal(blown.calls.at(-1).method, "DELETE");
  const bare = http(async () => ({ status: 500, json: { error: `nope ${ADM}` } }));
  await assert.rejects(() => adminCall("http://127.0.0.1:9", ADM, "GET", "cookies", undefined, { fetchFn: bare.fetchFn }), (err) => {
    assert.match(err.message, /nope/);
    assert.equal(err.message.includes(ADM), false);
    return true;
  });
  const slow = http(async () => { throw Object.assign(new Error(`late ${ADM}`), { name: "TimeoutError" }); });
  await assert.rejects(
    () => adminCall("http://127.0.0.1:9", ADM, "POST", "cookies/1/check", undefined, { fetchFn: slow.fetchFn, timeoutMs: 60000 }),
    /后端 60 秒内没完成检测/,
  );
});

test("oauth authorize callback succeeds or returns a redacted failure", () => fixture(async (opts) => {
  const { fetchFn } = http(async (path) => (path === "cookies" ? { json: { id: 9 } } : { json: { ok: true, detail: "ok" } }));
  const plugin = await GeminiWebShellPlugin(null, opts, { fetchFn });
  const oauth = plugin.auth.methods.find((m) => m.type === "oauth");
  const remote = plugin.auth.methods.find((m) => m.label.startsWith("连接已有"));
  assert.equal(plugin.auth.methods[0].label, "Connect local Gemini Web");
  assert.equal((await plugin.auth.methods[0].authorize()).metadata.baseURL, "http://127.0.0.1:18083/v1");
  const session = await oauth.authorize({ authuser: "2" });
  assert.equal(session.url, "https://gemini.google.com/app");
  assert.equal(session.method, "code");
  assert.match(session.instructions, /无痕/);
  assert.match(session.instructions, /OSID/);
  assert.match(session.instructions, /退出登录/);
  assert.equal(typeof session.callback, "function");
  const ok = await session.callback(header());
  assert.equal(ok.type, "success");
  assert.equal(ok.key, KEY);
  assert.equal(ok.metadata.baseURL, "http://127.0.0.1:18083/v1");
  assert.equal(ok.metadata.account, 9);
  const badFetch = http(async (path) => (path === "cookies" ? { json: { id: 1 } } : { json: { ok: false, detail: `no ${VAL.OSID} ${ADM} ${KEY}` } }));
  const again = await GeminiWebShellPlugin(null, opts, { fetchFn: badFetch.fetchFn });
  const failed = await again.auth.methods.find((m) => m.type === "oauth").authorize();
  const denied = await failed.callback(header());
  assert.equal(denied.type, "failed");
  leak(denied.error);
  const linked = await remote.authorize({ key: "remote-key", baseURL: "http://127.0.0.1:19000/v1/" });
  assert.deepEqual(linked, { type: "success", key: "remote-key", metadata: { baseURL: "http://127.0.0.1:19000/v1" } });
}));
test("missing adminToken fails closed inside authorize", () => fixture(async (opts) => {
  writeFileSync(join(opts.backendDataDir, "secrets.json"), JSON.stringify({ apiKey: KEY }));
  const plugin = await GeminiWebShellPlugin(null, opts, {});
  assert.deepEqual(await plugin.auth.methods.find((m) => m.type === "oauth").authorize(), {
    type: "failed", error: "secrets.json 缺少 adminToken，请在 18083 admin 页管理",
  });
}));

test("authorize catches provision and backend failures without leaking secrets", () => fixture(async (opts) => {
  const managed = { ...opts, manageBackend: true };
  let seen = 0;
  const provisioning = await GeminiWebShellPlugin(null, managed, {
    ensureProvisionedFn: async (_dir, options) => {
      seen = options.downloadTimeoutMs;
      throw new Error(`provision ${KEY} ${ADM}`);
    },
    ensureBackendFn: async () => {},
  });
  const failed = await provisioning.auth.methods.find((m) => m.type === "oauth").authorize();
  assert.equal(seen, 120000);
  assert.equal(failed.type, "failed");
  leak(failed.error);
  const kicking = await GeminiWebShellPlugin(null, managed, {
    ensureProvisionedFn: async () => {},
    ensureBackendFn: async () => { throw new Error(`kick ${KEY} ${ADM}`); },
  });
  const kicked = await kicking.auth.methods.find((m) => m.type === "oauth").authorize();
  assert.equal(kicked.type, "failed");
  leak(kicked.error);
  assert.equal(typeof kicking.auth.loader, "function");
  assert.equal(typeof kicking.auth.usage, "function");
}));
test("empty data dir authorizes after provision and uses reread baseURL", () => fixture(async (opts) => {
  rmSync(join(opts.backendDataDir, "config.json"));
  rmSync(join(opts.backendDataDir, "secrets.json"));
  let binPath = "";
  const { fetchFn } = http(async (path) => (path === "cookies" ? { json: { id: 2 } } : { json: { ok: true } }));
  const plugin = await GeminiWebShellPlugin(null, { ...opts, manageBackend: true }, {
    fetchFn,
    ensureProvisionedFn: async (dir) => {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18084 }));
      writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: KEY, adminToken: ADM }));
    },
    ensureBackendFn: async (info) => { binPath = info.binPath; },
  });
  const session = await plugin.auth.methods.find((m) => m.type === "oauth").authorize();
  assert.equal(session.type, undefined);
  assert.equal(session.method, "code");
  assert.ok(session.url && session.instructions && session.callback);
  assert.ok(binPath);
  const ok = await session.callback(header());
  assert.equal(ok.metadata.baseURL, "http://127.0.0.1:18084/v1");
  assert.equal((await plugin.auth.methods[0].authorize()).metadata.baseURL, ok.metadata.baseURL);
  assert.equal((await plugin.auth.loader(async () => ({}))).baseURL, ok.metadata.baseURL);
}));
