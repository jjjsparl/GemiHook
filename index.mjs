import { parseOptions, readLocalBackendInfo } from "./lib/config.mjs";
import { ensureBackend } from "./lib/backend-manager.mjs";
import { ensureProvisioned } from "./lib/provision.mjs";
import { forwardManaged, listModels } from "./lib/forward.mjs";
import { readUsageWindows } from "./lib/usage-limit.mjs";

const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='6' fill='%234286f4'/%3E%3C/svg%3E";
function redact(msg, keys) {
  let text = String(msg ?? "");
  for (const key of keys) if (typeof key === "string" && key) text = text.split(key).join("[redacted]");
  return text;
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
async function modelList(baseURL, apiKey, deps) {
  const res = await (deps.listModels ?? listModels)(baseURL, apiKey, deps);
  if (res && typeof res.json === "function") {
    const body = await res.json();
    return Array.isArray(body?.data) ? body.data : body;
  }
  return res && Array.isArray(res.data) ? res.data : res;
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
  const baseURL = Object.hasOwn(raw, "baseURL") ? opts.baseURL : (info.baseURL || opts.baseURL);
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
        await ctx.kick();
      }).catch(fail);
    }
  }
  const credOf = (auth) => ({
    apiKey: auth?.key ?? auth?.apiKey ?? info.apiKey,
    baseURL: auth?.metadata?.baseURL || auth?.baseURL || baseURL,
    dbPath: info.dbPath, runtimeDir: opts.runtimeDir,
  });
  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider["gemini-web"] ??= { name: "Gemini Web", npm: "@ai-sdk/openai-compatible", api: baseURL, models: {} };
    },
    auth: {
      provider: "gemini-web", icon: ICON, maxConcurrency: 2,
      methods: [{
        type: "api", label: "Connect local Gemini Web",
        authorize: async (inputs) => ({ type: "success", key: inputs?.key ?? info.apiKey, metadata: { baseURL } }),
      }],
      async loader(getAuth) {
        const cred = credOf(typeof getAuth === "function" ? await getAuth() : {});
        return {
          apiKey: cred.apiKey, baseURL: cred.baseURL,
          fetch: (req, init) => forwardManaged(req, init, {
            opts, auth: cred, getAuth,
            deps: {
              fetchImpl: deps.fetchImpl, usageReader: deps.usageReader, spawnFn: deps.spawnFn,
              probeFn: deps.probeFn, isAliveFn: deps.isAliveFn,
              ensureBackendFn: opts.manageBackend ? () => ctx.kick() : undefined,
            },
          }),
        };
      },
      async usage(getAuth) {
        let auth;
        try {
          auth = typeof getAuth === "function" ? await getAuth() : {};
          const rawWindows = typeof deps.usageReader === "function"
            ? await deps.usageReader(auth)
            : readUsageWindows(info.dbPath, auth?.metadata ?? {}, opts.runtimeDir);
          const user = auth?.metadata?.user || auth?.metadata?.email || rawWindows?.user;
          const out = { windows: asWindows(rawWindows), signIn: "kept" };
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
