import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import GeminiWebShellPlugin, { GeminiWebShellPlugin as named } from "../index.mjs";
const KEY = "gwshell-test-key-9f3a";
const BASE = "http://127.0.0.1:18083/v1";
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "mgplug-"));
  const opts = { backendDataDir: dir, runtimeDir: join(dir, "rt"), manageBackend: false };
  writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18083 }));
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ apiKey: KEY }));
  return Promise.resolve(run(opts)).finally(() => rmSync(dir, { recursive: true, force: true }));
}
const plug = (opts, deps, bag = false) => GeminiWebShellPlugin(null, bag ? { ...opts, __deps: deps } : opts, bag ? undefined : deps);
test("registers provider and loader fetch", () => fixture(async (opts) => {
  assert.equal(named, GeminiWebShellPlugin);
  const plugin = await plug(opts);
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(cfg.provider["gemini-web"].api, BASE);
  assert.equal(cfg.provider["gemini-web"].npm, "@ai-sdk/openai-compatible");
  const loaded = await plugin.auth.loader(async () => ({}));
  assert.equal(loaded.apiKey, KEY);
  assert.equal(loaded.baseURL, BASE);
  assert.equal(typeof loaded.fetch, "function");
  assert.equal(plugin.auth.provider, "gemini-web");
  assert.equal(plugin.provider.id, "gemini-web");
}));
test("models unreachable triggers one ensure and retries", () => fixture(async (opts) => {
  let ensures = 0;
  let calls = 0;
  const deps = {
    ensureBackendFn: async () => { ensures += 1; },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return new Response(JSON.stringify({ data: [{ id: "gemini-4-neon" }] }), { status: 200 });
    },
  };
  const plugin = await plug({ ...opts, manageBackend: true }, deps);
  const warmed = ensures;
  const models = await plugin.provider.models({}, { auth: { apiKey: KEY } });
  assert.equal(ensures - warmed, 1);
  assert.ok(ensures >= 1);
  assert.equal(calls, 2);
  assert.equal(models["gemini-4-neon"].id, "gemini-4-neon");
  assert.equal(models["gemini-4-neon"].name, "gemini-4-neon");
  assert.equal(models["gemini-4-neon"].api.npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(models["gemini-4-neon"].capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false });
}));
test("models are keyed by real id, not array index", () => fixture(async (opts) => {
  const deps = {
    fetchImpl: async () => new Response(JSON.stringify({ data: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", description: "fast" },
      { id: "gemini-4-hydrogen", object: "model" },
      { id: "gemini-4-carbon", description: "paid only, must be filtered" },
      { id: "" },
      { id: "gemini-4-neon" },
    ] }), { status: 200 }),
  };
  const plugin = await plug(opts, deps);
  const models = await plugin.provider.models({}, { auth: { apiKey: KEY } });
  assert.deepEqual(Object.keys(models), ["gemini-4-neon", "gemini-4-hydrogen"]);
  assert.equal(models["gemini-4-neon"].name, "Gemini 4 Neon");
  assert.equal(models["gemini-4-neon"].description, "fast");
  assert.equal(models["gemini-4-hydrogen"].name, "gemini-4-hydrogen");
  assert.equal(models["gemini-4-hydrogen"].capabilities.reasoning, false);
  assert.equal(models["gemini-4-carbon"], undefined, "non-allowlisted model must be filtered out");
  assert.equal(Object.values(models).every((m) => m.id && m.api && m.limit && m.capabilities && m.modalities), true);
}));

test("usage prefers live quota and falls back on reader failure", () => fixture(async (opts) => {
  const live = [{ name: "5h", used: 37, resetsAt: "2099-01-01T00:00:00.000Z" }];
  // quotaReader provided -> used first, usageReader must not be called
  let fallbackCalls = 0;
  const ok = await plug(opts, {
    quotaReader: async () => live,
    usageReader: async () => { fallbackCalls += 1; return [{ name: "old", used: 9, resetsAt: "2099-01-01T00:00:00.000Z" }]; },
  });
  const card = await ok.auth.usage(async () => ({ key: KEY, metadata: { email: "a@b.c" } }));
  assert.deepEqual(card.windows, live);
  assert.equal(fallbackCalls, 0);
  assert.equal(card.user, "a@b.c");
  // quotaReader throws -> fall back to usageReader
  const bad = await plug(opts, {
    quotaReader: async () => { throw new Error("quota down"); },
    usageReader: async () => [{ name: "old", used: 9, resetsAt: "2099-01-01T00:00:00.000Z" }],
  });
  const card2 = await bad.auth.usage(async () => ({}));
  assert.deepEqual(card2.windows, [{ name: "old", used: 9, resetsAt: "2099-01-01T00:00:00.000Z" }]);
  // quotaReader empty -> fall back too
  const empty = await plug(opts, {
    quotaReader: async () => [],
    usageReader: async () => [{ name: "old", used: 9, resetsAt: "2099-01-01T00:00:00.000Z" }],
  });
  const card3 = await empty.auth.usage(async () => ({}));
  assert.deepEqual(card3.windows, [{ name: "old", used: 9, resetsAt: "2099-01-01T00:00:00.000Z" }]);
}));

test("usage windows never echo the api key", () => fixture(async (opts) => {
  const resetsAt = "2026-06-01T00:00:00.000Z";
  const plugin = await plug(opts, { usageReader: async () => [{ name: "5 hours", used: 40, resetsAt }] });
  const card = await plugin.auth.usage(async () => ({ key: KEY, metadata: { email: "a@b.c" } }));
  assert.deepEqual(card, { windows: [{ name: "5 hours", used: 40, resetsAt }], signIn: "kept", user: "a@b.c" });
  assert.equal(JSON.stringify(card).includes(KEY), false);
  const bad = await plug(opts, { usageReader: async () => { throw new Error(`blocked ${KEY}`); } });
  const errCard = await bad.auth.usage(async () => ({ apiKey: KEY }));
  assert.deepEqual(errCard.windows, []);
  assert.equal(JSON.stringify(errCard).includes(KEY), false);
}));
test("illegal option throws and warmup failure stays non-blocking", () => fixture(async (opts) => {
  await assert.rejects(() => GeminiWebShellPlugin(null, { ...opts, thinkingTimeoutMs: 4999 }), /thinkingTimeoutMs/);
  const logs = [];
  const prev = console.error;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  try {
    let hit = 0;
    const plugin = await plug({ ...opts, manageBackend: true }, { ensureBackendFn: async () => { hit += 1; throw new Error(`warm ${KEY}`); } }, true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(hit, 1);
    assert.equal(typeof plugin.auth.usage, "function");
    assert.equal(logs.join("\n").includes(KEY), false);
  } finally { console.error = prev; }
}));
test("no spawn without deps or when manageBackend is false", () => fixture(async (opts) => {
  let spawns = 0;
  const spawnFn = () => { spawns += 1; throw new Error("spawn"); };
  await plug(opts, { spawnFn, probeFn: async () => false, isAliveFn: async () => false });
  await plug({ ...opts, manageBackend: false });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(spawns, 0);
  await assert.rejects(() => plug({ ...opts, backendDataDir: join(opts.backendDataDir, "missing") }), (err) => {
    assert.equal(String(err).includes(KEY), false);
    assert.match(err.message, /config\.json|cannot read/);
    return true;
  });
}));
test("config.json port 18084 is the provider and authorize baseURL", () => fixture(async (opts) => {
  writeFileSync(join(opts.backendDataDir, "config.json"), JSON.stringify({ host: "127.0.0.1", port: 18084 }));
  const plugin = await plug(opts);
  const cfg = {};
  await plugin.config(cfg);
  const want = "http://127.0.0.1:18084/v1";
  assert.equal(cfg.provider["gemini-web"].api, want);
  assert.equal((await plugin.auth.methods[0].authorize()).metadata.baseURL, want);
  const explicit = await plug({ ...opts, baseURL: "http://127.0.0.1:19000/v1" });
  const cfg2 = {};
  await explicit.config(cfg2);
  assert.equal(cfg2.provider["gemini-web"].api, "http://127.0.0.1:19000/v1");
  assert.equal((await explicit.auth.methods[0].authorize()).metadata.baseURL, "http://127.0.0.1:19000/v1");
}));
test("getAuth throw is redacted and does not reject", () => fixture(async (opts) => {
  const plugin = await plug(opts);
  const card = await plugin.auth.usage(async () => { throw new Error(`auth ${KEY}`); });
  assert.deepEqual(card.windows, []);
  assert.equal(card.signIn, "kept");
  assert.equal(JSON.stringify(card).includes(KEY), false);
}));
test("ensure reject still retries models once and redacts", () => fixture(async (opts) => {
  let calls = 0;
  const plugin = await plug({ ...opts, manageBackend: true }, {
    ensureBackendFn: async () => { throw new Error(`kick ${KEY}`); },
    fetchImpl: async () => { calls += 1; throw Object.assign(new Error(`down ${KEY}`), { code: "ECONNREFUSED" }); },
  });
  await assert.rejects(() => plugin.provider.models({}, { auth: { apiKey: KEY } }), (err) => {
    assert.equal(`${err?.message ?? ""} ${err}`.includes(KEY), false);
    return true;
  });
  assert.equal(calls, 2);
}));

test("usage appends local-IP slot windows via slotReader", () => fixture(async (opts) => {
  const slot = { name: "\u672c\u673a IP \u69fd RPH", used: 5, aside: true, display: "4/80" };
  const live = [{ name: "5h", used: 37, resetsAt: "2099-01-01T00:00:00.000Z" }];
  const plugin = await plug(opts, {
    quotaReader: async () => live,
    slotReader: async () => [slot],
  });
  const card = await plugin.auth.usage(async () => ({ key: KEY }));
  assert.deepEqual(card.windows, [...live, slot]);
  assert.equal(card.windows[1].aside, true);
  assert.equal(JSON.stringify(card).includes(KEY), false);
  // slotReader failure is non-fatal: quota windows still returned
  const bad = await plug(opts, {
    quotaReader: async () => live,
    slotReader: async () => { throw new Error("slot down"); },
  });
  const card2 = await bad.auth.usage(async () => ({}));
  assert.deepEqual(card2.windows, live);
}));
