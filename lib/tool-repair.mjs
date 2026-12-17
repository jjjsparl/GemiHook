const OPEN = "```tool_call";
const isStruct = (v) => !!v && typeof v === "object";
const tryParse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
const stripCites = (s) => s.replace(/\[cite:\s*\d+\]/gi, "");

function scan(src, close) {
  let out = "";
  const st = [];
  let str = false;
  let esc = false;
  const pair = { "{": "}", "[": "]" };
  for (const c of src) {
    if (str) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') str = false;
      continue;
    }
    if (c === '"') { str = true; out += c; continue; }
    if (close && (c === "{" || c === "[")) { st.push(c); out += c; continue; }
    if (c === "}" || c === "]") {
      if (close) {
        const want = c === "}" ? "{" : "[";
        while (st.length && st.at(-1) !== want) out += pair[st.pop()];
        if (!(st.length && st.at(-1) === want)) continue;
        st.pop();
      }
      out = out.replace(/,\s*$/, "");
      out += c;
      continue;
    }
    out += c;
  }
  if (close && str) out += '"';
  while (close && st.length) { out = out.replace(/,\s*$/, ""); out += pair[st.pop()]; }
  return out;
}

const asJson = (s, raw) => {
  const v = tryParse(s);
  if (!isStruct(v)) return null;
  return { ok: true, text: s === raw && !/\[cite:\s*\d+\]/i.test(String(raw)) ? raw : JSON.stringify(v), value: v };
};

function repairString(original, full) {
  if (typeof original !== "string") return null;
  const base = scan(stripCites(original), false);
  return asJson(base, original) || (full ? asJson(scan(base, true), original) : null);
}

export function repairJsonText(text) {
  const original = typeof text === "string" ? text : "";
  return repairString(original, true) || { ok: false, text: original };
}

function normalizeArgs(args) {
  if (typeof args !== "string") return isStruct(args) ? JSON.stringify(args) : null;
  const r = repairJsonText(args);
  const text = r.ok ? r.text : args;
  return tryParse(text) === undefined ? null : text;
}

function callsFromBody(body, start) {
  const r = repairJsonText(String(body ?? "").trim());
  if (!r.ok) return null;
  const list = Array.isArray(r.value) ? r.value : [r.value];
  const calls = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const argumentsText = isStruct(item) && !Array.isArray(item) && typeof item.name === "string" ? normalizeArgs(item.arguments) : null;
    if (argumentsText == null) return null;
    calls.push({ id: `call_${start + i}`, type: "function", function: { name: item.name, arguments: argumentsText } });
  }
  return calls;
}

function splitFences(content, allowUnclosed) {
  const calls = [];
  let rest = "";
  let pos = 0;
  while (pos < content.length) {
    const start = content.indexOf(OPEN, pos);
    if (start < 0) { rest += content.slice(pos); break; }
    const bodyAt = start + OPEN.length;
    const end = content.indexOf("```", bodyAt);
    const built = end < 0
      ? (allowUnclosed ? callsFromBody(content.slice(bodyAt), calls.length) : null)
      : callsFromBody(content.slice(bodyAt, end), calls.length);
    if (end < 0) {
      if (built) { rest += content.slice(pos, start); calls.push(...built); }
      else rest += content.slice(pos);
      break;
    }
    if (built) { rest += content.slice(pos, start); calls.push(...built); }
    else rest += content.slice(pos, end + 3);
    pos = end + 3;
  }
  return { calls, rest };
}

function repairArgs(list, full) {
  if (!Array.isArray(list)) return { list: [], changed: false, failed: false };
  let changed = false;
  let failed = false;
  const next = list.map((tc) => {
    const args = tc?.function?.arguments;
    if (typeof args !== "string") return tc;
    const hit = repairString(args, full);
    if (!hit) { failed = true; return tc; }
    if (hit.text !== args) changed = true;
    return { ...tc, type: tc.type || "function", function: { ...tc.function, arguments: hit.text } };
  });
  return { list: next, changed, failed };
}

function applyChoices(value, full) {
  let best = { repaired: false, source: "passthrough", toolCalls: [] };
  let marker = false;
  for (const choice of value?.choices || []) {
    const msg = choice?.message || choice?.delta;
    if (!msg || typeof msg !== "object") continue;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const argRes = repairArgs(msg.tool_calls, full);
      msg.tool_calls = argRes.list;
      if (argRes.changed) best = { repaired: true, source: "tool_calls", toolCalls: argRes.list };
      else if (argRes.failed) marker = true;
      continue;
    }
    if (typeof msg.content !== "string" || !msg.content.includes(OPEN)) continue;
    const { calls, rest } = splitFences(msg.content, full);
    if (!calls.length) { marker = true; continue; }
    msg.content = rest.trim() ? rest : null;
    msg.tool_calls = calls;
    choice.finish_reason = "tool_calls";
    best = { repaired: true, source: "content_fence", toolCalls: calls };
  }
  if (!best.repaired && marker) value._repair_marker = "repaired:false";
  return best;
}

function repairObject(obj, full) {
  try {
    const value = structuredClone(obj ?? {});
    return { ...applyChoices(value, full), value };
  } catch {
    return { repaired: false, source: "passthrough", toolCalls: [], value: obj };
  }
}

export function repairToolCalls(toolCalls) {
  try {
    const res = repairArgs(structuredClone(toolCalls ?? []), true);
    return { repaired: res.changed, source: res.changed ? "tool_calls" : "passthrough", toolCalls: res.list };
  } catch {
    return { repaired: false, source: "passthrough", toolCalls: Array.isArray(toolCalls) ? toolCalls : [] };
  }
}

export const repairCompletion = (obj) => repairObject(obj, true);
export const repairChunk = (obj) => repairObject(obj, false);

const frame = (base, index, delta, finish) => ({
  id: base.id, object: base.object || "chat.completion.chunk",
  choices: [{ index, delta, finish_reason: finish }],
});

export function repairSSEStream(body) {
  try {
    const raw = typeof body === "string" ? body : "";
    const events = [];
    let data = [];
    const flushEv = () => { if (data.length) events.push(data.join("\n")); data = []; };
    for (const line of raw.split(/\r?\n/)) {
      if (!line) flushEv();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    flushEv();
    const pending = new Map();
    const opened = new Map();
    const baseOf = new Map();
    const converted = new Map();
    const out = [];
    let seq = 0;
    const emit = (obj) => out.push(`data: ${JSON.stringify(obj)}`);
    const release = (index, text, bad) => {
      if (!text) return;
      const obj = frame(baseOf.get(index) || {}, index, { content: text }, null);
      if (bad) obj._repair_marker = "repaired:false";
      emit(obj);
    };
    const emitTools = (index, calls) => {
      converted.set(index, true);
      seq += calls.length;
      emit(frame(baseOf.get(index) || {}, index, {
        tool_calls: calls.map((c, i) => ({ index: seq - calls.length + i, id: c.id, type: c.type, function: c.function })),
      }, "tool_calls"));
    };
    const pump = (index, force) => {
      let text = pending.get(index) || "";
      let isOpen = opened.get(index) || false;
      for (;;) {
        if (!isOpen) {
          const at = text.indexOf("```");
          if (at < 0) {
            const keep = !force && text.endsWith("``") ? 2 : !force && text.endsWith("`") ? 1 : 0;
            release(index, text.slice(0, text.length - keep), false);
            text = text.slice(text.length - keep);
            break;
          }
          if (at > 0) { release(index, text.slice(0, at), false); text = text.slice(at); }
          if (OPEN.startsWith(text) && text.length < OPEN.length) {
            if (force) release(index, text, false);
            text = force ? "" : text;
            break;
          }
          if (!text.startsWith(OPEN)) { release(index, "```", false); text = text.slice(3); continue; }
          isOpen = true;
        }
        const end = text.indexOf("```", OPEN.length);
        if (end < 0) {
          if (!force) break;
          const built = callsFromBody(text.slice(OPEN.length), seq);
          if (built) emitTools(index, built);
          else release(index, text, true);
          text = "";
          isOpen = false;
          break;
        }
        const built = callsFromBody(text.slice(OPEN.length, end), seq);
        if (built) emitTools(index, built);
        else release(index, text.slice(0, end + 3), true);
        text = text.slice(end + 3);
        isOpen = false;
      }
      pending.set(index, text);
      opened.set(index, isOpen);
    };
    for (const payload of events) {
      if (payload === "[DONE]") {
        for (const index of [...pending.keys()]) pump(index, true);
        out.push("data: [DONE]");
        continue;
      }
      let obj;
      try { obj = JSON.parse(payload); } catch { out.push(`data: ${payload}`); continue; }
      let keep = false;
      for (const choice of obj.choices || []) {
        const index = choice.index ?? 0;
        baseOf.set(index, obj);
        const delta = choice.delta || {};
        if (typeof delta.content === "string") {
          pending.set(index, (pending.get(index) || "") + delta.content);
          pump(index, false);
          delete delta.content;
        }
        if (Array.isArray(delta.tool_calls)) {
          delta.tool_calls = repairArgs(delta.tool_calls, false).list;
          keep = true;
        }
        if (choice.finish_reason) {
          pump(index, true);
          if (converted.get(index)) choice.finish_reason = "tool_calls";
          keep = true;
        } else if (Object.keys(delta).length) keep = true;
      }
      if (keep) emit(obj);
    }
    for (const index of [...pending.keys()]) pump(index, true);
    return `${out.join("\n\n")}${out.length ? "\n\n" : ""}`;
  } catch {
    return typeof body === "string" ? body : "";
  }
}
