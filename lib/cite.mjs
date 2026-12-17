const CITE_RE = /\[cite:[^\]]*\]/g;
const OPEN = "[cite:";
const FIELDS = ["content", "reasoning", "reasoning_content"];

function holdAt(s) {
  const i = s.lastIndexOf("[");
  if (i < 0) return -1;
  const tail = s.slice(i);
  return OPEN.startsWith(tail) || (tail.startsWith(OPEN) && !tail.includes("]")) ? i : -1;
}
export function stripCites(text) {
  const s = String(text ?? "").replace(CITE_RE, "");
  const i = holdAt(s);
  return i >= 0 && s.startsWith(OPEN, i) ? s.slice(0, i) : s;
}
export class CiteFilter {
  #b = "";
  pending() { return this.#b.length > 0; }
  push(piece) {
    this.#b += piece == null ? "" : String(piece);
    const cut = holdAt(this.#b);
    const emit = stripCites(cut < 0 ? this.#b : this.#b.slice(0, cut));
    this.#b = cut < 0 ? "" : this.#b.slice(cut);
    return emit;
  }
  flush() { const out = stripCites(this.#b); this.#b = ""; return out; }
}
function hasBody(d) {
  return (typeof d?.content === "string" && d.content.length > 0) || (Array.isArray(d?.tool_calls) && d.tool_calls.length > 0);
}
function use(state, key) {
  return state.filters.get(key) ?? state.filters.set(key, new CiteFilter()).get(key);
}
function scrubDelta(delta, state, idx) {
  for (const field of FIELDS) if (typeof delta[field] === "string") delta[field] = use(state, `${idx}:${field}`).push(delta[field]);
  for (const [i, tc] of (delta.tool_calls || []).entries()) {
    const fn = tc?.function;
    if (fn && typeof fn.arguments === "string") fn.arguments = use(state, `${idx}:arg:${tc.index ?? i}`).push(fn.arguments);
  }
}
function drain(state, idx, fields) {
  const delta = {};
  for (const field of fields) {
    const f = state.filters.get(`${idx}:${field}`);
    if (!f?.pending()) continue;
    const text = f.flush();
    if (text) delta[field] = text;
  }
  return Object.keys(delta).length ? delta : null;
}
function flushPending(state, meta) {
  const byIdx = new Map();
  for (const [key, f] of state.filters) {
    if (!f.pending()) continue;
    const text = f.flush();
    if (!text) continue;
    const [idx, kind, arg] = key.split(":");
    const delta = byIdx.get(idx) ?? {};
    if (kind === "arg") (delta.tool_calls ??= []).push({ index: Number(arg), function: { arguments: text } });
    else delta[kind] = text;
    byIdx.set(idx, delta);
  }
  if (!byIdx.size) return "";
  const choices = [...byIdx].map(([index, delta]) => ({ index: Number(index), delta, finish_reason: null }));
  return `data: ${JSON.stringify({ id: meta.id, object: meta.object, choices })}\n\n`;
}
function rewrite(obj, state, release) {
  const pres = [];
  for (const ch of obj.choices || []) {
    const delta = ch?.delta;
    if (!delta || typeof delta !== "object") continue;
    const idx = ch.index ?? 0;
    if (release && hasBody(delta)) {
      const extra = drain(state, idx, ["reasoning", "reasoning_content"]);
      if (extra) pres.push({ index: idx, delta: extra, finish_reason: null });
    }
    scrubDelta(delta, state, idx);
  }
  const head = pres.length ? [{ id: obj.id, object: obj.object || "chat.completion.chunk", choices: pres }] : [];
  return [...head, obj];
}
async function* sseEvents(body) {
  if (!body || (typeof body.getReader !== "function" && typeof body[Symbol.asyncIterator] !== "function")) throw new TypeError("cite stream body required");
  const dec = new TextDecoder();
  let buf = "";
  const read = async function* () {
    if (typeof body.getReader !== "function") { yield* body; return; }
    const reader = body.getReader();
    try { for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; } }
    finally { reader.releaseLock(); }
  };
  for await (const chunk of read()) {
    buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    let n;
    while ((n = buf.indexOf("\n\n")) >= 0) {
      const ev = buf.slice(0, n);
      buf = buf.slice(n + 2);
      if (ev) yield ev;
    }
  }
  buf += dec.decode();
  if (buf) yield buf;
}
function splitData(ev) {
  const data = [];
  for (const line of ev.split("\n")) {
    const l = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""));
  }
  return data.length ? data.join("\n") : null;
}
function streamFrom(gen) {
  return new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      try {
        for await (const part of gen) if (part) controller.enqueue(enc.encode(part));
        controller.close();
      } catch (err) { controller.error(err); }
    },
  });
}
function* jsonOrRaw(ev, onObj) {
  const payload = splitData(ev);
  if (payload == null) { yield ev + "\n\n"; return; }
  if (payload.trim() === "[DONE]") { yield { done: true, ev }; return; }
  let obj;
  try { obj = JSON.parse(payload); } catch { yield ev + "\n\n"; return; }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) { yield ev + "\n\n"; return; }
  yield* onObj(obj);
}
function pump(body, onObj, tail) {
  return streamFrom((async function* () {
    for await (const ev of sseEvents(body)) {
      for await (const item of jsonOrRaw(ev, onObj(ev))) {
        if (item?.done) { if (tail) yield tail(); yield item.ev + "\n\n"; }
        else yield item;
      }
    }
    if (tail) yield tail();
  })());
}
export function citeStream(body, opts = {}) {
  const strip = opts.stripCitations !== false;
  const release = opts.releaseReasoningBeforeContent !== false;
  const state = { filters: new Map() };
  const meta = { object: "chat.completion.chunk" };
  return pump(body, (ev) => function* (obj) {
    if (obj.id) meta.id = obj.id;
    if (obj.object) meta.object = obj.object;
    if (!strip) { yield ev + "\n\n"; return; }
    for (const frame of rewrite(obj, state, release)) yield `data: ${JSON.stringify(frame)}\n\n`;
  }, () => flushPending(state, meta));
}
function scrubLate(obj, started) {
  const choices = [];
  for (const ch of obj.choices || []) {
    const idx = ch.index ?? 0;
    if (!ch.delta || typeof ch.delta !== "object") { choices.push(ch); continue; }
    const delta = { ...ch.delta };
    let removed = false;
    if (started.get(idx)) for (const field of ["reasoning", "reasoning_content"]) if (field in delta) { delete delta[field]; removed = true; }
    if (removed && Object.keys(delta).length === 0 && ch.finish_reason == null) continue;
    if (hasBody(delta)) started.set(idx, true);
    choices.push({ ...ch, delta });
  }
  return choices.length ? [{ ...obj, choices }] : [];
}
export function dropLateReasoning(body) {
  const started = new Map();
  return pump(body, () => function* (obj) {
    if (!Array.isArray(obj.choices)) { yield `data: ${JSON.stringify(obj)}\n\n`; return; }
    for (const frame of scrubLate(obj, started)) yield `data: ${JSON.stringify(frame)}\n\n`;
  }, null);
}
function scrubNode(node) {
  if (!node || typeof node !== "object") return;
  for (const field of FIELDS) if (typeof node[field] === "string") node[field] = stripCites(node[field]);
  for (const tc of node.tool_calls || []) if (typeof tc?.function?.arguments === "string") tc.function.arguments = stripCites(tc.function.arguments);
}
export function citeJSON(text) {
  const obj = JSON.parse(text);
  for (const ch of obj?.choices || []) { scrubNode(ch?.message); scrubNode(ch?.delta); }
  return JSON.stringify(obj);
}
