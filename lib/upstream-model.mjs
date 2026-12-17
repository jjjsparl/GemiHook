// Resolve the model the Go backend actually used for a request, so we can tell
// the user when a requested model (e.g. gemini-4-neon) was served by a
// different upstream model (e.g. "4 Hydrogen" after a downgrade). The backend
// only records this in /admin/api/requests as `upstream_model`; it does not
// expose it in the OpenAI-compatible response headers or body.

export function normalizeModelId(value) {
  let s = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/^gemini-/i, "")
    // Strip effort/tier suffix before flattening: "4 Neon High", "4-neon-high",
    // "gemini-4-neon-thinking" all denote the same Neon family.
    .replace(/[\s-]+(thinking|high|medium|low)$/i, "");
  return s.replace(/[^a-z0-9]/g, "");
}

// True when the actual upstream model differs from what was requested.
// Same model written two ways (gemini-4-neon vs "4 Neon" / "4 Neon High") is
// NOT a change; only a genuinely different family (e.g. Hydrogen) counts.
export function isModelChanged(requestedModel, upstreamModel) {
  const a = normalizeModelId(requestedModel);
  const b = normalizeModelId(upstreamModel);
  if (!a || !b) return false;
  return a !== b;
}

function numericTs(value) {
  if (value == null || value === "") return NaN;
  if (typeof value === "number") {
    return value > 1e12 ? value : value * 1000; // seconds vs milliseconds
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      return n > 1e12 ? n : n * 1000;
    }
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : NaN;
  }
  return NaN;
}

function pickItems(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.requests)) return body.requests;
  if (Array.isArray(body?.data)) return body.data;
  return [];
}

// Look up the upstream_model for the most recent matching request. Fail-open:
// any error returns null and the caller simply skips the annotation.
export async function fetchUpstreamModel({
  origin,
  adminToken,
  fetchFn,
  timeoutMs = 1500,
  requestedModel,
  startedAt = Date.now(),
} = {}) {
  if (!adminToken || typeof origin !== "string" || !origin || !requestedModel) return null;
  const doFetch = typeof fetchFn === "function" ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(`${String(origin).replace(/\/+$/, "")}/admin/api/requests`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: controller.signal,
    });
    if (!res || typeof res.json !== "function" || res.status !== 200) return null;
    const items = pickItems(await res.json());
    const want = normalizeModelId(requestedModel);
    const since = Number.isFinite(startedAt) ? startedAt - 5000 : -Infinity;

    let best = null;
    let bestTs = -Infinity;
    let fallback = null;
    let fallbackTs = -Infinity;
    for (const it of items) {
      const upstream = it?.upstream_model ?? it?.upstreamModel;
      if (!upstream) continue;
      const reqModel = it?.model ?? it?.request_model ?? it?.requested_model ?? it?.requestedModel;
      const ts = numericTs(it?.created_at ?? it?.timestamp ?? it?.time ?? it?.date);
      const when = Number.isFinite(ts) ? ts : 0;
      const candidate = { upstream: String(upstream), reqModel: String(reqModel ?? ""), ts: when };
      // Prefer requests that match the requested model and happened around now.
      if (want && normalizeModelId(reqModel) === want && when >= since && when >= bestTs) {
        best = candidate;
        bestTs = when;
      }
      if (when >= fallbackTs) {
        fallback = candidate;
        fallbackTs = when;
      }
    }
    return (best ?? fallback)?.upstream ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function modelChangedNotice(requestedModel, upstreamModel) {
  if (!isModelChanged(requestedModel, upstreamModel)) return null;
  return `\n\n[实际模型：${upstreamModel}]`;
}
