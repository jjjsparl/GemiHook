import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isIpSlotFullHint, isUsageLimitHint, maybeConvertUsageLimit, normalizeIpSlotFull, fetchBackendSlotUsage,
  parseRetryAfter, readUsageWindows, fetchBackendQuota,
} from "../lib/usage-limit.mjs";

const EARLY = "2099-01-01T00:00:00.000Z";
const LATE = "2099-06-01T00:00:00.000Z";
const PARTIAL = "2099-12-01T00:00:00.000Z";
const HTTP_DATE = "Wed, 21 Oct 2026 07:28:00 GMT";

function shanghai(iso) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const g = (type) => parts.find((p) => p.type === type).value;
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

function fingerprint(dir) {
  return readdirSync(dir).sort().map((name) => {
    const st = statSync(join(dir, name));
    return `${name}:${st.size}:${Math.trunc(st.mtimeMs)}:${st.mode}`;
  }).join("\n");
}

function tempPair() {
  return { src: mkdtempSync(join(tmpdir(), "hostdb-")), rt: mkdtempSync(join(tmpdir(), "usert-")) };
}

test("hints, retry-after parse, and ip slot passthrough", async () => {
  assert.equal(isUsageLimitHint("no content frame"), true);
  assert.equal(isUsageLimitHint("resource_exhausted"), true);
  assert.equal(isUsageLimitHint("rate limit exceeded"), false);
  assert.equal(parseRetryAfter("120"), 120);
  assert.equal(parseRetryAfter("0"), null);
  assert.equal(parseRetryAfter("1.5"), null);
  assert.equal(parseRetryAfter("nope"), null);
  assert.equal(typeof parseRetryAfter(HTTP_DATE), "number");
  assert.equal(isIpSlotFullHint(502, "ip_slot_full"), false);
  const cases = [
    ["ip_slot_full", "42", "42", {}],
    ["direct IP slot full", HTTP_DATE, HTTP_DATE, {}],
    ["limit reached (configure proxies to scale)", "soon", "900", {}],
    ["本地 RPH 限额", null, "900", {}],
    ["本地 RPM 限额", "0", "1", { ipSlotFullRetryAfterMs: 1000 }],
  ];
  for (const [text, header, expectHeader, opts] of cases) {
    let calls = 0;
    const headers = header == null ? {} : { "Retry-After": header };
    const res = new Response(text, { status: 429, headers });
    const out = await maybeConvertUsageLimit(res, async () => ({ user: "alice" }), () => { calls += 1; }, opts);
    assert.equal(calls, 0);
    assert.equal(out.status, 429);
    assert.equal(out.headers.get("content-type"), "application/json");
    assert.equal(out.headers.get("retry-after"), expectHeader);
    const body = await out.json();
    assert.equal(body.error.code, "ip_slot_full");
    assert.equal(body.error.type, "rate_limit_error");
    assert.equal(body.error.param, null);
    assert.match(body.error.message, /本地直连 IP/);
    assert.match(body.error.message, /代理池/);
    assert.match(body.error.message, /不是 Google 账号额度/);
    assert.match(body.error.message, /per_ip_rph/);
    assert.match(body.error.message, /重复重试/);
    assert.equal(res.bodyUsed, false);
    assert.equal(body.error.code === "usage_limit_reached", false);
  }
  const rate = new Response("rate limit", { status: 429, headers: { "Retry-After": "10" } });
  assert.equal(await maybeConvertUsageLimit(rate, () => ({}), () => { throw new Error("db"); }), rate);
  const direct = normalizeIpSlotFull(new Response("", { status: 429 }), "cookie=abc ip_slot_full", {});
  assert.match((await direct.json()).error.message, /cookie=\[redacted\]/);
});

test("502 full windows become 429 with latest shanghai reset", async () => {
  const reader = async () => [
    { name: "5 hours", used: 100, resetsAt: EARLY },
    { name: "7 days", used: 100, resetsAt: LATE },
    { name: "5 hours", used: 50, resetsAt: PARTIAL },
  ];
  const res = new Response("no content frame", { status: 502 });
  const out = await maybeConvertUsageLimit(res, async () => ({ user: "alice" }), reader);
  assert.equal(out.status, 429);
  assert.equal(res.bodyUsed, false);
  const retry = Number(out.headers.get("retry-after"));
  const expectRetry = Math.max(60, Math.ceil((new Date(LATE) - Date.now()) / 1000));
  assert.equal(retry, expectRetry);
  assert.ok(retry >= 60);
  const body = await out.json();
  assert.equal(body.error.code, "usage_limit_reached");
  assert.equal(body.error.param, null);
  assert.match(body.error.message, /alice/);
  assert.match(body.error.message, /每周/);
  assert.equal(body.error.message.includes("5 小时"), false);
  assert.match(body.error.message, new RegExp(shanghai(LATE).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(body.error.message, /Asia\/Shanghai/);
  const partial = new Response("quota exceeded", { status: 502 });
  const same = await maybeConvertUsageLimit(partial, async () => "bob", async () => [{ name: "5 hours", used: 99, resetsAt: LATE }]);
  assert.equal(same, partial);
  assert.equal(partial.bodyUsed, false);
  assert.equal(await partial.text(), "quota exceeded");
});

test("consumed body skips clone and partial snapshot stays readable", async () => {
  const used = new Response("no content frame", { status: 502 });
  assert.equal(await used.text(), "no content frame");
  let calls = 0;
  const out = await maybeConvertUsageLimit(used, () => ({}), () => { calls += 1; throw new Error("nope"); });
  assert.equal(out, used);
  assert.equal(calls, 0);
});

test("paired snapshot is read-only and corrupt wal fails open", async () => {
  const { src, rt } = tempPair();
  const dbPath = join(src, "gemini.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE usage_windows (name TEXT, used INTEGER, resets_at TEXT)");
    db.prepare("INSERT INTO usage_windows (name, used, resets_at) VALUES (?, ?, ?)").run("5 hours", 40, LATE);
    const before = fingerprint(src);
    const windows = readUsageWindows(dbPath, {}, rt);
    assert.deepEqual(windows, [{ name: "5 hours", used: 40, resetsAt: LATE }]);
    assert.equal(fingerprint(src), before);
    assert.equal(readdirSync(rt).some((name) => name.startsWith("usage-snap-")), false);
    const wal = readFileSync(`${dbPath}-wal`);
    wal[16] ^= 0x5a;
    db.close();
    writeFileSync(`${dbPath}-wal`, wal);
    const planted = fingerprint(src);
    assert.throws(() => readUsageWindows(dbPath, {}, rt), (err) => err.code === "SNAPSHOT_FAILED");
    assert.equal(fingerprint(src), planted);
    assert.equal(readdirSync(rt).some((name) => name.startsWith("usage-snap-")), false);
    const res = new Response("no content frame", { status: 502 });
    const out = await maybeConvertUsageLimit(res, async () => ({ user: "alice" }), undefined, { dbPath, runtimeDir: rt });
    assert.equal(out, res);
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), "no content frame");
    assert.equal(readdirSync(rt).length, 0);
  } finally {
    try { db.close(); } catch {}
    rmSync(src, { recursive: true, force: true });
    rmSync(rt, { recursive: true, force: true });
  }
});

test("fetchBackendQuota reads quota buckets and converts unix reset", async () => {
  const fetchFn = async (url, init) => {
    assert.match(url, /\/admin\/api\/quota$/);
    assert.equal(init.headers.Authorization, "Bearer ADMIN");
    return new Response(JSON.stringify({ accounts: [{ buckets: [
      { window: "5h", used_percent: 37, resets_at: 1797507505 },
      { window: "weekly", used_percent: 12.07, resets_at: 1798022305 },
      { window: "overage_credits", remaining: 20 },
    ] }] }), { status: 200 });
  };
  const win = await fetchBackendQuota({ origin: "http://127.0.0.1:18083", adminToken: "ADMIN", fetchFn });
  assert.deepEqual(win, [
    { name: "5h", used: 37, resetsAt: new Date(1797507505 * 1000).toISOString() },
    { name: "weekly", used: 12.07, resetsAt: new Date(1798022305 * 1000).toISOString() },
  ]);
  assert.equal((await fetchBackendQuota({ origin: "http://x", adminToken: "", fetchFn })), null);
  assert.equal((await fetchBackendQuota({ origin: "http://x", adminToken: "ADMIN", fetchFn: async () => { throw new Error("down"); } })), null);
});

test("fetchBackendSlotUsage renders per-IP slots as aside windows", async () => {
  const fetchFn = async (url, init) => {
    assert.match(url, /\/admin\/api\/usage$/);
    assert.equal(init.headers.Authorization, "Bearer ADMIN");
    return new Response(JSON.stringify({ items: [
      { name: "\u76f4\u8fde", rph: 4, limit_rph: 80, rpm: 1, limit_rpm: 30, limit_concurrent: 5 },
    ] }), { status: 200 });
  };
  const wins = await fetchBackendSlotUsage({ origin: "http://127.0.0.1:18083", adminToken: "ADMIN", fetchFn });
  assert.deepEqual(wins, [
    { name: "\u672c\u673a IP \u69fd RPH\uff08\u76f4\u8fde\uff09", used: 5, aside: true, display: "4/80 \u6bcf\u5c0f\u65f6 \u00b7 \u975e\u8d26\u53f7\u989d\u5ea6" },
    { name: "\u672c\u673a IP \u69fd RPM\uff08\u76f4\u8fde\uff09", used: 3.3, aside: true, display: "1/30 \u6bcf\u5206\u949f \u00b7 \u975e\u8d26\u53f7\u989d\u5ea6" },
  ]);
  assert.equal((await fetchBackendSlotUsage({ origin: "http://x", adminToken: "", fetchFn })), null);
  assert.equal((await fetchBackendSlotUsage({ origin: "http://x", adminToken: "ADMIN", fetchFn: async () => { throw new Error("down"); } })), null);
});
