import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CiteFilter, citeJSON, citeStream, dropLateReasoning, stripCites } from "../lib/cite.mjs";

const samples = JSON.parse(readFileSync(new URL("../tests/fixtures/real/sse-fault-streams.json", import.meta.url), "utf8"));
const frame = (parts) => parts.map((p) => (p.startsWith(":") ? `${p}\n\n` : `data: ${p}\n\n`)).join("");
const chunk = (id, delta, finish = null) => JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] });
function byteStream(text, size) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size)); c.close(); } });
}
async function collect(stream) {
  const r = stream.getReader();
  const dec = new TextDecoder();
  let s = "";
  for (;;) { const { done, value } = await r.read(); if (done) break; s += dec.decode(value, { stream: true }); }
  return s + dec.decode();
}
function joined(sse, field) {
  let s = "";
  for (const ev of sse.split("\n\n")) for (const line of ev.split("\n")) {
    if (!line.startsWith("data:") || line.slice(6).trim() === "[DONE]") continue;
    let obj; try { obj = JSON.parse(line.slice(6)); } catch { continue; }
    for (const ch of obj.choices || []) {
      const d = ch.delta || {};
      if (typeof d[field] === "string") s += d[field];
      for (const tc of d.tool_calls || []) if (field === "arguments") s += tc.function?.arguments || "";
    }
  }
  return s;
}
const done = (sse) => sse.split("\n").some((l) => l.startsWith("data:") && l.slice(6).trim() === "[DONE]");
const stopped = (sse) => sse.split("\n").some((l) => { try { return l.startsWith("data:") && JSON.parse(l.slice(6)).choices[0].finish_reason === "stop"; } catch { return false; } });

test("split cite markers stay out of text and tool arguments", async () => {
  assert.equal(stripCites("hello [cite: 3] world"), "hello  world");
  assert.equal(stripCites("tail [cite: 9"), "tail ");
  const filter = new CiteFilter();
  assert.equal(filter.push("pre [cite:") + filter.push(" 8] post") + filter.flush(), "pre  post");
  const sse = frame([
    chunk("a", { content: "prefix [cite:" }), chunk("a", { content: " 9] suffix" }),
    chunk("a", { tool_calls: [{ index: 0, function: { arguments: '{"ref":"row [cite:' } }] }),
    chunk("a", { tool_calls: [{ index: 0, function: { arguments: ' 2]"}' } }] }), "[DONE]",
  ]);
  const out = await collect(citeStream(byteStream(sse, 5)));
  assert.equal(joined(out, "content"), "prefix  suffix");
  assert.equal(JSON.parse(joined(out, "arguments")).ref, "row ");
  assert.equal(out.includes("[cite:"), false);
  const msg = JSON.parse(citeJSON(JSON.stringify({ choices: [{ message: { content: "hello [cite: 3] world", reasoning: "r [cite: 1]", tool_calls: [{ function: { arguments: '{"q":"z [cite: 4]"}' } }] } }] }))).choices[0].message;
  assert.equal(msg.content, "hello  world");
  assert.equal(msg.reasoning, "r ");
  assert.equal(JSON.parse(msg.tool_calls[0].function.arguments).q, "z ");
});

test("held reasoning tail is released before first content", async () => {
  const out = await collect(citeStream(byteStream(frame([chunk("b", { reasoning_content: "alpha [cit" }), chunk("b", { content: "Beta body" }), "[DONE]"]), 3)));
  assert.equal(joined(out, "reasoning_content"), "alpha [cit");
  assert.equal(joined(out, "content"), "Beta body");
  assert.ok(out.indexOf("alpha ") < out.indexOf("[cit") && out.indexOf("[cit") < out.indexOf("Beta body"));
});

test("late reasoning is dropped without touching finish or DONE", async () => {
  const out = await collect(dropLateReasoning(citeStream(byteStream(frame([
    chunk("c", { content: "Visible answer." }),
    chunk("c", { reasoning_content: "this thought arrived after the answer" }),
    chunk("c", { reasoning: "another late thought" }),
    chunk("c", {}, "stop"), "[DONE]",
  ]), 4))));
  assert.equal(out.includes("this thought arrived after the answer") || out.includes("another late thought"), false);
  assert.equal(joined(out, "content"), "Visible answer.");
  assert.equal(done(out) && stopped(out), true);
});

test("real fault fixtures: normal, late reasoning, cite markers", async () => {
  const picked = samples.filter((s) => ["normal", "late_reasoning", "cite_markers", "heartbeat_timeout"].includes(s.kind));
  assert.ok(picked.length >= 4);
  for (const sample of picked) {
    const out = await collect(dropLateReasoning(citeStream(byteStream(frame(sample.chunks), 7))));
    if (sample.kind === "heartbeat_timeout") assert.equal(out.includes(": ping"), true);
    if (sample.id === "normal-thinking-then-content") {
      assert.ok(out.indexOf("draft a short answer") < out.indexOf("Hello from the fixture."));
      assert.equal(stopped(out), true);
    }
    if (sample.kind === "late_reasoning") {
      assert.equal(out.includes("this thought arrived after the answer") || out.includes("another late thought"), false);
      assert.equal(joined(out, "content"), "Visible answer.");
      assert.equal(done(out), true);
    }
    if (sample.kind === "cite_markers") {
      assert.equal(out.includes("[cite:"), false);
      if (sample.id === "cite-markers-in-content") {
        assert.equal(joined(out, "content"), "See the note  and also .");
        assert.equal(JSON.parse(joined(out, "arguments")).ref, "row ");
      }
      if (sample.id === "cite-split-across-chunks") assert.equal(joined(out, "content"), "prefix  suffix");
    }
  }
});
