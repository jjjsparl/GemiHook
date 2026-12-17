import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { repairJsonText, repairToolCalls, repairCompletion, repairChunk, repairSSEStream } from "../lib/tool-repair.mjs";

const fixtures = JSON.parse(readFileSync(new URL("../tests/fixtures/real/malformed-tool-calls.json", import.meta.url), "utf8"));
const sseChunk = (id, content, finish = null) =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta: content == null ? {} : { content }, finish_reason: finish }] })}\n\n`;

test("repairable arguments survive JSON.parse", () => {
  const rows = fixtures.filter((fx) => fx.repairable && fx.input.tool_calls);
  assert.ok(rows.length >= 4);
  for (const fx of rows) {
    const args = fx.input.tool_calls[0].function.arguments;
    const fixed = repairJsonText(args);
    assert.equal(fixed.ok, true, fx.id);
    JSON.parse(fixed.text);
    assert.equal(fixed.text.includes("[cite:"), false);
    const calls = repairToolCalls(fx.input.tool_calls);
    assert.equal(calls.repaired, true, fx.id);
    assert.equal(calls.source, "tool_calls");
    JSON.parse(calls.toolCalls[0].function.arguments);
    assert.equal(fx.input.tool_calls[0].function.arguments, args);
  }
});

test("content fence becomes tool_calls", () => {
  for (const fx of fixtures.filter((item) => item.kind === "content_tool_call_fence")) {
    const out = repairCompletion({ choices: [{ message: { role: "assistant", content: fx.input.content }, finish_reason: fx.input.finish_reason }] });
    assert.equal(out.repaired, true, fx.id);
    assert.equal(out.source, "content_fence");
    assert.equal(out.value.choices[0].finish_reason, "tool_calls");
    assert.equal(out.value.choices[0].message.content, null);
    assert.equal(out.toolCalls[0].function.name, fx.expectedName);
    assert.match(out.toolCalls[0].id, /^call_\d+$/);
    JSON.parse(out.toolCalls[0].function.arguments);
    const streamed = repairChunk({ choices: [{ index: 0, delta: { content: fx.input.content }, finish_reason: "stop" }] });
    assert.equal(streamed.value.choices[0].finish_reason, "tool_calls");
    assert.equal(streamed.value.choices[0].delta.content, null);
  }
});

test("unrepairable payload passes through", () => {
  const fx = fixtures.find((item) => item.kind === "unrepairable");
  const raw = fx.input.tool_calls[0].function.arguments;
  const text = repairJsonText(raw);
  assert.equal(text.ok, false);
  assert.equal(text.text, raw);
  const out = repairCompletion({ choices: [{ message: { role: "assistant", content: fx.input.content, tool_calls: fx.input.tool_calls }, finish_reason: "stop" }] });
  assert.equal(out.repaired, false);
  assert.equal(out.source, "passthrough");
  assert.equal(out.value.choices[0].message.tool_calls[0].function.arguments, raw);
  assert.equal(out.value.choices[0].message.content, fx.input.content);
  assert.equal(out.value._repair_marker, "repaired:false");
  const sse = repairSSEStream(`${sseChunk("chatcmpl-bad", fx.input.content, "stop")}data: [DONE]\n\n`);
  assert.match(sse, /\[DONE\]/);
  assert.match(sse, /repaired:false/);
});

test("split fence flushes on DONE", () => {
  const body = "```tool_call\n{\"name\":\"get_weather\",\"arguments\":{\"city\":\"shanghai\"}}";
  const cut = body.indexOf("shanghai");
  const out = repairSSEStream(`${sseChunk("chatcmpl-fence", body.slice(0, cut))}${sseChunk("chatcmpl-fence", body.slice(cut))}data: [DONE]\n\n`);
  const events = [...out.matchAll(/^data: (.*)$/gm)].map((m) => m[1]);
  const doneAt = events.indexOf("[DONE]");
  assert.ok(doneAt > 0);
  const parsed = events.slice(0, doneAt).map((line) => JSON.parse(line));
  const call = parsed.flatMap((ev) => ev.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.equal(call.function.name, "get_weather");
  assert.equal(JSON.parse(call.function.arguments).city, "shanghai");
  assert.ok(parsed.some((ev) => ev.choices[0].finish_reason === "tool_calls"));
  assert.equal(out.includes("```tool_call"), false);
});

test("unrepairable fence arguments pass through", () => {
  for (const content of [
    "```tool_call\n{\"name\":\"search_web\",\"arguments\":\"<<<not-json>>>\"}\n```",
    "```tool_call\n{\"name\":\"search_web\",\"arguments\":null}\n```",
  ]) {
    const out = repairCompletion({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
    assert.equal(out.repaired, false);
    assert.equal(out.source, "passthrough");
    assert.equal(out.value.choices[0].finish_reason, "stop");
    assert.equal(out.value.choices[0].message.content, content);
    assert.equal(out.value.choices[0].message.tool_calls, undefined);
    assert.equal(JSON.stringify(out.value).includes('"arguments":"{}"'), false);
  }
});

test("streamed fences use monotonic tool indexes", () => {
  const body = [
    "```tool_call\n{\"name\":\"get_weather\",\"arguments\":{\"city\":\"shanghai\"}}\n```",
    "```tool_call\n{\"name\":\"read_note\",\"arguments\":{\"ref\":\"x\"}}\n```",
  ].join("\n");
  const sse = repairSSEStream(`${sseChunk("chatcmpl-two", body, "stop")}data: [DONE]\n\n`);
  const events = [...sse.matchAll(/^data: (.*)$/gm)].map((m) => m[1]);
  const parsed = events.slice(0, events.indexOf("[DONE]")).map((line) => JSON.parse(line));
  const calls = parsed.flatMap((ev) => ev.choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(calls.map((c) => c.index), [0, 1]);
  assert.deepEqual(calls.map((c) => c.function.name), ["get_weather", "read_note"]);
});
