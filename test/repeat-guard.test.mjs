import assert from "node:assert/strict";
import test from "node:test";
import { applyRepeatGuard, canonicalJson, scanRepeats, toolCallSignature, validateCapabilities } from "../lib/repeat-guard.mjs";

function call(name, args, id = name) {
  return { id, type: "function", function: { name, arguments: args } };
}
function round(calls) {
  return [
    { role: "assistant", content: null, tool_calls: calls },
    ...calls.map((item) => ({ role: "tool", tool_call_id: item.id, content: "ok" })),
  ];
}

test("key order and parallel order share one signature", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 0 }] } }), '{"a":{"c":[3,{"x":0,"y":1}],"d":2},"b":1}');
  const first = round([call("lookup", JSON.stringify({ a: 1, b: 2 })), call("search", JSON.stringify({ q: "x" }), "s")]);
  const second = round([call("search", '{"q":"x"}', "s2"), call("lookup", '{ "b" : 2, "a" : 1 }', "l2")]);
  const third = round([call("lookup", JSON.stringify({ b: 2, a: 1 }), "l3"), call("search", JSON.stringify({ q: "x" }), "s3")]);
  assert.equal(toolCallSignature(first[0].tool_calls), toolCallSignature(third[0].tool_calls));
  const body = { model: "g", messages: [...first, ...second, ...third] };
  const before = structuredClone(body);
  Object.freeze(body.messages);
  const applied = applyRepeatGuard(body, { maxRepeatToolCalls: 3 });
  assert.equal(applied.outcome.triggered, true);
  assert.equal(applied.outcome.repeatCount, 3);
  assert.equal(applied.outcome.action, "inject_stop_hint");
  assert.equal(applied.outcome.signature, toolCallSignature(first[0].tool_calls));
  assert.equal(applied.body.messages.at(-1).role, "system");
  assert.match(applied.body.messages.at(-1).content, /停止重复/);
  assert.match(applied.body.messages.at(-1).content, /汇总已有结果/);
  assert.notEqual(applied.body.messages, body.messages);
  assert.deepEqual(body, before);
});

test("different tool or arguments reset the streak; invalid JSON does not throw", () => {
  const messy = "{not json";
  const spaced = "{ not   json";
  assert.doesNotThrow(() => toolCallSignature([call("t", messy)]));
  assert.equal(toolCallSignature([call("t", messy)]), toolCallSignature([call("t", spaced)]));
  assert.equal(canonicalJson("  not json "), "notjson");
  assert.notEqual(toolCallSignature([call("t", messy)]), toolCallSignature([call("t", "{other")]));
  const reset = scanRepeats([...round([call("t", messy)]), ...round([call("t", spaced)]), ...round([call("other", "{}")]), ...round([call("t", JSON.stringify({ b: 1, a: 2 }))])], 3);
  assert.equal(reset.repeatCount, 1);
  assert.equal(reset.triggered, false);
  assert.equal(reset.action, "pass");
  const sameBad = scanRepeats([...round([call("t", messy)]), ...round([call("t", spaced)]), ...round([call("t", "{notjson")])], 3);
  assert.equal(sameBad.repeatCount, 3);
  assert.equal(sameBad.action, "inject_stop_hint");
  const argReset = scanRepeats([...round([call("t", '{"a":1}')]), ...round([call("t", '{"a":1}')]), ...round([call("t", '{"a":2}')])], 3);
  assert.equal(argReset.repeatCount, 1);
});

test("capability switches", () => {
  const toolsBody = { tools: [{ type: "function", function: { name: "a" } }], messages: [{ role: "user", content: "hi" }] };
  const deniedTools = validateCapabilities(toolsBody, { allowTools: false, allowImages: true });
  assert.equal(deniedTools.ok, false);
  assert.equal(deniedTools.status, 400);
  assert.match(deniedTools.message, /tools 被关闭/);
  assert.match(deniedTools.error.error.message, /tools 被关闭/);
  const imageBody = { messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "http://img" } }] }] };
  const deniedImage = validateCapabilities(imageBody, { allowTools: true, allowImages: false });
  assert.equal(deniedImage.ok, false);
  assert.equal(deniedImage.status, 400);
  assert.match(deniedImage.message, /image/);
  assert.equal(validateCapabilities({ messages: [{ role: "user", content: [{ type: "image", source: "x" }] }] }, { allowImages: false }).status, 400);
  assert.equal(validateCapabilities(toolsBody, { allowTools: true, allowImages: true }).ok, true);
  assert.equal(validateCapabilities(imageBody, { allowTools: true, allowImages: true }).ok, true);
  assert.equal(validateCapabilities({ tools: [], messages: [{ role: "user", content: "plain" }] }, { allowTools: false, allowImages: false }).ok, true);
});

test("original messages stay unchanged", () => {
  const messages = [...round([call("a", "{\"z\":1,\"y\":2}")]), ...round([call("a", "{\"y\":2,\"z\":1}")])];
  const body = { model: "g", messages };
  const before = structuredClone(body);
  Object.freeze(body);
  Object.freeze(body.messages);
  for (const msg of body.messages) Object.freeze(msg);
  const passed = applyRepeatGuard(body, { maxRepeatToolCalls: 3 });
  assert.equal(passed.outcome.triggered, false);
  assert.deepEqual(body, before);
  passed.body.messages[0].content = "mutated";
  assert.equal(body.messages[0].content, null);
  const loop = { messages: [...messages, ...round([call("a", "{\"z\":1,\"y\":2}")])] };
  const loopBefore = structuredClone(loop);
  Object.freeze(loop.messages);
  const hit = applyRepeatGuard(loop, { maxRepeatToolCalls: 3 });
  assert.equal(hit.outcome.triggered, true);
  assert.equal(hit.body.messages.length, loop.messages.length + 1);
  assert.deepEqual(loop, loopBefore);
});
