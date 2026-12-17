import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { guardStream } from "../lib/sse-guard.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const fixtures = JSON.parse(readFileSync(new URL("../tests/fixtures/real/sse-fault-streams.json", import.meta.url), "utf8"));
const fx = (id) => fixtures.find((row) => row.id === id || row.kind === id);
const frame = (chunk) => enc.encode(chunk.startsWith(":") ? `${chunk}\n\n` : `data: ${chunk}\n\n`);
const framesOf = (chunks) => chunks.map(frame);
const textOf = (parts) => parts.map((b) => dec.decode(b)).join("");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function sseRecords(out) {
  return out.split(/\n\n/).filter((part) => part.replace(/\r?\n/g, "").trim() !== "");
}
function assertStopFrame(out, token) {
  const records = sseRecords(out);
  const parsed = [];
  for (const record of records) {
    const dataLines = record.split(/\r?\n/).filter((line) => line.startsWith("data:"));
    assert.ok(dataLines.length <= 1, `SSE record must stay one event:\n${record}`);
    if (dataLines.length !== 1) continue;
    const raw = dataLines[0].slice(5).replace(/^ /, "");
    if (raw === "[DONE]") {
      assert.equal(record.split(/\r?\n/).filter((line) => line.trim() !== "").join("\n"), "data: [DONE]");
      parsed.push(raw);
      continue;
    }
    parsed.push(JSON.parse(raw));
  }
  const err = parsed.find((row) => row !== "[DONE]" && String(row.choices?.[0]?.delta?.content || "").includes(token));
  assert.ok(err);
  assert.equal(err.choices[0].finish_reason, "stop");
  assert.ok(parsed.includes("[DONE]"));
  return err;
}

function source(frames, { gapMs = 0, hold = false, after = null } = {}) {
  return new ReadableStream({
    async start(ctrl) {
      try {
        for (const part of frames) { ctrl.enqueue(part); if (gapMs) await delay(gapMs); }
        if (after) await after(ctrl);
        if (!hold) ctrl.close();
      } catch { /* consumer cancelled */ }
    },
  });
}

async function readAll(stream) {
  const reader = stream.getReader();
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out += dec.decode(value, { stream: true });
    }
    return out + dec.decode();
  } finally { reader.releaseLock(); }
}

async function run(body, opts, fn) {
  const ac = opts.controller ?? new AbortController();
  try { await fn(guardStream(body, { ...opts, controller: ac }), ac); }
  finally { ac.abort(); }
}

test("passthrough after thinking, long content is not cut", { timeout: 2000 }, async () => {
  const base = fx("normal-thinking-then-content");
  const extra = "{\"id\":\"chatcmpl-normal\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\" tail\"},\"finish_reason\":null}]}";
  const head = framesOf(base.chunks.slice(0, 2));
  const tail = framesOf([extra, ...base.chunks.slice(2)]);
  const body = source(head, { after: async (ctrl) => { await delay(160); for (const part of tail) ctrl.enqueue(part); } });
  await run(body, { thinkingTimeoutMs: 80, requestTimeoutMs: 2000 }, async ({ stream, controller }) => {
    const out = await readAll(stream);
    assert.equal(out, textOf([...head, ...tail]));
    assert.equal(controller.signal.aborted, false);
    assert.equal(out.includes("[thinking_timeout]") || out.includes("[thinking_loop_detected]"), false);
    assert.ok(out.includes("data: [DONE]\n\n") && out.includes("Hello from the fixture.") && out.includes(" tail"));
  });
});

test("reasoning loop aborts upstream at the repeat threshold", { timeout: 2000 }, async () => {
  const row = fx("reasoning-loop-repeat");
  await run(source(framesOf(row.chunks)), { thinkingTimeoutMs: 2000, requestTimeoutMs: 2000 }, async ({ stream, controller }) => {
    const out = await readAll(stream);
    assert.equal(controller.signal.aborted, true);
    assertStopFrame(out, "[thinking_loop_detected]");
    assert.equal(out.split("[thinking_loop_detected]")[0].split("rechecking the same step").length - 1, 4);
  });
});

test("heartbeat without content trips the thinking watchdog", { timeout: 2000 }, async () => {
  const row = fx("heartbeat_timeout");
  const t0 = Date.now();
  await run(source(framesOf(row.chunks), { gapMs: 40, hold: true }), { thinkingTimeoutMs: 80, requestTimeoutMs: 2000 }, async ({ stream, controller }) => {
    const out = await readAll(stream);
    assert.ok(Date.now() - t0 < 500);
    assert.equal(controller.signal.aborted, true);
    assertStopFrame(out, "[thinking_timeout]");
    assert.ok(out.includes(": ping") && out.includes("思考时长已超过上限"));
    assert.ok((out.match(/: ping/g) || []).length < row.chunks.filter((c) => c.startsWith(":")).length);
  });
});

test("PRE_HEADER timeout surfaces phase before any byte", { timeout: 2000 }, async () => {
  const t0 = Date.now();
  await run(new ReadableStream({ start() {} }), { requestTimeoutMs: 50, thinkingTimeoutMs: 2000 }, async ({ stream }) => {
    await assert.rejects(readAll(stream), (err) => err.phase === "PRE_HEADER" && err.status === 504);
    assert.ok(Date.now() - t0 < 1000);
  });
});

test("loopDetect false forwards repeated reasoning", { timeout: 2000 }, async () => {
  const parts = framesOf(fx("reasoning-loop-repeat").chunks);
  await run(source(parts), { loopDetect: false, thinkingTimeoutMs: 50, requestTimeoutMs: 2000 }, async ({ stream, controller }) => {
    const out = await readAll(stream);
    await delay(80);
    assert.equal(controller.signal.aborted, false);
    assert.equal(out, textOf(parts));
    assert.equal(out.includes("[thinking_loop_detected]") || out.includes("[thinking_timeout]"), false);
    assert.equal(out.split("rechecking the same step").length - 1, 6);
  });
});
