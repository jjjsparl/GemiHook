import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import manifest0 from "./backend-release.json" with { type: "json" };

export const BACKEND_RELEASE = manifest0;
const NEW_CONFIG = {
  host: "127.0.0.1", port: 18083, log_requests: false,
  multi_turn: false, temporary_chat: true, strict_model: true,
};

function fail(stage, detail) {
  return Object.assign(new Error(`provision stage: ${stage}: ${detail}`), { stage });
}
export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
export function binaryAsset(platform = process.platform, arch = process.arch, manifest = BACKEND_RELEASE) {
  const key = `${platform}-${arch}`;
  const row = manifest?.binaries?.[key];
  const names = Object.keys(manifest?.binaries ?? {});
  if (!row?.asset || !row.sha256 || !names.includes(key)) {
    throw new Error(`unsupported platform ${key}; available: ${names.join(", ")}`);
  }
  return {
    url: `https://github.com/${manifest.repository}/releases/download/${manifest.tag}/${row.asset}`,
    sha256: String(row.sha256).toLowerCase(),
    asset: row.asset,
  };
}
function binName(platform) {
  return platform === "win32" ? "gemini-web2api-go.exe" : "gemini-web2api-go";
}
function readObj(file, stage, label) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { throw fail(stage, `cannot read ${label}`); }
  let value;
  try { value = JSON.parse(text); } catch { throw fail(stage, `invalid JSON in ${label}`); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw fail(stage, `${label} must be an object`);
  return value;
}
function apiKeyOf(sec) {
  for (const key of ["apiKey", "api_key", "key"]) {
    if (typeof sec[key] === "string" && sec[key]) return sec[key];
  }
  return "";
}
function assertConfig(cfg) {
  const host = Object.hasOwn(cfg, "host") ? cfg.host : "127.0.0.1";
  const port = Object.hasOwn(cfg, "port") ? cfg.port : 18083;
  if (host !== "127.0.0.1") throw fail("config", "host must be 127.0.0.1");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail("config", "port invalid");
}
function assertSecrets(sec) {
  if (!apiKeyOf(sec)) throw fail("secrets", "missing apiKey");
}
function expandHome(value) {
  if (typeof value !== "string" || !value.startsWith("~")) return value;
  if (value === "~") return homedir();
  if (value[1] === "/" || value[1] === "\\") return join(homedir(), value.slice(2));
  return value;
}
export async function ensureProvisioned(dataDir, options = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw fail("config", "dataDir must be a non-empty string");
  dataDir = expandHome(dataDir);
  const manifest = options.manifest ?? BACKEND_RELEASE;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeout = options.downloadTimeoutMs ?? 120000;
  const pin = binaryAsset(platform, arch, manifest);
  const cfgPath = join(dataDir, "config.json");
  const secPath = join(dataDir, "secrets.json");
  const binDir = join(dataDir, "bin");
  const binPath = join(binDir, binName(platform));
  const done = (installed, createdConfig, createdSecrets) => ({
    installed, verified: true, version: manifest.version, binPath, createdConfig, createdSecrets,
  });
  if (existsSync(cfgPath) && existsSync(secPath) && existsSync(binPath)) {
    assertConfig(readObj(cfgPath, "config", "config.json"));
    assertSecrets(readObj(secPath, "secrets", "secrets.json"));
    if (sha256File(binPath) !== pin.sha256) throw fail("verify", "binary sha256 mismatch");
    return done(false, false, false);
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  let createdConfig = false;
  let createdSecrets = false;
  if (!existsSync(cfgPath)) {
    writeFileSync(cfgPath, JSON.stringify(NEW_CONFIG));
    createdConfig = true;
  } else assertConfig(readObj(cfgPath, "config", "config.json"));
  if (!existsSync(secPath)) {
    const body = { apiKey: `gw_${randomBytes(32).toString("hex")}`, adminToken: randomBytes(32).toString("hex") };
    writeFileSync(secPath, JSON.stringify(body), { mode: 0o600 });
    try { chmodSync(secPath, 0o600); } catch { /* Windows stat mode cannot represent 0600 */ }
    createdSecrets = true;
  } else assertSecrets(readObj(secPath, "secrets", "secrets.json"));
  if (existsSync(binPath)) {
    if (sha256File(binPath) !== pin.sha256) throw fail("verify", "binary sha256 mismatch");
    return done(false, createdConfig, createdSecrets);
  }
  let tmp;
  try {
    let res;
    try { res = await fetchFn(pin.url, { signal: AbortSignal.timeout(timeout) }); }
    catch (err) {
      if (err?.stage) throw err;
      const timed = err?.name === "TimeoutError" || err?.name === "AbortError";
      throw fail("download", timed ? "timeout" : "request failed");
    }
    if (!res?.ok) throw fail("download", `HTTP ${res?.status ?? "error"}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (createHash("sha256").update(buf).digest("hex") !== pin.sha256) throw fail("verify", "download sha256 mismatch");
    tmp = join(binDir, `.tmp-${randomBytes(6).toString("hex")}`);
    writeFileSync(tmp, buf, { mode: 0o700 });
    renameSync(tmp, binPath);
    tmp = null;
    try { chmodSync(binPath, 0o700); } catch { /* Windows stat mode cannot represent 0700 */ }
  } catch (err) {
    if (tmp) try { rmSync(tmp, { force: true }); } catch {}
    if (err?.stage) throw err;
    throw fail("download", "failed");
  }
  return done(true, createdConfig, createdSecrets);
}
