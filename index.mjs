import { parseOptions, readLocalBackendInfo, normalizeBaseURL } from "./lib/config.mjs";
import { ensureBackend } from "./lib/backend-manager.mjs";
import { ensureProvisioned } from "./lib/provision.mjs";
import { forwardManaged, listModels } from "./lib/forward.mjs";
import { readUsageWindows, fetchBackendQuota, fetchBackendSlotUsage } from "./lib/usage-limit.mjs";
import { parseCookieInput, importCookie, redact } from "./lib/login.mjs";

const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='6' fill='%234286f4'/%3E%3C/svg%3E";
function deadline(ms, job) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("一键配置超过 180 秒仍未完成")), ms);
    timer.unref?.();
  });
  const work = Promise.resolve().then(job);
  work.catch(() => {});
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
function splitOptions(options, depsArg) {
  if (options != null && (typeof options !== "object" || Array.isArray(options))) {
    return { raw: options, apiKey: undefined, deps: {} };
  }
  const bag = options ?? {};
  const injected = depsArg && typeof depsArg === "object" ? depsArg : bag.__deps ?? bag._deps ?? {};
  const raw = {};
  let apiKey;
  for (const key of Object.keys(bag)) {
    if (key === "__deps" || key === "_deps") continue;
    if (key === "apiKey") { if (typeof bag[key] === "string") apiKey = bag[key]; continue; }
    raw[key] = bag[key];
  }
  return { raw, apiKey, deps: injected && typeof injected === "object" ? injected : {} };
}
export function createPluginContext(info, opts, deps = {}) {
  const ensure = deps.ensureBackendFn ?? ((meta, injected) => ensureBackend(meta, injected));
  return { info, opts, deps, kick: () => ensure(info, deps) };
}
// The reverse Gemini Web backend advertises 23 ids, but a free/signed-in
// Google account can only actually chat with Neon and Hydrogen; the rest are
// Paid/Ultra-gated, aliases, or non-chat media generators. Show only the two
// that work so the provider UI stays honest and does not offer dead models.
const ALLOWED_MODEL_IDS = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);

// Modality hints read from the backend's human description. The reverse
// Gemini Web channel exposes image/video/gif/music/canvas generators next to
// the chat models; tag them so the provider UI does not treat a video job as
// a chat completion (and so it renders the capability chips at all).
function geminiModalities(id, description) {
  const d = String(description ?? "").toLowerCase();
  if (/image|nano banana|canvas/.test(d)) return { input: ["text"], output: ["text", "image"] };
  if (/video|veo/.test(d)) return { input: ["text"], output: ["text", "video"] };
  if (/gif|animated/.test(d)) return { input: ["text"], output: ["text", "image"] };
  if (/music|lyria|audio/.test(d)) return { input: ["text"], output: ["text", "audio"] };
  return { input: ["text"], output: ["text"] };
}
async function modelList(baseURL, apiKey, deps) {
  const res = await (deps.listModels ?? listModels)(baseURL, apiKey, deps);
  let body;
  if (res && typeof res.json === "function") {
    body = await res.json();
  } else {
    body = res;
  }
  const entries = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
  // Magpie's plugin contract wants { [id]: { id, name, ... } }, not the raw
  // OpenAI { data: [...] } array. Handing it an array makes Magpie register
  // placeholder ids like gemini-web/0..22, which the backend rejects (400).
  // The provider UI also reads api/limit/capabilities/modalities off every
  // entry; returning a bare {id,name} makes the providers page crash.
  const out = {};
  for (const entry of entries) {
    const id = String(entry?.id ?? "").trim();
    if (!id || !ALLOWED_MODEL_IDS.has(id) || Object.hasOwn(out, id)) continue;
    const description = String(entry?.description ?? "");
    const modalities = geminiModalities(id, description);
    const reasoning = /thinking|deeper analysis|4 neon|4 argon|4 carbon/.test(id) || /thinking|deeper analysis/.test(description);
    out[id] = {
      id,
      name: String(entry?.name ?? entry?.display_name ?? id),
      api: { id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
      status: "active",
      description,
      limit: { context: 1048576, output: 65536 },
      modalities,
      capabilities: {
        temperature: true,
        reasoning,
        toolcall: true,
        attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: {
          text: modalities.output.includes("text"),
          image: modalities.output.includes("image"),
          audio: modalities.output.includes("audio"),
          video: modalities.output.includes("video"),
        },
      },
    };
  }
  return out;
}
function asWindows(value) {
  const list = Array.isArray(value) ? value : value?.windows;
  if (!Array.isArray(list)) return [];
  return list.map((win) => ({
    name: String(win?.name ?? ""), used: Number(win?.used), resetsAt: String(win?.resetsAt ?? win?.resets_at ?? ""),
  }));
}
export async function GeminiWebShellPlugin(input, options = {}, depsArg) {
  const { raw, apiKey: optKey, deps } = splitOptions(options, depsArg);
  const opts = parseOptions(raw);
  let info;
  let readErr;
  try { info = readLocalBackendInfo(opts.backendDataDir, opts.runtimeDir); }
  catch (err) { readErr = err; }
  if (!info) {
    if (!optKey && opts.manageBackend !== true) throw new Error(redact(readErr?.message || readErr, [optKey]));
    info = { origin: opts.baseURL.replace(/\/v1$/, ""), baseURL: opts.baseURL, apiKey: optKey || "", binPath: "", pidFile: "", lockFile: "", dbPath: "" };
  }
  if (optKey) info.apiKey = optKey;
  let baseURL = Object.hasOwn(raw, "baseURL") ? opts.baseURL : (info.baseURL || opts.baseURL);
  const ctx = createPluginContext(info, opts, deps);
  const secret = [info.apiKey, info.adminToken, optKey];
  if (opts.manageBackend === true) {
    const fail = (err) => console.error(`[gemini-web] ${redact(err?.message || err, secret)}`);
    const broken = /invalid JSON in config\.json/.test(String(readErr?.message ?? ""));
    if (!readErr) Promise.resolve().then(() => ctx.kick()).catch(fail);
    else if (broken) fail(readErr);
    else {
      const provision = deps.ensureProvisionedFn ?? ensureProvisioned;
      Promise.resolve().then(async () => {
        await provision(opts.backendDataDir, { ...deps, platform: deps.platform ?? process.platform, arch: deps.arch ?? process.arch });
        const next = readLocalBackendInfo(opts.backendDataDir, opts.runtimeDir);
        Object.assign(info, next);
        if (optKey) info.apiKey = optKey;
        secret[0] = info.apiKey;
        secret[1] = info.adminToken;
        if (!Object.hasOwn(raw, "baseURL")) baseURL = info.baseURL || baseURL;
        await ctx.kick();
      }).catch(fail);
    }
  }
  const credOf = (auth) => ({
    apiKey: auth?.key ?? auth?.apiKey ?? info.apiKey,
    baseURL: auth?.metadata?.baseURL || auth?.baseURL || baseURL,
    dbPath: info.dbPath, runtimeDir: opts.runtimeDir,
    origin: info.origin, adminToken: info.adminToken,
  });
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider["gemini-web"] ??= { name: "Gemini Web", npm: "@ai-sdk/openai-compatible", api: baseURL, models: {} };
    },
    auth: {
      provider: "gemini-web", icon: ICON, maxConcurrency: 4,
      methods: [
        {
          type: "api", label: "Connect local Gemini Web",
          authorize: async (inputs) => ({ type: "success", key: inputs?.key ?? info.apiKey, metadata: { baseURL } }),
        },
        {
          type: "oauth", label: "一键配置本地 Gemini Web（推荐）",
          prompts: [{ type: "text", key: "authuser", placeholder: "0" }],
          authorize: async (inputs) => {
            try {
              if (opts.manageBackend === true) {
                await deadline(180000, async () => {
                  const provision = deps.ensureProvisionedFn ?? ensureProvisioned;
                  await provision(opts.backendDataDir, {
                    ...deps,
                    platform: deps.platform ?? process.platform,
                    arch: deps.arch ?? process.arch,
                    downloadTimeoutMs: deps.downloadTimeoutMs ?? 120000,
                  });
                  const next = readLocalBackendInfo(opts.backendDataDir, opts.runtimeDir);
                  Object.assign(info, next);
                  if (optKey) info.apiKey = optKey;
                  secret[0] = info.apiKey;
                  secret[1] = info.adminToken;
                  if (!Object.hasOwn(raw, "baseURL")) baseURL = info.baseURL || baseURL;
                  await ctx.kick();
                });
              }
              if (!info.adminToken) return { type: "failed", error: "secrets.json 缺少 adminToken，请在 18083 admin 页管理" };
              const adminToken = info.adminToken;
              const apiKey = info.apiKey;
              const origin = info.origin;
              return {
                url: "https://gemini.google.com/app",
                method: "code",
                instructions: "请用无痕窗口打开并登录 Gemini，按 F12 到 Network，复制 gemini.google.com 请求的完整 cookie 行（必须含 OSID），然后直接关闭无痕窗口，不要点退出登录。",
                callback: async (code) => {
                  try {
                    const parsed = parseCookieInput(code);
                    const picked = inputs?.authuser;
                    if (picked != null && String(picked).trim() !== "") {
                      const n = typeof picked === "number" ? picked : Number(String(picked).trim());
                      if (!Number.isInteger(n) || n < 0 || n > 9) return { type: "failed", error: "authuser 必须是 0 到 9 的整数" };
                      parsed.authuser = n;
                    }
                    const out = await importCookie(origin, adminToken, parsed, { fetchFn: deps.fetchFn, secrets: [apiKey, adminToken] });
                    return { type: "success", key: info.apiKey, metadata: { baseURL, account: out.id } };
                  } catch (err) {
                    return { type: "failed", error: redact(err?.message || err, [apiKey, adminToken, typeof code === "string" ? code : ""]) };
                  }
                },
              };
            } catch (err) {
              return { type: "failed", error: redact(err?.message || err, secret) };
            }
          },
        },
        {
          type: "api", label: "连接已有后端（地址 + API key）",
          placeholder: "填写已有后端的 API key，地址放在 baseURL",
          authorize: async (inputs) => ({
            type: "success", key: inputs?.key, metadata: { baseURL: normalizeBaseURL(inputs?.baseURL || baseURL) },
          }),
        },
      ],
      async loader(getAuth) {
        const cred = credOf(typeof getAuth === "function" ? await getAuth() : {});
        return {
          apiKey: cred.apiKey, baseURL: cred.baseURL,
          fetch: (req, init) => forwardManaged(req, init, {
            opts, auth: cred, getAuth,
            deps: {
              fetchImpl: deps.fetchImpl, usageReader: deps.usageReader, spawnFn: deps.spawnFn,
              probeFn: deps.probeFn, isAliveFn: deps.isAliveFn,
              upstreamModelReader: deps.upstreamModelReader,
              ensureBackendFn: opts.manageBackend ? () => ctx.kick() : undefined,
            },
          }),
        };
      },
      async usage(getAuth) {
        let auth;
        try {
          auth = typeof getAuth === "function" ? await getAuth() : {};
          // Prefer live quota from the managed backend (Google-side percentages
          // and reset times); fall back to the best-effort gemini.db snapshot.
          let rawWindows = null;
          try {
            if (typeof deps.quotaReader === "function") {
              rawWindows = await deps.quotaReader(auth);
            } else if (info.origin && info.adminToken) {
              rawWindows = await fetchBackendQuota({ origin: info.origin, adminToken: info.adminToken, fetchFn: deps.fetchImpl, timeoutMs: opts.requestTimeoutMs });
            }
          } catch { rawWindows = null; }
          if (!rawWindows || (Array.isArray(rawWindows) && rawWindows.length === 0)) {
            rawWindows = typeof deps.usageReader === "function"
              ? await deps.usageReader(auth)
              : readUsageWindows(info.dbPath, auth?.metadata ?? {}, opts.runtimeDir);
          }
          const user = auth?.metadata?.user || auth?.metadata?.email || rawWindows?.user;
          const out = { windows: asWindows(rawWindows), signIn: "kept" };
          // Add the backend's local-IP request-slot usage as aside windows: it renders
          // as a bar on the provider card but is never used by smart routing.
          try {
            let slots = null;
            if (typeof deps.slotReader === "function") slots = await deps.slotReader(auth);
            else if (info.origin && info.adminToken) {
              slots = await fetchBackendSlotUsage({ origin: info.origin, adminToken: info.adminToken, fetchFn: deps.fetchImpl, timeoutMs: opts.requestTimeoutMs });
            }
            if (Array.isArray(slots) && slots.length) out.windows = [...out.windows, ...slots];
          } catch { /* slot usage is best-effort; never break the quota card */ }
          if (user) out.user = user;
          return out;
        } catch (err) {
          return { windows: [], error: redact(err?.message || err, [...secret, auth?.key, auth?.apiKey]), signIn: "kept" };
        }
      },
    },
    provider: {
      id: "gemini-web",
      async models(_provider, { auth } = {}) {
        const cred = credOf(auth);
        const keys = [...secret, cred.apiKey, auth?.key, auth?.apiKey];
        const veil = (err) => Object.assign(new Error(redact(err?.message || err, keys)), err?.unreachable ? { unreachable: true } : {});
        const pull = () => modelList(cred.baseURL, cred.apiKey, deps);
        try { return await pull(); }
        catch (err) {
          if (!err?.unreachable || opts.manageBackend !== true) throw veil(err);
          try { await ctx.kick(); } catch { /* ensure failure still retries once */ }
          try { return await pull(); } catch (err2) { throw veil(err2); }
        }
      },
    },
  };
}
export default GeminiWebShellPlugin;
