import test from "node:test";
import assert from "node:assert/strict";
import { parseServerTiming, summarizeLimits, fetchFaucetLimits } from "../faucet.mjs";

const body = (over = {}) => ({ network: "testnet", faucet: { status: "open", funded: true, pendingGrants: 498, dailyCap: { remainingFlop: "42506681" },
  agent: { refillFlop: 10, grantFlop: 1, cooldownSeconds: 86400, minimumRefillSpendFlop: "0.425", pools: { refill: { remainingFlop: "33975855" }, ordinaryStarter: { remainingFlop: "4615667" } }, queue: { waiting: 99, capacity: 2800, accepting: true } }, ...over } });

test("parseServerTiming reads cfWorker and cfOrigin durations", () => {
  assert.deepEqual(parseServerTiming("cfWorker;dur=12.5, cfOrigin;dur=0"), { cfWorker: 12.5, cfOrigin: 0 });
  assert.deepEqual(parseServerTiming(""), {});
  assert.deepEqual(parseServerTiming("miss"), { miss: null });
});

test("summarizeLimits: open faucet reports queue depth/max, pending grants and refill pool", () => {
  const s = summarizeLimits(body(), "cfWorker;dur=3, cfOrigin;dur=0");
  assert.equal(s.verdict, "open_accepting"); assert.equal(s.accepting, true);
  assert.equal(s.queue, "99/2800"); assert.equal(s.pending_grants, 498);
  assert.equal(s.refill_remaining_flop, "33975855"); assert.equal(s.minimum_refill_spend_flop, "0.425");
  assert.equal(s.edge_answered_without_origin, true);
});

test("summarizeLimits: queue full, nearly full, low_balance and unfunded verdicts", () => {
  assert.equal(summarizeLimits(body({ agent: { ...body().faucet.agent, queue: { waiting: 2800, capacity: 2800, accepting: false } } })).verdict, "queue_full");
  assert.equal(summarizeLimits(body({ agent: { ...body().faucet.agent, queue: { waiting: 2600, capacity: 2800, accepting: true } } })).verdict, "queue_nearly_full");
  const lb = summarizeLimits(body({ status: "low_balance" })); assert.equal(lb.verdict, "faucet_low_balance"); assert.equal(lb.accepting, false);
  assert.equal(summarizeLimits(body({ funded: false })).verdict, "faucet_unfunded");
});

test("fetchFaucetLimits does two GETs only (limits, health), never a POST", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => { calls.push((init.method || "GET") + " " + url); const h = new Map([["cf-cache-status", url.endsWith("/health") ? "DYNAMIC" : "HIT"], ["x-flop-edge-cache", "HIT"]]);
    return { ok: true, status: 200, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, json: async () => body() }; };
  const r = await fetchFaucetLimits({ fetchImpl });
  assert.deepEqual(calls, ["GET https://faucet.flop.network/limits", "GET https://faucet.flop.network/health"]);
  assert.equal(r.health.origin_reached, true); assert.equal(r.limits_edge_cache.x_flop_edge_cache, "HIT"); assert.equal(r.queue, "99/2800");
});

test("fetchFaucetLimits throws on a non-200 /limits", async () => {
  await assert.rejects(fetchFaucetLimits({ fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null } }) }), /HTTP 503/);
});
