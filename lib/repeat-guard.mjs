export function canonicalJson(value) {
  if (typeof value === "string") {
    try {
      return canonicalize(JSON.parse(value));
    } catch {
      return value.replace(/\s+/g, "");
    }
  }
  return canonicalize(value);
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
}

function argCanon(raw) {
  if (typeof raw === "string") {
    try {
      return canonicalJson(JSON.parse(raw));
    } catch {
      return raw.replace(/\s+/g, "");
    }
  }
  return raw === undefined ? "" : canonicalJson(raw);
}

export function toolCallSignature(calls) {
  const parts = (Array.isArray(calls) ? calls : []).map((call) => {
    const fn = call?.function && typeof call.function === "object" ? call.function : call ?? {};
    return [String(fn.name ?? ""), argCanon(fn.arguments)];
  });
  parts.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return parts.map(([name, args]) => `${name}\u0000${args}`).join("\u0001");
}

export function scanRepeats(messages, maxRepeatToolCalls) {
  const list = Array.isArray(messages) ? messages : [];
  let index = list.length - 1;
  let repeatCount = 0;
  let signature = "";
  while (index >= 0) {
    while (index >= 0 && list[index]?.role === "tool") index -= 1;
    const msg = list[index];
    if (!(msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)) break;
    const sig = toolCallSignature(msg.tool_calls);
    if (repeatCount === 0) {
      signature = sig;
      repeatCount = 1;
    } else if (sig === signature) repeatCount += 1;
    else break;
    index -= 1;
  }
  const triggered = repeatCount >= maxRepeatToolCalls;
  return { triggered, repeatCount, signature, action: triggered ? "inject_stop_hint" : "pass" };
}

const STOP_HINT = "停止重复调用同一工具。请直接汇总已有结果并给出最终答复，不要再次发起相同的工具调用。";

export function applyRepeatGuard(body, opts = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const outcome = scanRepeats(messages, opts.maxRepeatToolCalls ?? 3);
  const next = { ...body };
  if (Array.isArray(body?.messages)) {
    next.messages = structuredClone(body.messages);
    if (outcome.triggered) next.messages.push({ role: "system", content: STOP_HINT });
  }
  return { body: next, outcome };
}

function hasImage(messages) {
  return Array.isArray(messages) && messages.some((msg) => Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "image_url" || part?.type === "image"));
}

function rejected(message, code) {
  return { ok: false, status: 400, message, error: { error: { message, type: "invalid_request_error", param: null, code } } };
}

export function validateCapabilities(body, opts = {}) {
  if (opts.allowTools === false && Array.isArray(body?.tools) && body.tools.length > 0) {
    return rejected("tools 被关闭，请求不得携带 tools", "tools_disabled");
  }
  if (opts.allowImages === false && hasImage(body?.messages)) {
    return rejected("images 被关闭，请求不得携带 image_url 或 image 内容块", "images_disabled");
  }
  return { ok: true };
}
