import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureBackend, reconcilePid } from "../lib/backend-manager.mjs";
import { importCookie } from "../lib/login.mjs";
import { ensureProvisioned } from "../lib/provision.mjs";
import { applyRepeatGuard } from "../lib/repeat-guard.mjs";
import { guardStream } from "../lib/sse-guard.mjs";
import { repairCompletion, repairJsonText, repairSSEStream, repairToolCalls } from "../lib/tool-repair.mjs";
import { maybeConvertUsageLimit, readUsageWindows } from "../lib/usage-limit.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const enc = new TextEncoder();
const dec = new TextDecoder();
const EARLY = "2099-01-01T00:00:00.000Z";
const LATE = "2099-06-01T00:00:00.000Z";
const IP_BODY = "direct IP slot full: rph limit reached (configure proxies to scale)";
const load = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const tools = load("../tests/fixtures/real/malformed-tool-calls.json");
const streams = load("../tests/fixtures/real/sse-fault-streams.json");
const fx = (kind) => streams.find((row) => row.kind === kind);
const frame = (c) => enc.encode(c.startsWith(":") ? `${c}\n\n` : `data: ${c}\n\n`);
const framesOf = (rows) => rows.map(frame);
const chunk = (delta) => JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg, extra) => { const err = new Error(msg); err.extra = extra; throw err; };

function shanghai(iso) {
  const parts = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}
const fp = (dir) => `${Math.trunc(statSync(dir).mtimeMs)}|${readdirSync(dir).sort().map((n) => { const s = statSync(join(dir, n)); return `${n}:${s.size}:${Math.trunc(s.mtimeMs)}`; }).join(",")}`;
const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
const source = (frames, hold) => new ReadableStream({ async start(ctrl) { try { for (const part of frames) ctrl.enqueue(part); if (!hold) ctrl.close(); } catch { /* cancelled */ } } });
async function readAll(stream) {
  const reader = stream.getReader();
  let out = "";
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; out += dec.decode(value, { stream: true }); } return out + dec.decode(); }
  finally { reader.releaseLock(); }
}
async function guard(frames, opts, hold = false) {
  const ac = new AbortController();
  const t0 = Date.now();
  try {
    const { stream, controller } = guardStream(source(frames, hold), { requestTimeoutMs: 4000, ...opts, controller: ac });
    const out = await Promise.race([readAll(stream), wait(2500).then(() => fail("sse hang"))]);
    return { out, aborted: controller.signal.aborted, ms: Date.now() - t0 };
  } finally { ac.abort(); }
}
function assertStop(out, token) {
  const data = [...out.matchAll(/^data: (.*)$/gm)].map((m) => m[1]);
  const objs = data.filter((row) => row !== "[DONE]").map((row) => JSON.parse(row));
  const err = objs.find((row) => String(row.choices?.[0]?.delta?.content || "").includes(token));
  if (!err || err.choices[0].finish_reason !== "stop" || !data.includes("[DONE]")) fail(`stop ${token}`);
}
function call(name, args, id = name) {
  return { id, type: "function", function: { name, arguments: args } };
}
function round(calls) {
  return [{ role: "assistant", content: null, tool_calls: calls }, ...calls.map((item) => ({ role: "tool", tool_call_id: item.id, content: "ok" }))];
}
function repeat(messages) {
  const body = { model: "g", messages };
  const before = structuredClone(body);
  const applied = applyRepeatGuard(body, { maxRepeatToolCalls: 3 });
  const last = applied.body.messages.at(-1);
  if (!applied.outcome.triggered || applied.outcome.repeatCount < 3 || applied.outcome.action !== "inject_stop_hint") fail("repeat");
  if (last?.role !== "system" || !String(last.content).includes("停止重复")) fail("hint");
  if (applied.body.messages === body.messages || JSON.stringify(body) !== JSON.stringify(before)) fail("mutated messages");
}
async function quota(windows, label, iso) {
  const res = new Response("no content frame", { status: 502 });
  const out = await maybeConvertUsageLimit(res, async () => ({ user: "alice" }), async () => windows);
  const body = await out.json();
  const retry = Number(out.headers.get("retry-after"));
  if (out.status !== 429 || body.error.code !== "usage_limit_reached" || !(retry >= 60)) fail("429 quota");
  if (!body.error.message.includes(label) || !body.error.message.includes(shanghai(iso)) || !body.error.message.includes("Asia/Shanghai")) fail("zh time");
  if (res.bodyUsed) fail("body used");
}
async function ipSlot(header, expect) {
  let calls = 0;
  const headers = header == null ? {} : { "Retry-After": header };
  const res = new Response(IP_BODY, { status: 429, headers });
  const out = await maybeConvertUsageLimit(res, () => ({}), () => { calls += 1; throw new Error("no-db"); }, { ipSlotFullRetryAfterMs: 900000 });
  const body = await out.json();
  if (calls !== 0 || out.status !== 429 || body.error.code !== "ip_slot_full" || out.headers.get("retry-after") !== expect) fail(`ip ${expect}`);
  if (!body.error.message.includes("本地") || res.bodyUsed) fail("ip zh");
}
function openDb(used, name, resetsAt) {
  const src = temp("mghost-");
  const rt = temp("mgrt-");
  const dbPath = join(src, "gemini.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE usage_windows (name TEXT, used INTEGER, resets_at TEXT)");
  db.prepare("INSERT INTO usage_windows (name, used, resets_at) VALUES (?, ?, ?)").run(name, used, resetsAt);
  return { src, rt, dbPath, db };
}
function drop(box) { try { box.db.close(); } catch { /* already closed */ } rmSync(box.src, { recursive: true, force: true }); rmSync(box.rt, { recursive: true, force: true }); }
function sseTools(sse, name) {
  const events = [...sse.matchAll(/^data: (.*)$/gm)].map((m) => m[1]);
  const done = events.indexOf("[DONE]");
  if (done < 0) fail("sse done");
  const parsed = events.slice(0, done).map((line) => JSON.parse(line));
  const tool = parsed.flatMap((ev) => ev.choices?.[0]?.delta?.tool_calls || [])[0];
  if (!tool || tool.function.name !== name) fail("sse name");
  JSON.parse(tool.function.arguments);
  if (!parsed.some((ev) => ev.choices?.[0]?.finish_reason === "tool_calls")) fail("sse finish");
}
function harness() {
  const base = temp("mgbe-");
  const runtime = join(base, "rt");
  const data = join(base, "data");
  mkdirSync(runtime);
  mkdirSync(data);
  writeFileSync(join(data, "sentinel.txt"), "keep");
  const info = { origin: "http://127.0.0.1:18083", binPath: join(data, "bin", "gemini-web2api-go.exe"), pidFile: join(runtime, "backend.pid"), lockFile: join(runtime, "backend.lock") };
  const children = [];
  let healthy = false;
  const deps = {
    state: {}, graceMs: 1, pollMs: 1, readyTimeoutMs: 2000, lockStaleMs: 30000,
    probeFn: async () => healthy, isAliveFn: () => false, sleepFn: async () => {}, killFn: () => { deps.kills += 1; }, kills: 0,
    spawnFn() {
      const child = { pid: 8100 + children.length, unref() {}, kill() {}, on() {} };
      children.push(child);
      healthy = true;
      return child;
    },
  };
  return { base, info, data, children, deps, before: fp(data) };
}

const cases = [];
const add = (name, bucket, fn) => cases.push({ name, bucket, fn });
add("loop-fixture", "loop", async () => {
  const got = await guard(framesOf(fx("reasoning_loop").chunks), { thinkingTimeoutMs: 2000, loopWindowLines: 6, loopRepeatThreshold: 3 });
  if (!got.aborted || got.ms >= 2000) fail("loop abort");
  assertStop(got.out, "[thinking_loop_detected]");
});
add("loop-reasoning-field", "loop", async () => {
  const line = chunk({ reasoning: "same thought again" });
  const got = await guard(framesOf([line, line, line, line]), { thinkingTimeoutMs: 2000, loopWindowLines: 4, loopRepeatThreshold: 3 });
  if (!got.aborted) fail("loop field");
  assertStop(got.out, "[thinking_loop_detected]");
});
add("timeout-heartbeat", "timeout", async () => {
  const got = await guard(framesOf(fx("heartbeat_timeout").chunks), { thinkingTimeoutMs: 80, loopDetect: false }, true);
  if (!got.aborted || got.ms > 800) fail(`timeout ${got.ms}`);
  assertStop(got.out, "[thinking_timeout]");
});
add("timeout-ping-only", "timeout", async () => {
  const got = await guard(framesOf([": ping", ": ping", ": ping"]), { thinkingTimeoutMs: 60, loopDetect: false }, true);
  if (!got.aborted || got.ms > 800) fail(`ping ${got.ms}`);
  assertStop(got.out, "[thinking_timeout]");
});
add("quota-5h", "quota", () => quota([{ name: "5 hours", used: 100, resetsAt: EARLY }], "5 小时", EARLY));
add("quota-latest-week", "quota", () => quota([{ name: "5 hours", used: 100, resetsAt: EARLY }, { name: "7 days", used: 100, resetsAt: LATE }], "每周", LATE));
add("ip-retry-passthrough", "ip", () => ipSlot("120", "120"));
add("ip-retry-fallback-900000", "ip", () => ipSlot(null, "900"));
add("ip-retry-illegal-fallback", "ip", () => ipSlot("soon", "900"));
add("ip-retry-http-date", "ip", () => ipSlot("Wed, 21 Oct 2026 07:28:00 GMT", "Wed, 21 Oct 2026 07:28:00 GMT"));
add("snap-readonly", "snap", () => {
  const box = openDb(40, "5 hours", LATE);
  try {
    box.db.close();
    const before = fp(box.src);
    const wins = readUsageWindows(box.dbPath, {}, box.rt);
    const mutations = before === fp(box.src) ? 0 : 1;
    if (mutations || readdirSync(box.rt).some((n) => n.startsWith("usage-snap-"))) fail("host write", { mutations });
    if (wins[0]?.used !== 40 || wins[0]?.resetsAt !== LATE) fail("windows");
    return { mutations: 0 };
  } finally { drop(box); }
});
add("snap-bad-wal-salt", "snap_bad", () => corrupt("wal"));
add("snap-bad-quick-check", "snap_bad", () => corrupt("page"));
for (const row of tools.filter((row) => row.repairable && row.input.tool_calls)) {
  add(`repair-${row.id}`, "repair", () => {
    const args = row.input.tool_calls[0].function.arguments;
    const fixed = repairJsonText(args);
    if (!fixed.ok) fail(row.id);
    JSON.parse(fixed.text);
    const calls = repairToolCalls(row.input.tool_calls);
    if (!calls.repaired) fail(`${row.id} calls`);
    JSON.parse(calls.toolCalls[0].function.arguments);
    if (row.input.tool_calls[0].function.arguments !== args) fail("src mutated");
  });
}
for (const row of tools.filter((row) => row.repairable && row.kind === "content_tool_call_fence")) {
  add(`repair-${row.id}`, "repair", () => {
    const out = repairCompletion({ choices: [{ message: { role: "assistant", content: row.input.content }, finish_reason: row.input.finish_reason }] });
    if (!out.repaired || out.value.choices[0].finish_reason !== "tool_calls") fail(row.id);
    JSON.parse(out.toolCalls[0].function.arguments);
    const body = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: row.input.content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    sseTools(repairSSEStream(body), row.expectedName);
  });
}
add("repair-unrepairable", "other", () => {
  const row = tools.find((item) => item.repairable === false);
  const raw = row.input.tool_calls[0].function.arguments;
  const text = repairJsonText(raw);
  if (text.ok !== false || text.text !== raw) fail("unrepair text");
  const out = repairCompletion({ choices: [{ message: { role: "assistant", content: row.input.content, tool_calls: row.input.tool_calls }, finish_reason: "stop" }] });
  if (out.repaired !== false) fail("unrepair flag");
  const sse = repairSSEStream(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: row.input.content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  if (!sse.includes("[DONE]")) fail("unrepair sse");
});
add("repeat-single", "repeat", () => repeat([...round([call("lookup", "{\"a\":1}")]), ...round([call("lookup", "{ \"a\" : 1 }")]), ...round([call("lookup", "{\"a\":1}")])]));
add("repeat-parallel", "repeat", () => {
  const a = [call("lookup", "{\"b\":1,\"a\":2}"), call("search", "{\"q\":\"x\"}", "s")];
  const b = [call("search", "{\"q\":\"x\"}", "s2"), call("lookup", "{\"a\":2,\"b\":1}", "l2")];
  repeat([...round(a), ...round(b), ...round(a)]);
});
add("backend-cold-5", "backend", async () => {
  const h = harness();
  try {
    const outs = await Promise.all(Array.from({ length: 5 }, () => ensureBackend(h.info, h.deps)));
    const spawnDrift = Math.abs(h.children.length - 1);
    const mutations = h.before === fp(h.data) ? 0 : 1;
    const pid = h.children[0]?.pid;
    if (spawnDrift || mutations || !outs.every((o) => o.spawnCount === 1 && o.pid === pid && o.state === "started")) fail("spawn", { spawnDrift, mutations });
    if (readFileSync(h.info.pidFile, "utf8") !== `${pid}\n` || existsSync(h.info.lockFile)) fail("pid/lock", { spawnDrift: 0, mutations });
    return { spawnDrift: 0, mutations: 0 };
  } finally { rmSync(h.base, { recursive: true, force: true }); }
});
add("pid-stale", "pid", async () => {
  const h = harness();
  writeFileSync(h.info.pidFile, "42\n");
  try {
    const rec = await reconcilePid(h.info, h.deps);
    const out = await ensureBackend(h.info, h.deps);
    const txt = existsSync(h.info.pidFile) ? readFileSync(h.info.pidFile, "utf8") : "";
    const mutations = h.before === fp(h.data) ? 0 : 1;
    const leftover = (rec.state === "stale_cleaned" ? 0 : 1) + (txt === "42\n" || txt === "" ? 1 : 0) + h.deps.kills + mutations;
    if (leftover || out.state !== "started" || txt !== `${out.pid}\n`) fail("stale", { leftover: leftover || 1 });
    return { leftover: 0 };
  } finally { rmSync(h.base, { recursive: true, force: true }); }
});
const shaHex = (buf) => createHash("sha256").update(buf).digest("hex");
const pinMan = (sum) => ({ version: "t14", repository: "ex/repo", tag: "t14", binaries: { "win32-x64": { asset: "a.exe", sha256: sum } } });
const pinOpts = (fetchFn, manifest) => ({ fetchFn, manifest, platform: "win32", arch: "x64", downloadTimeoutMs: 500 });
const exeOf = (dir) => join(dir, "bin", "gemini-web2api-go.exe");
const CNAMES = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "OSID"];
const CVAL = CNAMES.map((name, i) => `${name}=fv${i}x`).join("; ");
async function badPull(kind) {
  const dir = temp("mgph-");
  const apiKey = "gw_fieldprovkey";
  const adminToken = "fieldprovadmintok";
  const old = Buffer.from("old-field-bin");
  const manifest = pinMan(shaHex(Buffer.from("good-field-bin")));
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "config.json"), "{\"host\":\"127.0.0.1\",\"port\":18083}");
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey, adminToken }));
  writeFileSync(exeOf(dir), old);
  let hits = 0;
  const fetchFn = async () => {
    hits += 1;
    return kind === "404" ? new Response("no", { status: 404 }) : new Response(Buffer.from("wrong-field-bin"), { status: 200 });
  };
  const leak = (err) => `${err?.message || ""}`.includes(apiKey) || `${err?.message || ""}`.includes(adminToken);
  try {
    let err;
    try { await ensureProvisioned(dir, pinOpts(fetchFn, manifest)); } catch (e) { err = e; }
    if (hits || leak(err) || !String(err?.message).includes("provision stage: verify") || !readFileSync(exeOf(dir)).equals(old)) fail("keep");
    rmSync(exeOf(dir));
    try { await ensureProvisioned(dir, pinOpts(fetchFn, manifest)); err = null; } catch (e) { err = e; }
    const stage = kind === "404" ? "download" : "verify";
    const left = readdirSync(join(dir, "bin")).filter((n) => n.includes(".tmp-") || n.endsWith(".exe"));
    if (hits !== 1 || leak(err) || !String(err?.message).includes(`provision stage: ${stage}`) || left.length) fail("dl");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function freshProvision() {
  const dir = temp("mgpf-");
  const body = Buffer.from("fresh-field-bin");
  const manifest = pinMan(shaHex(body));
  let hits = 0;
  const fetchFn = async () => { hits += 1; return new Response(body, { status: 200 }); };
  try {
    const first = await ensureProvisioned(dir, pinOpts(fetchFn, manifest));
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    const sec = JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8"));
    if (!first.installed || !first.createdConfig || !first.createdSecrets || cfg.host !== "127.0.0.1" || cfg.port !== 18083) fail("fresh");
    if (!/^gw_[0-9a-f]{64}$/.test(sec.apiKey) || !/^[0-9a-f]{64}$/.test(sec.adminToken) || shaHex(readFileSync(exeOf(dir))) !== shaHex(body)) fail("files");
    const second = await ensureProvisioned(dir, pinOpts(fetchFn, manifest));
    if (second.installed || second.createdConfig || second.createdSecrets || hits !== 1) fail("idem");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function loginFail(mode) {
  const adm = "fld-adm-tok";
  const api = "fld-api-key";
  const calls = [];
  const fetchFn = async (url, init) => {
    const path = String(url).split("/admin/api/")[1];
    calls.push(init.method);
    if (init.method === "POST" && path === "cookies") return { status: 200, text: async () => "{\"id\":8}" };
    if (String(path).endsWith("/check")) {
      if (mode === "throw") throw new Error(`down ${CVAL} ${adm} ${api}`);
      return { status: 200, text: async () => JSON.stringify({ ok: false, detail: `rejected ${CVAL} ${adm} ${api}` }) };
    }
    if (mode === "del") return { status: 500, text: async () => JSON.stringify({ error: `boom ${adm} ${api} ${CVAL}` }) };
    return { status: 200, text: async () => "{\"ok\":true}" };
  };
  let err;
  try { await importCookie("http://127.0.0.1:9", adm, { cookie: CVAL, authuser: 0 }, { fetchFn, secrets: [api] }); }
  catch (e) { err = e; }
  const msg = String(err?.message || "");
  if (!calls.includes("DELETE") || msg.includes(CVAL) || msg.includes(adm) || msg.includes(api)) fail("rb");
  if (mode === "del" && (!msg.includes("rollback failed") || !msg.includes("rejected"))) fail("del");
  if (mode === "soft" && (msg.includes("rollback failed") || !msg.includes("rejected"))) fail("soft");
  if (mode === "throw" && (msg.includes("rollback failed") || !msg.includes("无法连接后端"))) fail("throw");
}
add("prov-hash-mismatch", "prov_hash", () => badPull("bad"));
add("prov-http-404", "prov_hash", () => badPull("404"));
add("prov-fresh-idempotent", "prov_fresh", () => freshProvision());
add("login-check-false", "login_rb", () => loginFail("soft"));
add("login-check-throw", "login_rb", () => loginFail("throw"));
add("login-delete-500", "login_rb", () => loginFail("del"));

async function pairedSnaps(runtimeDir, run) {
  const seen = new Set();
  const watcher = watch(runtimeDir, { persistent: false }, (_ev, name) => {
    for (const part of String(name || "").split(/[\\/]/)) if (part.startsWith("usage-snap-")) seen.add(part);
  });
  try {
    const value = await run();
    const until = Date.now() + 200;
    while (seen.size < 2 && Date.now() < until) await wait(10);
    return { value, snaps: seen.size };
  } finally { watcher.close(); }
}
async function corrupt(mode) {
  const box = openDb(100, "7 days", LATE);
  try {
    if (mode === "wal") {
      const wal = readFileSync(`${box.dbPath}-wal`);
      wal[16] ^= 0x5a;
      box.db.close();
      writeFileSync(`${box.dbPath}-wal`, wal);
    } else {
      box.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      box.db.close();
      rmSync(`${box.dbPath}-wal`, { force: true });
      rmSync(`${box.dbPath}-shm`, { force: true });
      const buf = readFileSync(box.dbPath);
      for (let i = 100; i < buf.length; i += 17) buf[i] ^= 0xff;
      writeFileSync(box.dbPath, buf);
    }
    const before = fp(box.src);
    const res = new Response("no content frame", { status: 502 });
    const { value: out, snaps } = await pairedSnaps(box.rt, () => maybeConvertUsageLimit(res, async () => ({ user: "alice" }), undefined, { dbPath: box.dbPath, runtimeDir: box.rt }));
    const mutations = before === fp(box.src) ? 0 : 1;
    const text = out === res && !res.bodyUsed ? await res.text() : "";
    if (snaps !== 2 || text !== "no content frame" || readdirSync(box.rt).length || mutations) fail("fail-open", { mutations, snaps });
    return { mutations: 0 };
  } finally { drop(box); }
}

const results = [];
for (const item of cases) {
  try { results.push({ name: item.name, bucket: item.bucket, ok: true, extra: (await item.fn()) || {} }); }
  catch (err) { results.push({ name: item.name, bucket: item.bucket, ok: false, error: String(err?.message || err), extra: err?.extra || {} }); }
}
function ratio(bucket) {
  const rows = results.filter((row) => row.bucket === bucket);
  return rows.length ? rows.filter((row) => row.ok).length / rows.length : 0;
}
const sum = (bucket, key) => results.filter((row) => row.bucket === bucket).reduce((n, row) => n + (Number(row.extra[key]) || 0), 0);
const metrics = {
  sample_count: results.length, loop_abort_rate: ratio("loop"), thinking_timeout_abort_rate: ratio("timeout"),
  tool_repair_success_rate: ratio("repair"), repeat_guard_block_rate: ratio("repeat"), usage_429_conversion_rate: ratio("quota"),
  ip_slot_429_normalize_rate: ratio("ip"), snapshot_fail_open_rate: ratio("snap_bad"),
  provision_hash_reject_rate: ratio("prov_hash"), login_rollback_rate: ratio("login_rb"),
  backend_single_instance_drift: sum("backend", "spawnDrift"), pid_reconcile_drift: sum("pid", "leftover"),
  host_zero_write_drift: sum("snap", "mutations") + sum("snap_bad", "mutations"),
  field: results.map(({ name, bucket, ok, error }) => ({ name, bucket, ok, ...(error ? { error } : {}) })),
};
mkdirSync(join(root, ".local"), { recursive: true });
writeFileSync(join(root, ".local", "field-metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`);
const edges = ["loop_abort_rate", "thinking_timeout_abort_rate", "tool_repair_success_rate", "repeat_guard_block_rate", "usage_429_conversion_rate", "ip_slot_429_normalize_rate", "snapshot_fail_open_rate", "provision_hash_reject_rate", "login_rollback_rate"];
const rules = [["sample_count >= 21", metrics.sample_count >= 21], ["backend_single_instance_drift == 0", metrics.backend_single_instance_drift === 0], ["pid_reconcile_drift == 0", metrics.pid_reconcile_drift === 0], ["host_zero_write_drift == 0", metrics.host_zero_write_drift === 0], ...edges.map((key) => [`${key} == 1.0`, metrics[key] === 1.0])];
const bad = rules.filter(([, ok]) => !ok).map(([rule]) => rule);
const failed = results.filter((row) => !row.ok);
if (bad.length || failed.length) {
  console.error("FAIL");
  for (const rule of bad) console.error(`  rule ${rule}`);
  for (const row of failed) console.error(`  case ${row.name}: ${row.error}`);
  console.error(JSON.stringify({ sample_count: metrics.sample_count, ...Object.fromEntries(Object.entries(metrics).filter(([k]) => k !== "field")) }));
  process.exit(1);
}
const keys = ["sample_count", "loop_abort_rate", "thinking_timeout_abort_rate", "tool_repair_success_rate", "repeat_guard_block_rate", "usage_429_conversion_rate", "ip_slot_429_normalize_rate", "snapshot_fail_open_rate", "provision_hash_reject_rate", "login_rollback_rate", "backend_single_instance_drift", "pid_reconcile_drift", "host_zero_write_drift"];
console.log(keys.map((key) => `${key}=${metrics[key]}`).join(" "));
console.log(`field-verify ok cases=${results.length}`);
process.exit(0);
