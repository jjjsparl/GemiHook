import { copyFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireCond } from "./config.mjs";

const USAGE_RE = /no content frame|usage limit|quota|resource.?exhausted/i;
const IP_HINTS = ["ip_slot_full", "direct IP slot full", "limit reached (configure proxies to scale)", "本地 RPH 限额", "本地 RPM 限额"];
const SECRET_COL = /cookie|secret|token|passwd|password|authorization|osid|xsrf|api.?key/i;

export function isUsageLimitHint(msg) {
  return USAGE_RE.test(String(msg ?? ""));
}

export function isIpSlotFullHint(status, bodyText) {
  if (status !== 429) return false;
  const text = String(bodyText ?? "");
  return IP_HINTS.some((hint) => text.includes(hint));
}

export function parseRetryAfter(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (/^[1-9]\d*$/.test(raw)) return Number(raw);
  if (/^[+-]?\d/.test(raw)) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return Math.round(ms / 1000);
}

function retryHeader(res, options) {
  const raw = res?.headers?.get?.("retry-after");
  if (raw != null && parseRetryAfter(raw) != null) return String(raw);
  const ms = options?.ipSlotFullRetryAfterMs ?? 900000;
  return String(Math.ceil(ms / 1000));
}

function safeSummary(bodyText) {
  const text = String(bodyText ?? "")
    .replace(/(cookie|cookies|api[_-]?key|authorization|xsrf|osid|secret|token)\s*[=:]\s*("[^"]*"|[^\s,;}]+)/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return text ? ` ${text}` : "";
}

function json429(message, code, retryAfter) {
  return new Response(JSON.stringify({
    error: { message, type: "rate_limit_error", param: null, code },
  }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) },
  });
}

export function normalizeIpSlotFull(res, bodyText, options = {}) {
  const message = `本地直连 IP 的 RPM/RPH 请求槽已满（后端对本机 IP 设的限额，默认每小时 80 次；不是 Google 账号额度用完）。可等待冷却、换 VPN 节点、在后端 config.json 调大 per_ip_rph，或加代理池分摊。重复重试只会更快撞满。${safeSummary(bodyText)}`;
  return json429(message, "ip_slot_full", retryHeader(res, options));
}

function q(name) {
  requireCond(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), "bad sql identifier");
  return `"${name}"`;
}

function addWin(out, name, used, resetsAt) {
  const usedN = Number(used);
  const stamp = resetsAt == null ? "" : String(resetsAt);
  if (!name || !Number.isFinite(usedN) || !stamp) return;
  out.push({ name: String(name), used: usedN, resetsAt: stamp });
}

function absorbJson(out, value) {
  if (typeof value !== "string" || !value.includes("{")) return;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return; }
  const list = Array.isArray(parsed) ? parsed : parsed?.windows || parsed?.usage;
  if (!Array.isArray(list)) return;
  for (const item of list) addWin(out, item?.name, item?.used, item?.resetsAt ?? item?.resets_at);
}

function collectWindows(db, accountMeta) {
  const out = [];
  const wantId = accountMeta && typeof accountMeta === "object" ? (accountMeta.id ?? accountMeta.accountId) : undefined;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const table of tables) {
    const cols = db.prepare(`PRAGMA table_info(${q(table.name)})`).all().map((c) => c.name);
    const nameCol = cols.find((c) => /^(name|window|window_name)$/i.test(c));
    const usedCol = cols.find((c) => /^(used|usage|used_pct|percent|pct)$/i.test(c));
    const resetCol = cols.find((c) => /reset/i.test(c));
    if (nameCol && usedCol && resetCol) {
      const idCol = cols.find((c) => /^(account_id|acct_id)$/i.test(c));
      const sql = `SELECT ${q(nameCol)} AS name, ${q(usedCol)} AS used, ${q(resetCol)} AS resetsAt${idCol ? `, ${q(idCol)} AS accountId` : ""} FROM ${q(table.name)}`;
      for (const row of db.prepare(sql).all()) {
        if (idCol && wantId != null && String(row.accountId) !== String(wantId)) continue;
        addWin(out, row.name, row.used, row.resetsAt);
      }
      continue;
    }
    for (const col of cols) {
      if (SECRET_COL.test(col) || !/window|usage|quota|payload|meta|json/i.test(col)) continue;
      for (const row of db.prepare(`SELECT ${q(col)} AS v FROM ${q(table.name)}`).all()) absorbJson(out, row.v);
    }
  }
  return out;
}

function readPrefix(file, size) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size);
    const got = readSync(fd, buf, 0, size, 0);
    return got === size ? buf : buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function walSaltOk(buf) {
  if (buf.length < 32) return false;
  const magic = buf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return false;
  const s1 = buf.readUInt32BE(24);
  const s2 = buf.readUInt32BE(28);
  const u = (n) => n >>> 0;
  const match = (little) => {
    let a = 0;
    let b = 0;
    for (let i = 0; i < 24; i += 8) {
      const w0 = little ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
      const w1 = little ? buf.readUInt32LE(i + 4) : buf.readUInt32BE(i + 4);
      a = u(a + w0 + b);
      b = u(b + w1 + a);
    }
    return a === s1 && b === s2;
  };
  return match(true) || match(false);
}

function readSnapshot(dir, dbPath, accountMeta) {
  const base = basename(dbPath);
  const walSrc = `${dbPath}-wal`;
  const walDst = join(dir, `${base}-wal`);
  if (existsSync(walSrc)) copyFileSync(walSrc, walDst);
  const dbFile = join(dir, base);
  copyFileSync(dbPath, dbFile);
  if (existsSync(walDst) && statSync(walDst).size > 0) {
    if (!walSaltOk(readPrefix(walDst, 32)) || readPrefix(dbFile, 19)[18] !== 2) throw new Error("wal salt mismatch");
  }
  const db = new DatabaseSync(dbFile, { readOnly: true, timeout: 1000 });
  try {
    const rows = db.prepare("PRAGMA quick_check").all();
    if (rows.length !== 1 || rows[0].quick_check !== "ok") throw new Error("quick_check failed");
    return collectWindows(db, accountMeta);
  } finally {
    db.close();
  }
}

export function readUsageWindows(dbPath, accountMeta, runtimeDir) {
  requireCond(typeof dbPath === "string" && dbPath.length > 0, "dbPath must be a non-empty string");
  requireCond(typeof runtimeDir === "string" && runtimeDir.length > 0, "runtimeDir must be a non-empty string");
  mkdirSync(runtimeDir, { recursive: true });
  let last = "snapshot failed";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const dir = mkdtempSync(join(runtimeDir, "usage-snap-"));
    try {
      return readSnapshot(dir, dbPath, accountMeta);
    } catch (err) {
      last = err?.message || String(err);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const err = new Error(last);
  err.code = "SNAPSHOT_FAILED";
  throw err;
}

function labelOf(name) {
  if (name === "5 hours") return "5 小时";
  if (name === "7 days") return "每周";
  return String(name ?? "");
}

function shanghai(date) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const g = (type) => parts.find((p) => p.type === type)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

function userOf(auth) {
  if (typeof auth === "string" && auth) return auth;
  if (auth && typeof auth === "object") return auth.user || auth.label || auth.name || auth.account || "当前账号";
  return "当前账号";
}

function pickFull(windows) {
  if (!Array.isArray(windows)) return null;
  let best = null;
  let bestAt = -Infinity;
  for (const w of windows) {
    const at = new Date(w?.resetsAt).getTime();
    if (!(Number(w?.used) >= 100) || !Number.isFinite(at)) continue;
    if (at >= bestAt) { best = w; bestAt = at; }
  }
  return best;
}

function usageResponse(window, auth) {
  const reset = new Date(window.resetsAt);
  const retryAfter = Math.max(60, Math.ceil((reset.getTime() - Date.now()) / 1000));
  const message = `Gemini Web 额度用完了：${userOf(auth)} 的${labelOf(window.name)}限额已用 100%，${shanghai(reset)}（Asia/Shanghai）重置。请等待该窗口重置，不要重复重试。`;
  return json429(message, "usage_limit_reached", retryAfter);
}

export async function maybeConvertUsageLimit(res, getAuth, reader, options = {}) {
  if (res?.bodyUsed === true) return res;
  const bodyText = await res.clone().text();
  if (isIpSlotFullHint(res.status, bodyText)) return normalizeIpSlotFull(res, bodyText, options);
  if (res.status !== 502 || !isUsageLimitHint(bodyText)) return res;
  try {
    const auth = typeof getAuth === "function" ? await getAuth() : getAuth;
    const windows = typeof reader === "function"
      ? await reader(auth)
      : readUsageWindows(options.dbPath || auth?.dbPath, auth, options.runtimeDir || auth?.runtimeDir || ".local");
    const hit = pickFull(windows);
    if (!hit) return res;
    return usageResponse(hit, auth);
  } catch {
    return res;
  }
}


// Read live quota straight from the managed Go backend's admin API. The
// Gemini web usage page only publishes percentages and 5h/weekly reset times;
// the backend exposes those buckets verbatim. This is preferred over the
// best-effort gemini.db snapshot, which cannot see Google-side quota.
export async function fetchBackendQuota({ origin, adminToken, fetchFn, timeoutMs = 10000 } = {}) {
  if (!adminToken || typeof origin !== "string" || !origin) return null;
  const doFetch = typeof fetchFn === "function" ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(`${String(origin).replace(/\/+$/, "")}/admin/api/quota`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: controller.signal,
    });
    if (!res || typeof res.json !== "function" || res.status !== 200) return null;
    const body = await res.json();
    const accounts = Array.isArray(body?.accounts) ? body.accounts : [];
    const account = accounts[0];
    const buckets = Array.isArray(account?.buckets) ? account.buckets : [];
    const out = [];
    for (const b of buckets) {
      const window = String(b?.window ?? "").trim();
      const pct = Number(b?.used_percent);
      const resetSec = Number(b?.resets_at);
      if (!window || !Number.isFinite(pct)) continue;
      // resets_at is a unix timestamp in seconds; Magpie wants a parseable stamp.
      const resetsAt = Number.isFinite(resetSec) && resetSec > 0
        ? new Date(resetSec * 1000).toISOString()
        : "";
      out.push({ name: window, used: pct, resetsAt });
    }
    return out.length ? out : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Read the Go backend's per-IP request-slot usage (/admin/api/usage). This is a
// backend-side throttle (default 80 RPH per IP), NOT the Google account quota.
// Returned as aside windows: Magpie renders them on the provider card but never
// feeds them into smart routing, so a busy local IP cannot be mistaken for an
// exhausted account. Each slot becomes used = rph/limit_rph*100 with an optional
// human display; rpm is included as a second aside window for completeness.
export async function fetchBackendSlotUsage({ origin, adminToken, fetchFn, timeoutMs = 10000 } = {}) {
  if (!adminToken || typeof origin !== "string" || !origin) return null;
  const doFetch = typeof fetchFn === "function" ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(`${String(origin).replace(/\/+$/, "")}/admin/api/usage`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: controller.signal,
    });
    if (!res || typeof res.json !== "function" || res.status !== 200) return null;
    const body = await res.json();
    const items = Array.isArray(body?.items) ? body.items : [];
    const out = [];
    for (const it of items) {
      const name = String(it?.name ?? "").trim() || "IP";
      const rph = Number(it?.rph), limRph = Number(it?.limit_rph);
      const rpm = Number(it?.rpm), limRpm = Number(it?.limit_rpm);
      // RPH is the meaningful throttle; keep it even when RPM is absent.
      if (Number.isFinite(rph) && Number.isFinite(limRph) && limRph > 0) {
        out.push({
          name: `本机 IP 槽 RPH（${name}）`,
          used: Math.round((rph / limRph) * 1000) / 10,
          aside: true,
          display: `${rph}/${limRph} 每小时 · 非账号额度`,
        });
      }
      if (Number.isFinite(rpm) && Number.isFinite(limRpm) && limRpm > 0) {
        out.push({
          name: `本机 IP 槽 RPM（${name}）`,
          used: Math.round((rpm / limRpm) * 1000) / 10,
          aside: true,
          display: `${rpm}/${limRpm} 每分钟 · 非账号额度`,
        });
      }
    }
    return out.length ? out : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
