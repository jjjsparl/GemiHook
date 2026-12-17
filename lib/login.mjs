export const REQUIRED_COOKIES = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "OSID"];
const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BAD_VAL = /[\x00-\x1f\x7f;]/;
const GOOGLE = new Set(["google.com", ".google.com", "gemini.google.com", ".gemini.google.com"]);
const COOKIE_RE = /(?:__Secure-1PSID|SAPISID|APISID|SSID|HSID|OSID|SID)=([^;\r\n]*)/g;

export function redact(text, secrets = []) {
  let out = String(text ?? "");
  const items = [];
  for (const s of secrets) if (typeof s === "string" && s) items.push(s);
  items.sort((a, b) => b.length - a.length);
  for (const s of items) out = out.split(s).join("[redacted]");
  return out.replace(COOKIE_RE, (m) => `${m.slice(0, m.indexOf("=") + 1)}[redacted]`);
}

function keepDomain(domain, missingOk) {
  if (domain == null || String(domain).trim() === "") return missingOk;
  return GOOGLE.has(String(domain).trim().toLowerCase());
}
function addPair(order, name, value) {
  if (typeof name !== "string" || typeof value !== "string" || !NAME_RE.test(name) || !value || BAD_VAL.test(value)) {
    throw new Error("Cookie 名或值非法");
  }
  if (!order.has(name)) order.set(name, value);
}
function takeAuth(value, fallback = 0) {
  if (value == null || value === "") return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9) return value;
  if (typeof value === "string" && /^[0-9]$/.test(value)) return Number(value);
  throw new Error("authuser 必须是 0 到 9 的整数");
}
function finish(order, authuser) {
  const missing = REQUIRED_COOKIES.filter((name) => !order.has(name));
  if (missing.length) {
    throw new Error(`Cookie 不完整，缺少 ${missing.join("、")}。请从 Network 面板复制 gemini.google.com 请求的完整 cookie 行`);
  }
  return { cookie: [...order].map(([k, v]) => `${k}=${v}`).join("; "), authuser };
}
function parseHeader(text, order) {
  for (const part of text.split(/[;\r\n]+/)) {
    const item = part.trim();
    if (!item) continue;
    const i = item.indexOf("=");
    if (i <= 0) throw new Error("Cookie 名或值非法");
    addPair(order, item.slice(0, i).trim(), item.slice(i + 1).trim());
  }
}
function parseTabs(text, order) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split("\t");
    if (cols.length < 3 || !keepDomain(cols[2], false)) continue;
    addPair(order, cols[0].trim(), cols[1].trim());
  }
}
function parseArray(rows) {
  const order = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Cookie 格式无法识别");
    if (!keepDomain(row.domain, true)) continue;
    addPair(order, row.name, row.value);
  }
  return finish(order, 0);
}
function parseMap(obj) {
  if (typeof obj.cookie === "string") {
    const inner = parseCookieInput(obj.cookie);
    return { cookie: inner.cookie, authuser: takeAuth(obj.authuser, inner.authuser) };
  }
  const order = new Map();
  let authuser = 0;
  for (const [key, value] of Object.entries(obj)) {
    if (key === "authuser") { authuser = takeAuth(value); continue; }
    addPair(order, key, value);
  }
  return finish(order, authuser);
}
export function parseCookieInput(input) {
  if (input && typeof input === "object" && !Array.isArray(input)) return parseMap(input);
  if (typeof input !== "string") throw new Error("Cookie 输入无效");
  let text = input.trim().replace(/^cookie:\s*/i, "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim();
  text = text.replace(/^cookie:\s*/i, "").trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("Cookie 格式无法识别"); }
    if (Array.isArray(data)) return parseArray(data);
    if (data && typeof data === "object") return parseMap(data);
    throw new Error("Cookie 格式无法识别");
  }
  const order = new Map();
  if (text.includes("\t")) parseTabs(text, order);
  else parseHeader(text, order);
  return finish(order, 0);
}
function secretsOf(adminToken, options, cookie) {
  const items = [adminToken, cookie];
  for (const s of options.secrets ?? []) items.push(s);
  if (typeof cookie === "string") {
    for (const part of cookie.split(";")) {
      const i = part.indexOf("=");
      if (i >= 0) items.push(part.slice(i + 1).trim());
    }
  }
  return items;
}
function isTimeout(err) {
  return err?.name === "TimeoutError" || err?.cause?.name === "TimeoutError";
}
export async function adminCall(origin, adminToken, method, path, body, options = {}) {
  const secrets = secretsOf(adminToken, options);
  const timeoutMs = options.timeoutMs ?? 60000;
  const fetchFn = options.fetchFn ?? fetch;
  const headers = { Authorization: `Bearer ${adminToken}` };
  const init = { method, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const url = `${String(origin).replace(/\/$/, "")}/admin/api/${String(path).replace(/^\//, "")}`;
  let res;
  try { res = await fetchFn(url, init); }
  catch (err) {
    const msg = isTimeout(err)
      ? `后端 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没完成检测，多半连不上 Google`
      : `无法连接后端：${err?.message || err}`;
    throw new Error(redact(msg, secrets));
  }
  let text = "";
  try { text = await res.text(); } catch { text = ""; }
  let json = {};
  if (text) { try { json = JSON.parse(text); } catch { json = {}; } }
  if (!json || typeof json !== "object" || Array.isArray(json)) json = {};
  const status = Number(res?.status);
  if (!(status >= 200 && status < 300)) {
    const reason = typeof json.error === "string" && json.error ? json.error : `HTTP ${status}`;
    throw new Error(redact(reason, secrets));
  }
  return json;
}
async function rollback(origin, adminToken, id, reason, options, secrets) {
  const clean = redact(reason, secrets);
  try { await adminCall(origin, adminToken, "DELETE", `cookies/${id}`, undefined, { ...options, secrets }); }
  catch { throw new Error(redact(`${clean}; rollback failed`, secrets)); }
  throw new Error(clean);
}
export async function importCookie(origin, adminToken, parsed, options = {}) {
  const secrets = secretsOf(adminToken, options, parsed?.cookie);
  const created = await adminCall(origin, adminToken, "POST", "cookies", {
    label: options.label ?? `Magpie ${new Date().toISOString().slice(0, 10)}`,
    cookie: parsed["cookie"],
    note: "Added by Magpie one-click setup",
    authuser: parsed.authuser,
  }, { ...options, secrets });
  if (!Number.isInteger(created?.id)) throw new Error(redact("后端没有返回账号 id", secrets));
  const id = created.id;
  let check;
  try { check = await adminCall(origin, adminToken, "POST", `cookies/${id}/check`, undefined, { ...options, secrets }); }
  catch (err) { await rollback(origin, adminToken, id, err?.message || String(err), options, secrets); }
  if (check?.ok !== true) {
    const error = typeof check?.error === "string" ? check.error : "";
    const detail = check?.detail == null ? "" : String(check.detail);
    const reason = [error, detail].filter(Boolean).join(": ") || "账号检测未通过";
    await rollback(origin, adminToken, id, reason, options, secrets);
  }
  return { id, detail: check.detail == null ? "" : String(check.detail) };
}
