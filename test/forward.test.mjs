import assert from "node:assert/strict";
import test from "node:test";
import { forwardManaged, listModels } from "../lib/forward.mjs";

const enc = new TextEncoder();
const URL = "http://127.0.0.1:18083/v1/chat/completions";
const sseOpts = {
  loopDetect: true, thinkingTimeoutMs: 60000, requestTimeoutMs: 120000,
  loopWindowLines: 12, loopRepeatThreshold: 4, stripCitations: true, repairToolJson: true,
};

function refused() {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:18083");
  err.code = "ECONNREFUSED";
  throw err;
}
function ctx({ opts = {}, deps = {}, getAuth } = {}) {
  return { opts, getAuth, auth: { baseURL: "http://127.0.0.1:18083/v1", apiKey: "test-key" }, deps };
}
const jsonRes = (status, body, headers = { "content-type": "application/json" }) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
function sseRes(chunks) {
  return new Response(new ReadableStream({ start(ctrl) {
    for (const chunk of chunks) ctrl.enqueue(enc.encode(chunk.startsWith("data:") || chunk.startsWith(":") ? chunk : `data: ${chunk}\n\n`));
    ctrl.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream" } });
}
const events = (text) => [...text.matchAll(/^data: (.*)$/gm)].map((hit) => hit[1]);

test("connection failure self-heals once", async () => {
  const log = [];
  const fetchImpl = async () => {
    log.push("fetch");
    if (log.filter((item) => item === "fetch").length === 1) refused();
    return jsonRes(200, { id: "ok" });
  };
  const ok = await forwardManaged(URL, { method: "POST", body: JSON.stringify({ messages: [] }) }, ctx({
    opts: { manageBackend: true }, deps: { fetchImpl, ensureBackendFn: async () => { log.push("ensure"); } },
  }));
  assert.equal(ok.status, 200);
  assert.deepEqual(log, ["fetch", "ensure", "fetch"]);
  for (const manageBackend of [false, true]) {
    const res = await forwardManaged(URL, { method: "POST", body: "{}" }, ctx({
      opts: { manageBackend }, deps: { fetchImpl: async () => refused() },
    }));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-gemini-web-backend"), "unreachable");
  }
  await assert.rejects(listModels("http://127.0.0.1:9/v1", "k", { fetchImpl: async () => refused() }), (err) => err.unreachable === true);
});

test("defaultEffort applies only when reasoning_effort is absent", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body), auth: new Headers(init.headers).get("authorization") });
    return jsonRes(200, {});
  };
  const box = ctx({ opts: { defaultEffort: "high", manageBackend: false }, deps: { fetchImpl } });
  const post = (body) => forwardManaged(URL, { method: "POST", body: JSON.stringify(body) }, box);
  await post({ messages: [{ role: "user", content: "hi" }] });
  await post({ messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" });
  assert.equal(seen[0].body.reasoning_effort, "high");
  assert.equal(seen[1].body.reasoning_effort, "low");
  assert.equal(seen.every((row) => row.url === URL && row.auth === "Bearer test-key"), true);
});

test("sse pipeline stops loops, strips cites, repairs fences, and keeps DONE", async () => {
  const loop = JSON.stringify({ id: "chatcmpl-loop", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: "rechecking the same step" }, finish_reason: null }] });
  const fence = "```tool_call\n{\"name\":\"get_weather\",\"arguments\":{\"city\":\"shanghai\",}}\n```";
  const normal = [
    JSON.stringify({ id: "chatcmpl-mix", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "See [cite: 12] note." }, finish_reason: null }] }),
    JSON.stringify({ id: "chatcmpl-mix", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: fence }, finish_reason: "stop" }] }),
    "[DONE]",
  ];
  const scripts = [Array.from({ length: 6 }, () => loop), normal];
  const run = () => forwardManaged(URL, { method: "POST", body: "{\"messages\":[]}" }, ctx({
    opts: sseOpts, deps: { fetchImpl: async () => sseRes(scripts.shift()) },
  }));
  const loopOut = await (await run()).text();
  assert.match(loopOut, /\[thinking_loop_detected\]/);
  assert.match(loopOut, /data: \[DONE\]/);
  const mixed = await (await run()).text();
  const rows = events(mixed).filter((row) => row !== "[DONE]").map((row) => JSON.parse(row));
  const call = rows.flatMap((row) => row.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.equal(mixed.includes("[cite:"), false);
  assert.equal(call.function.name, "get_weather");
  assert.equal(JSON.parse(call.function.arguments).city, "shanghai");
  assert.equal(rows.some((row) => row.choices[0].finish_reason === "tool_calls"), true);
  assert.equal(mixed.includes("```tool_call"), false);
  assert.equal(events(mixed).at(-1), "[DONE]");
});

test("full-window 502 becomes usage_limit_reached 429", async () => {
  const res = await forwardManaged(URL, { method: "POST", body: "{\"messages\":[]}" }, ctx({
    opts: { manageBackend: false, ipSlotFullRetryAfterMs: 900000 },
    getAuth: async () => ({ apiKey: "test-key", metadata: { user: "acct" } }),
    deps: {
      fetchImpl: async () => jsonRes(502, { error: { message: "no content frame" } }),
      usageReader: async () => [{ name: "5 hours", used: 100, resetsAt: "2099-01-01T00:00:00.000Z" }],
    },
  }));
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) >= 60);
  assert.equal((await res.json()).error.code, "usage_limit_reached");
});

test("allowTools false rejects tools before fetch", async () => {
  let calls = 0;
  const res = await forwardManaged(URL, {
    method: "POST", body: JSON.stringify({ messages: [], tools: [{ type: "function", function: { name: "x" } }] }),
  }, ctx({ opts: { allowTools: false, manageBackend: true }, deps: { fetchImpl: async () => { calls += 1; return jsonRes(200, {}); } } }));
  assert.equal(calls, 0);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /tools/);
});

test("first sse chunk resolves the response before delayed DONE", async () => {
  const frame = (content, done) => enc.encode(`data: ${done ? "[DONE]" : JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  const fetchImpl = async () => new Response(new ReadableStream({ async start(ctrl) {
    ctrl.enqueue(frame("hi")); await new Promise((r) => setTimeout(r, 120)); ctrl.enqueue(frame("", true)); ctrl.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const started = Date.now();
  const res = await forwardManaged(URL, { method: "POST", body: "{\"messages\":[]}" }, ctx({
    opts: { requestTimeoutMs: 5000, loopDetect: false, thinkingTimeoutMs: 5000 }, deps: { fetchImpl },
  }));
  assert.ok(Date.now() - started < 90);
  const reader = res.body.getReader(), dec = new TextDecoder();
  const first = dec.decode((await reader.read()).value);
  assert.match(first, /hi/); assert.equal(first.includes("[DONE]"), false);
  assert.match(dec.decode((await reader.read()).value), /\[DONE\]/);
});

test("fetch timeout, non-network, and PRE_HEADER status stay distinct", async () => {
  let ensures = 0, fetches = 0;
  const ensureBackendFn = async () => { ensures += 1; };
  const hung = await forwardManaged(URL, { method: "POST", body: "{}" }, ctx({
    opts: { manageBackend: true, requestTimeoutMs: 30 }, deps: { ensureBackendFn, fetchImpl: () => new Promise(() => {}) },
  }));
  assert.equal(hung.status, 504); assert.equal(ensures, 0);
  const boom = await forwardManaged(URL, { method: "POST", body: "{}" }, ctx({
    opts: { manageBackend: true, requestTimeoutMs: 5000 },
    deps: { ensureBackendFn, fetchImpl: async () => { fetches += 1; throw new Error("boom-not-network"); } },
  }));
  assert.equal(boom.status, 502); assert.equal(fetches, 1); assert.equal(ensures, 0);
  assert.equal(boom.headers.get("x-gemini-web-backend"), null);
  const sse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  const run = (ms, body) => forwardManaged(URL, { method: "POST", body: "{\"messages\":[]}" }, ctx({
    opts: { requestTimeoutMs: ms, thinkingTimeoutMs: 5000, loopDetect: false }, deps: { fetchImpl: async () => sse(body) },
  }));
  assert.equal((await run(40, new ReadableStream({ start() {} }))).status, 504);
  assert.equal((await run(5000, new ReadableStream({ start(c) { c.error(Object.assign(new Error("read failed"), { code: "ECONNRESET" })); } }))).status, 502);
});

test("downgraded model appends a visible notice to SSE before DONE", async () => {
  const frame = (content) => enc.encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  const fetchImpl = async () => new Response(new ReadableStream({ start(ctrl) {
    ctrl.enqueue(frame("pong")); ctrl.enqueue(enc.encode("data: [DONE]\n\n")); ctrl.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const c = ctx({
    opts: { requestTimeoutMs: 5000, thinkingTimeoutMs: 5000, loopDetect: false, repairToolJson: false, stripCitations: false },
    deps: { fetchImpl, upstreamModelReader: async () => "4 Hydrogen" },
  });
  c.auth.origin = "http://127.0.0.1:18083"; c.auth.adminToken = "adm";
  const res = await forwardManaged(URL, { method: "POST", body: JSON.stringify({ model: "gemini-4-neon", messages: [] }) }, c);
  const rows = events(await res.text());
  const contents = rows.filter((r) => r !== "[DONE]").map((r) => JSON.parse(r).choices?.[0]?.delta?.content ?? "").join("");
  assert.match(contents, /\[实际模型：4 Hydrogen\]/);
  assert.equal(rows.at(-1), "[DONE]");
});

test("no notice when upstream model matches; fail-open when reader throws", async () => {
  const frame = (content) => enc.encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  const sseFetch = async () => new Response(new ReadableStream({ start(ctrl) {
    ctrl.enqueue(frame("pong")); ctrl.enqueue(enc.encode("data: [DONE]\n\n")); ctrl.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  for (const reader of [async () => "4 Neon", async () => { throw new Error("boom"); }]) {
    const c = ctx({
      opts: { requestTimeoutMs: 5000, thinkingTimeoutMs: 5000, loopDetect: false, repairToolJson: false, stripCitations: false },
      deps: { fetchImpl: sseFetch, upstreamModelReader: reader },
    });
    c.auth.origin = "http://127.0.0.1:18083"; c.auth.adminToken = "adm";
    const res = await forwardManaged(URL, { method: "POST", body: JSON.stringify({ model: "gemini-4-neon", messages: [] }) }, c);
    const rows = events(await res.text());
    assert.equal(rows.some((r) => r.includes("实际模型")), false);
    assert.equal(rows.at(-1), "[DONE]");
  }
});

test("downgraded model appends notice to non-stream JSON response", async () => {
  const c = ctx({
    opts: {},
    deps: {
      fetchImpl: async () => jsonRes(200, { id: "c", model: "gemini-4-neon", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
      upstreamModelReader: async () => "4 Hydrogen",
    },
  });
  c.auth.origin = "http://127.0.0.1:18083"; c.auth.adminToken = "adm";
  const res = await forwardManaged(URL, { method: "POST", body: JSON.stringify({ model: "gemini-4-neon", messages: [] }) }, c);
  const body = await res.json();
  assert.equal(body.model, "gemini-4-neon");
  assert.match(body.choices[0].message.content, /\[实际模型：4 Hydrogen\]/);
});
