import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Expand a leading "~" to the user's home directory ("~", "~/...", "~\...").
export function expandHome(value) {
  if (typeof value !== "string" || !value.startsWith("~")) return value;
  if (value === "~") return homedir();
  if (value[1] === "/" || value[1] === "\\") return join(homedir(), value.slice(2));
  return value;
}

export const DEFAULTS = Object.freeze({
  baseURL: "http://127.0.0.1:18083/v1", manageBackend: true,
  backendDataDir: "~/.local/share/magpie-gemini-web", runtimeDir: ".local",
  thinkingTimeoutMs: 90000, requestTimeoutMs: 180000, loopDetect: true,
  loopWindowLines: 12, loopRepeatThreshold: 4, repairToolJson: true,
  maxRepeatToolCalls: 3, defaultEffort: "", stripCitations: true,
  allowTools: true, allowImages: true, ipSlotFullRetryAfterMs: 900000,
});
export { DEFAULTS as DEFAULT_OPTIONS };

const RANGES = {
  thinkingTimeoutMs: [5000, 600000], requestTimeoutMs: [10000, 600000],
  loopWindowLines: [4, 64], loopRepeatThreshold: [2, 20],
  maxRepeatToolCalls: [1, 20], ipSlotFullRetryAfterMs: [1000, 3600000],
};
const BOOLS = ["manageBackend", "loopDetect", "repairToolJson", "stripCitations", "allowTools", "allowImages"];
const STRS = ["backendDataDir", "runtimeDir"];
const EFFORTS = new Set(["", "low", "medium", "high"]);

export function requireCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

export function normalizeBaseURL(raw) {
  requireCond(typeof raw === "string" && raw.length > 0, "baseURL must be a non-empty string");
  let url;
  try { url = new URL(raw); } catch { throw new Error("baseURL is not a valid URL"); }
  requireCond(url.protocol === "http:" || url.protocol === "https:", "baseURL protocol must be http or https");
  let href = url.href;
  while (href.endsWith("/")) href = href.slice(0, -1);
  return href;
}

function plain(value, label) {
  requireCond(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
}

function take(raw, key, ok, msg, out) {
  if (!Object.hasOwn(raw, key)) return;
  requireCond(ok(raw[key]), msg);
  out[key] = raw[key];
}

export function parseOptions(raw = {}) {
  plain(raw, "options");
  const known = new Set(Object.keys(DEFAULTS));
  for (const key of Reflect.ownKeys(raw)) requireCond(typeof key === "string" && known.has(key), "unknown option");
  const out = { ...DEFAULTS };
  if (Object.hasOwn(raw, "baseURL")) out.baseURL = normalizeBaseURL(raw.baseURL);
  for (const key of BOOLS) take(raw, key, (v) => typeof v === "boolean", `${key} must be boolean`, out);
  for (const key of STRS) take(raw, key, (v) => typeof v === "string" && v.length > 0, `${key} must be a non-empty string`, out);
  take(raw, "defaultEffort", (v) => EFFORTS.has(v), "defaultEffort must be '', low, medium, or high", out);
  for (const key of Object.keys(RANGES)) {
    const [lo, hi] = RANGES[key];
    take(raw, key, (n) => Number.isInteger(n) && n >= lo && n <= hi, `${key} out of range [${lo}, ${hi}]`, out);
  }
  requireCond(out.thinkingTimeoutMs <= out.requestTimeoutMs, "thinkingTimeoutMs must be <= requestTimeoutMs");
  return out;
}

function readJson(file, label) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { throw new Error(`cannot read ${label}`); }
  try { return JSON.parse(text); } catch { throw new Error(`invalid JSON in ${label}`); }
}

export function readLocalBackendInfo(dataDir, runtimeDir = ".local") {
  requireCond(typeof dataDir === "string" && dataDir.length > 0, "dataDir must be a non-empty string");
  requireCond(typeof runtimeDir === "string" && runtimeDir.length > 0, "runtimeDir must be a non-empty string");
  dataDir = expandHome(dataDir);
  runtimeDir = expandHome(runtimeDir);
  const cfg = readJson(join(dataDir, "config.json"), "config.json");
  const sec = readJson(join(dataDir, "secrets.json"), "secrets.json");
  plain(cfg, "config.json");
  plain(sec, "secrets.json");
  const host = Object.hasOwn(cfg, "host") ? cfg.host : "127.0.0.1";
  const port = Object.hasOwn(cfg, "port") ? cfg.port : 18083;
  requireCond(typeof host === "string" && host.length > 0 && !/\s/.test(host), "config.json host invalid");
  requireCond(Number.isInteger(port) && port >= 1 && port <= 65535, "config.json port invalid");
  const origin = `http://${host}:${port}`;
  let apiKey;
  for (const key of ["apiKey", "api_key", "key"]) {
    if (typeof sec[key] === "string" && sec[key].length > 0) { apiKey = sec[key]; break; }
  }
  requireCond(typeof apiKey === "string", "secrets.json missing apiKey");
  const info = {
    origin, baseURL: `${origin}/v1`, apiKey,
    binPath: join(dataDir, "bin", "gemini-web2api-go.exe"),
    configPath: join(dataDir, "config.json"),
    pidFile: join(runtimeDir, "backend.pid"),
    lockFile: join(runtimeDir, "backend.lock"),
    dbPath: join(dataDir, "gemini.db"),
  };
  if (typeof sec.adminToken === "string") info.adminToken = sec.adminToken;
  return info;
}
