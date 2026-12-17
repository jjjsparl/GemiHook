const enc = new TextEncoder();

function guardError(message, phase, status, cause) {
  const err = new Error(message);
  err.name = "SseGuardError";
  err.phase = phase;
  err.status = status;
  if (cause) err.cause = cause;
  return err;
}

export function guardStream(body, opts = {}) {
  if (!body || typeof body.getReader !== "function") throw new TypeError("guardStream expects a ReadableStream");
  const thinkingTimeoutMs = opts.thinkingTimeoutMs ?? 90000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 180000;
  const loopDetect = opts.loopDetect !== false;
  const loopWindowLines = opts.loopWindowLines ?? 12;
  const loopRepeatThreshold = opts.loopRepeatThreshold ?? 4;
  const controller = opts.controller ?? new AbortController();
  const dec = new TextDecoder();
  let stop = () => {};
  const stream = new ReadableStream({
    async start(ctrl) {
      const reader = body.getReader();
      let phase = "PRE_HEADER";
      let settled = false;
      let thinkTimer = null;
      let idleTimer = null;
      let pending = new Uint8Array(0);
      let end0 = -1;
      let end1 = -1;
      const win = [];
      const clearTimers = () => {
        if (thinkTimer) clearTimeout(thinkTimer);
        if (idleTimer) clearTimeout(idleTimer);
        thinkTimer = idleTimer = null;
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reader.cancel(err).catch(() => {});
        if (!controller.signal.aborted) controller.abort();
        try { ctrl.error(err); } catch { /* already closed */ }
      };
      const noteOut = (bytes) => {
        for (let i = 0; i < bytes.length; i += 1) { end0 = end1; end1 = bytes[i]; }
      };
      const enqueueOut = (bytes) => { noteOut(bytes); ctrl.enqueue(bytes); };
      const trip = (content) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reader.cancel().catch(() => {});
        if (!controller.signal.aborted) controller.abort();
        if (end1 !== -1 && !(end0 === 10 && end1 === 10)) enqueueOut(enc.encode(end1 === 10 ? "\n" : "\n\n"));
        const payload = { id: "chatcmpl-sse-guard", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
        enqueueOut(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
        enqueueOut(enc.encode("data: [DONE]\n\n"));
        ctrl.close();
      };
      stop = () => {
        if (settled) { clearTimers(); reader.cancel().catch(() => {}); return; }
        fail(guardError(phase === "PRE_HEADER" ? "upstream aborted before first byte" : "upstream aborted", phase, phase === "PRE_HEADER" ? 504 : 502));
      };
      controller.signal.addEventListener("abort", () => stop(), { once: true });
      const armThink = () => {
        if (thinkTimer) return;
        thinkTimer = setTimeout(() => { thinkTimer = null; trip("[thinking_timeout] 思考时长已超过上限，已中止上游并结束本次回复。"); }, thinkingTimeoutMs);
      };
      const enterContent = () => {
        phase = "STREAMING_CONTENT";
        if (thinkTimer) { clearTimeout(thinkTimer); thinkTimer = null; }
      };
      const noteReason = (text) => {
        if (!loopDetect || phase !== "STREAMING_THINKING") return;
        for (const raw of text.split("\n")) {
          const norm = raw.trim().replace(/\s+/g, " ");
          if (!norm) continue;
          win.push(norm);
          if (win.length > loopWindowLines) win.shift();
          let n = 0;
          for (const item of win) if (item === norm) n += 1;
          if (n >= loopRepeatThreshold) {
            trip("[thinking_loop_detected] 检测到推理内容重复循环，已中止上游并结束本次回复。");
            return;
          }
        }
      };
      const inspect = (text) => {
        if (phase !== "STREAMING_THINKING") return;
        const line = text.replace(/\r?\n$/, "");
        if (!line.startsWith("data:")) return;
        let data = line.slice(5);
        if (data.startsWith(" ")) data = data.slice(1);
        if (!data || data === "[DONE]") return;
        let obj;
        try { obj = JSON.parse(data); } catch { return; }
        let content = false;
        const reasons = [];
        for (const ch of obj.choices || []) {
          const d = ch?.delta || {};
          if ((typeof d.content === "string" && d.content.length > 0) || (Array.isArray(d.tool_calls) && d.tool_calls.length > 0)) content = true;
          if (typeof d.reasoning_content === "string") reasons.push(d.reasoning_content);
          if (typeof d.reasoning === "string") reasons.push(d.reasoning);
        }
        if (content) enterContent();
        else noteReason(reasons.join("\n"));
      };
      const pushBytes = (chunk) => {
        const merged = new Uint8Array(pending.length + chunk.byteLength);
        merged.set(pending, 0);
        merged.set(chunk, pending.length);
        let start = 0;
        for (let i = 0; i < merged.length; i += 1) {
          if (merged[i] !== 10) continue;
          const line = merged.slice(start, i + 1);
          enqueueOut(line);
          inspect(dec.decode(line, { stream: true }));
          start = i + 1;
          if (settled) { pending = new Uint8Array(0); return; }
        }
        pending = merged.slice(start);
      };
      const readNext = async () => {
        const waitPhase = phase;
        if (waitPhase !== "STREAMING_THINKING") {
          idleTimer = setTimeout(() => {
            idleTimer = null;
            fail(guardError(waitPhase === "PRE_HEADER" ? "upstream timed out before first byte" : "upstream read idle exceeded requestTimeoutMs", waitPhase, 504));
          }, requestTimeoutMs);
        }
        try { return await reader.read(); }
        catch (e) {
          if (settled) return { done: true, value: undefined };
          if (waitPhase === "PRE_HEADER") throw guardError(e?.message || "upstream connection failed", "PRE_HEADER", 502, e);
          throw e;
        } finally { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
      };
      try {
        while (!settled) {
          const next = await readNext();
          if (settled) return;
          if (next.done) {
            if (pending.length) enqueueOut(pending);
            settled = true;
            clearTimers();
            ctrl.close();
            return;
          }
          if (phase === "PRE_HEADER" && next.value?.byteLength) { phase = "STREAMING_THINKING"; armThink(); }
          if (next.value?.byteLength) pushBytes(next.value);
        }
      } catch (e) {
        if (!settled) fail(e?.phase ? e : guardError(e?.message || String(e), phase === "PRE_HEADER" ? "PRE_HEADER" : phase, phase === "PRE_HEADER" ? 502 : 504, e));
      } finally { clearTimers(); }
    },
    cancel() { stop(); },
  });
  return { stream, controller };
}
