import assert from "node:assert/strict";
import test from "node:test";
import { normalizeModelId, isModelChanged, fetchUpstreamModel, modelChangedNotice } from "../lib/upstream-model.mjs";

test("normalizeModelId folds request and upstream spellings together", () => {
  assert.equal(normalizeModelId("gemini-4-neon"), normalizeModelId("4 Neon"));
  assert.equal(normalizeModelId("gemini-4-hydrogen"), normalizeModelId("4 Hydrogen"));
  assert.equal(normalizeModelId("gemini-4-neon-high"), normalizeModelId("4 Neon High"));
  assert.notEqual(normalizeModelId("gemini-4-neon"), normalizeModelId("4 Hydrogen"));
});

test("isModelChanged ignores spelling/effort but flags real downgrades", () => {
  assert.equal(isModelChanged("gemini-4-neon", "4 Neon"), false);
  assert.equal(isModelChanged("gemini-4-neon", "4 Neon High"), false);
  assert.equal(isModelChanged("gemini-4-neon", "4 Neon Thinking"), false);
  assert.equal(isModelChanged("gemini-4-neon", "4 Hydrogen"), true);
  assert.equal(isModelChanged("gemini-4-neon", ""), false);
  assert.equal(modelChangedNotice("gemini-4-neon", "4 Neon High"), null);
  assert.match(modelChangedNotice("gemini-4-neon", "4 Hydrogen"), /实际模型：4 Hydrogen/);
});

test("fetchUpstreamModel picks newest matching request and fails open", async () => {
  const now = Date.now();
  const okBody = {
    items: [
      { model: "gemini-4-neon", upstream_model: "4 Neon", created_at: Math.floor((now - 8000) / 1000) },
      { model: "gemini-4-neon", upstream_model: "4 Hydrogen", created_at: Math.floor((now - 1000) / 1000) },
      { model: "gemini-4-hydrogen", upstream_model: "4 Hydrogen", created_at: Math.floor(now / 1000) },
    ],
  };
  let authHeader;
  const fetchFn = async (url, init) => {
    authHeader = new Headers(init.headers).get("authorization");
    return new Response(JSON.stringify(okBody), { status: 200, headers: { "content-type": "application/json" } });
  };
  const args = { origin: "http://127.0.0.1:18083", adminToken: "adm-token", fetchFn, requestedModel: "gemini-4-neon", startedAt: now };
  assert.equal(await fetchUpstreamModel(args), "4 Hydrogen");
  assert.equal(authHeader, "Bearer adm-token");
  // non-200 / throw / missing token all fail open
  assert.equal(await fetchUpstreamModel({ ...args, fetchFn: async () => new Response("{}", { status: 500 }) }), null);
  assert.equal(await fetchUpstreamModel({ ...args, fetchFn: async () => { throw new Error("boom"); } }), null);
  assert.equal(await fetchUpstreamModel({ ...args, adminToken: "" }), null);
});
