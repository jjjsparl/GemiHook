import { citeJSON, citeStream, dropLateReasoning } from "./cite.mjs";
import { applyRepeatGuard, validateCapabilities } from "./repeat-guard.mjs";
import { guardStream } from "./sse-guard.mjs";
import { repairCompletion, repairSSEStream } from "./tool-repair.mjs";
import { maybeConvertUsageLimit } from "./usage-limit.mjs";
import { fetchUpstreamModel, modelChangedNotice } from "./upstream-model.mjs";

const OPEN = "```tool_call";
const on = (v) => v !== false;

export function makeOpenAIError(status, message, extraHeaders = {}) {
  const type = status === 429 ? "rate_limit_error" : "api_error";
  return new Response(JSON.stringify({ error: { message, type, param: null, code: null } }), {
    status, headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function isConnErr(err) {
  if (err?.unreachable === true || err?.cause?.unreachable === true) return true;
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return false;
  const blob = `${err?.code || ""} ${err?.cause?.code || ""} ${err?.message || ""} ${err?.cause?.message || ""}`;
  return /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ECONNABORTED/.test(blob)
    || /fetch failed|network error|network failure|failed to fetch|socket hang up/i.test(blob);
}

export async function listModels(baseURL, apiKey, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const url = `${String(baseURL ?? "").replace(/\/+$/, "")}/models`;
  try {
    return await fetchImpl(url, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } });
  } catch (err) {
    if (!isConnErr(err)) throw err;
    const out = err instanceof Error ? err : new Error(String(err));
    out.unreachable = true;
    throw out;
  }
}

function isChat(input) {
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input ?? "");
  try { return new URL(raw, "http://127.0.0.1").pathname.endsWith("/chat/completions"); }
  catch { return raw.endsWith("/chat/completions"); }
}

function headerBag(input, req) {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  for (const [key, value] of new Headers(req.headers || undefined)) headers.set(key, value);
  return headers;
}

function asObject(body) {
  if (typeof body === "string") { try { return JSON.parse(body); } catch { return null; } }
  const view = body && typeof body === "object" && !ArrayBuffer.isView(body) && !(body instanceof ArrayBuffer);
  if (!view || typeof body.getReader === "function") return null;
  try { return structuredClone(body); } catch { return null; }
}

const unreachable = () => makeOpenAIError(502, "Bad gateway: failed to reach backend service", { "X-Gemini-Web-Backend": "unreachable" });
const isTimeout = (err) => err?.status === 504 && err?.phase === "PRE_HEADER";

function callFetch(fetchImpl, url, init, ms) {
  const parent = init?.signal;
  const ac = new AbortController();
  const onAbort = () => ac.abort(parent.reason);
  if (parent?.aborted) ac.abort(parent.reason);
  else parent?.addEventListener("abort", onAbort, { once: true });
  let timer;
  const kill = () => { if (timer) clearTimeout(timer); parent?.removeEventListener("abort", onAbort); };
  const req = Promise.resolve().then(() => fetchImpl(url, { ...init, signal: ac.signal }));
  if (!Number.isFinite(ms)) return req.finally(kill);
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(Object.assign(new Error("upstream timed out before response headers"), { status: 504, phase: "PRE_HEADER", name: "TimeoutError" }));
    }, ms);
  });
  return Promise.race([req, timeout]).finally(kill);
}

async function reach(fetchImpl, url, init, opts, deps) {
  const once = () => callFetch(fetchImpl, url, init, opts.requestTimeoutMs);
  const map = (err) => (isTimeout(err) ? makeOpenAIError(504, err.message) : isConnErr(err) ? unreachable() : makeOpenAIError(502, err?.message || "Bad gateway"));
  try { return await once(); }
  catch (err) {
    const retry = !isTimeout(err) && !init.signal?.aborted && isConnErr(err) && opts.manageBackend === true && typeof deps.ensureBackendFn === "function";
    if (!retry) { if (init.signal?.aborted && !isTimeout(err)) throw err; return map(err); }
    try { await deps.ensureBackendFn(); } catch { /* one retry follows */ }
    try { return await once(); } catch (err2) { return map(err2); }
  }
}

function pipeSSE(res, opts, controller) {
  const body = guardStream(res.body, {
    thinkingTimeoutMs: opts.thinkingTimeoutMs, requestTimeoutMs: opts.requestTimeoutMs, loopDetect: opts.loopDetect,
    loopWindowLines: opts.loopWindowLines, loopRepeatThreshold: opts.loopRepeatThreshold, controller,
  }).stream;
  return dropLateReasoning(citeStream(body, { stripCitations: on(opts.stripCitations) }));
}

function payloads(ev) {
  return ev.split("\n").map((line) => line.endsWith("\r") ? line.slice(0, -1) : line).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
}
function choicesOf(payload) {
  try { return JSON.parse(payload).choices || []; } catch { return null; }
}
function eventHold(ev) {
  return payloads(ev).some((payload) => {
    if (!payload || payload === "[DONE]") return false;
    const choices = choicesOf(payload);
    if (!choices) return payload.includes("`");
    return choices.some((ch) => (typeof ch?.delta?.content === "string" && ch.delta.content.includes("`")) || Array.isArray(ch?.delta?.tool_calls));
  });
}
function fencePending(events) {
  const text = events.flatMap(payloads).flatMap((payload) => {
    if (!payload || payload === "[DONE]") return [];
    const choices = choicesOf(payload);
    if (!choices) return [payload];
    return choices.map((ch) => ch?.delta?.content).filter((c) => typeof c === "string");
  }).join("");
  let i = 0, open = false;
  while (i < text.length) {
    const at = text.indexOf("```", i);
    if (at < 0) return open || /`{1,2}$/.test(text);
    const head = text.slice(at, at + OPEN.length);
    if (!open && OPEN.startsWith(head) && head.length < OPEN.length) return true;
    if (!open && head === OPEN) { open = true; i = at + OPEN.length; continue; }
    if (open) open = false;
    i = at + 3;
  }
  return open || /`{1,2}$/.test(text);
}

function repairLive(body) {
  const dec = new TextDecoder(), enc = new TextEncoder();
  return new ReadableStream({
    async start(ctrl) {
      const reader = body.getReader();
      let buf = "", held = [];
      const push = (s) => { if (s) ctrl.enqueue(enc.encode(s)); };
      const flush = (force) => {
        if (!held.length || (!force && fencePending(held))) return;
        push(repairSSEStream(`${held.join("\n\n")}\n\n`));
        held = [];
      };
      const take = (final) => {
        const parts = buf.split(/\n\n/);
        buf = parts.pop() ?? "";
        for (const ev of parts) {
          if (!ev) continue;
          if (held.length || eventHold(ev)) { held.push(ev); flush(payloads(ev).includes("[DONE]")); }
          else push(`${ev}\n\n`);
        }
        if (final && (buf || held.length)) { if (buf) held.push(buf); flush(true); }
      };
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          buf += typeof step.value === "string" ? step.value : dec.decode(step.value, { stream: true });
          take(false);
        }
        buf += dec.decode();
        take(true);
        ctrl.close();
      } catch (err) { ctrl.error(err); }
    },
  });
}

function sseFailStatus(err) {
  const phase = err?.phase || err?.cause?.phase;
  const status = Number(err?.status ?? err?.cause?.status);
  if (phase === "PRE_HEADER") return status === 502 || isConnErr(err) || isConnErr(err?.cause) ? 502 : 504;
  return status === 504 ? 504 : 502;
}
const hasBytes = (v) => (typeof v === "string" ? v.length : v?.byteLength || 0) > 0;

// Hold the terminal [DONE] event, and just before it append a visible notice
// chunk when the backend actually used a different model. Everything else is
// passed through untouched and as soon as it arrives (no TTFB penalty).
function injectNoticeBeforeDone(stream, resolveNotice, requestedModel) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return new ReadableStream({
    async start(ctrl) {
      const reader = stream.getReader();
      let buf = "";
      let heldDone = null;
      const emit = (event) => { if (event) ctrl.enqueue(enc.encode(event)); };
      const drain = (final) => {
        let at;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const event = buf.slice(0, at + 2);
          buf = buf.slice(at + 2);
          const isDone = /(?:^|\n)data:\s*\[DONE\]\s*(?:\n|$)/.test(event);
          if (isDone) { heldDone = event; continue; } // hold, do not emit yet
          emit(event);
        }
        if (final && buf) { emit(buf); buf = ""; }
      };
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          buf += typeof step.value === "string" ? step.value : dec.decode(step.value, { stream: true });
          drain(false);
        }
        buf += dec.decode();
        drain(true);
        let notice = null;
        try { notice = await resolveNotice(); } catch { /* fail-open */ }
        if (notice && requestedModel) {
          const chunk = {
            id: "magpie-model-notice", object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000), model: requestedModel,
            choices: [{ index: 0, delta: { content: notice }, finish_reason: null }],
          };
          emit(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        if (heldDone) emit(heldDone);
        ctrl.close();
      } catch (err) { ctrl.error(err); }
    },
  });
}

async function openSSE(res, opts, controller, annotation) {
  let stream = pipeSSE(res, opts, controller);
  if (on(opts.repairToolJson)) stream = repairLive(stream);
  if (annotation) stream = injectNoticeBeforeDone(stream, annotation.resolve, annotation.requestedModel);
  const reader = stream.getReader();
  try {
    let first = await reader.read();
    while (!first.done && !hasBytes(first.value)) first = await reader.read();
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(new ReadableStream({
      async start(ctrl) {
        try {
          for (let chunk = first; !chunk.done; chunk = await reader.read()) if (hasBytes(chunk.value)) ctrl.enqueue(chunk.value);
          ctrl.close();
        } catch (err) { ctrl.error(err); }
      },
      cancel(reason) { return reader.cancel(reason); },
    }), { status: res.status, statusText: res.statusText, headers });
  } catch (err) {
    await reader.cancel().catch(() => {});
    return makeOpenAIError(sseFailStatus(err), err?.message || "Bad gateway");
  }
}

async function finishJson(res, opts, annotation) {
  const headers = new Headers(res.headers);
  let text = await res.text();
  if (on(opts.stripCitations)) { try { text = citeJSON(text); } catch { /* keep original JSON */ } }
  if (on(opts.repairToolJson)) { try { text = JSON.stringify(repairCompletion(JSON.parse(text)).value); } catch { /* keep original JSON */ } }
  if (annotation) {
    try {
      const notice = await annotation.resolve();
      if (notice) {
        const parsed = JSON.parse(text);
        const contentKey = parsed?.choices?.[0]?.message;
        if (contentKey && typeof contentKey.content === "string") {
          contentKey.content += notice;
          text = JSON.stringify(parsed);
        }
      }
    } catch { /* keep original JSON */ }
  }
  headers.delete("content-length");
  return new Response(text, { status: res.status, statusText: res.statusText, headers });
}

export async function forwardManaged(input, init, ctx = {}) {
  const req = init || {}, opts = ctx.opts || {}, auth = ctx.auth || {}, deps = ctx.deps || {};
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  if (req.signal) {
    if (req.signal.aborted) controller.abort(req.signal.reason);
    else req.signal.addEventListener("abort", () => controller.abort(req.signal.reason), { once: true });
  }
  const headers = headerBag(input, req);
  if (!headers.has("authorization") && auth.apiKey) headers.set("authorization", `Bearer ${auth.apiKey}`);
  const chat = isChat(input);
  let body = req.body;
  let requestedModel = null;
  if (body === undefined && input instanceof Request) body = await input.clone().text();
  if (chat) {
    const parsed = asObject(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.model === "string" && parsed.model) requestedModel = parsed.model;
      if (!Object.hasOwn(parsed, "reasoning_effort") && opts.defaultEffort) parsed.reasoning_effort = opts.defaultEffort;
      const guarded = applyRepeatGuard(parsed, { maxRepeatToolCalls: opts.maxRepeatToolCalls });
      const verdict = validateCapabilities(guarded.body, { allowTools: opts.allowTools, allowImages: opts.allowImages });
      if (verdict.ok === false) return makeOpenAIError(verdict.status, verdict.message);
      body = JSON.stringify(guarded.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
  }
  const base = String(auth.baseURL || "").replace(/\/+$/, "");
  const sent = { method: req.method || (input instanceof Request ? input.method : chat ? "POST" : "GET"), headers, signal: controller.signal };
  if (body != null) sent.body = body;
  const startedAt = Date.now();
  const res = await reach(fetchImpl, chat ? `${base}/chat/completions` : input, sent, opts, deps);
  if (!chat || !(res instanceof Response)) return res;
  let current = res;
  if (!res.ok) {
    const dbPath = auth.dbPath ?? opts.dbPath;
    const runtimeDir = auth.runtimeDir ?? opts.runtimeDir ?? ".local";
    const getAuth = typeof ctx.getAuth === "function" ? ctx.getAuth : async () => ({ apiKey: auth.apiKey, metadata: auth, dbPath, runtimeDir });
    const converted = await maybeConvertUsageLimit(res, getAuth, deps.usageReader, { ipSlotFullRetryAfterMs: opts.ipSlotFullRetryAfterMs, dbPath, runtimeDir });
    if (converted?.status === 429) {
      const code = (await converted.clone().json().catch(() => null))?.error?.code;
      if (code === "ip_slot_full" || code === "usage_limit_reached") return converted;
    }
    current = converted;
    if (!current?.ok) return current;
  }
  const type = (current.headers.get("content-type") || "").toLowerCase();
  // If the backend reports a different actual model, append a visible notice.
  // Resolve it lazily (after the stream/body is consumed) and fail-open.
  let annotation = null;
  if (requestedModel && res.ok) {
    const reader = typeof deps.upstreamModelReader === "function"
      ? deps.upstreamModelReader
      : (args) => fetchUpstreamModel({
        origin: args.origin, adminToken: args.adminToken, fetchFn: args.fetchFn,
        requestedModel: args.requestedModel, startedAt: args.startedAt,
      });
    const args = {
      requestedModel, startedAt, origin: auth.origin, adminToken: auth.adminToken, fetchFn: fetchImpl,
    };
    annotation = {
      requestedModel,
      resolve: async () => {
        try {
          const upstream = await reader(args);
          return modelChangedNotice(requestedModel, upstream);
        } catch { return null; }
      },
    };
  }
  if (!type.includes("text/event-stream")) return finishJson(current, opts, annotation);
  return openSSE(current, opts, controller, annotation);
}
