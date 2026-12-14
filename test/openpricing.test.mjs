import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildOpenCalls, priceOpenCalls, pickOpenFee, quoteOpenFee, FEE_SOURCE } from "../open-pricing.mjs";

const ADDR = "5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s";
const ESCROW = 500000000000000000n;

// Fake api: records the arguments each computeChannel call is built with. Each tx carries a marker the fake queryInfo maps to a fee.
function fakeApi({ missing = [], throwCreate = false } = {}) {
  const seen = {};
  const mk = (name) => (...args) => { seen[name] = args; return { name, toU8a: () => Uint8Array.from([name.length]) }; };
  const cc = {};
  for (const n of ["openChannelWithProfiledOffer", "openChannelWithOffer", "forceOpen"]) if (!missing.includes(n)) cc[n] = mk(n);
  return { seen, api: { tx: { computeChannel: cc }, createType: (t) => { if (throwCreate) throw new Error("unknown type " + t); return { __type: t }; } } };
}
function fakeChain(feeByName, { failName = null } = {}) {
  const log = { signed: 0, queried: [] };
  const at = {
    registry: { createType: () => ({}), signedExtensions: [] },
    tx: (u8) => ({ signFake: () => ({ toU8a: () => u8 }) }),
    call: { transactionPaymentApi: { queryInfo: async (enc) => {
      const name = ENC.get(enc[0]);
      log.queried.push(name);
      if (name === failName) throw new Error("queryInfo failed for " + name);
      return { partialFee: { toString: () => String(feeByName[name]) } };
    } } },
  };
  return { at, log };
}
const ENC = new Map([["openChannelWithProfiledOffer".length, "profiled"], ["openChannelWithOffer".length, "plain"], ["forceOpen".length, "placeholder"]]);
const common = { address: ADDR, head: "0xhead", header: { number: 7 }, nonce: 1 };

test("buildOpenCalls uses the SDK argument order for the profiled and plain offer opens", () => {
  const { api, seen } = fakeApi();
  const { calls, errors } = buildOpenCalls(api, { address: ADDR, escrow: ESCROW, maxDurationBlocks: 200n });
  assert.deepEqual(Object.keys(calls).sort(), ["placeholder", "plain", "profiled"]); assert.deepEqual(errors, {});
  const p = seen.openChannelWithProfiledOffer; assert.equal(p.length, 9, "offer, minerSig, root, policy, agentKey, escrow, agentSig, class, feeProfile");
  assert.equal(p[0].__type, "PalletComputeChannelStandingOffer"); assert.equal(p[1].length, 64); assert.equal(p[2].length, 32); assert.equal(p[3].length, 32); assert.equal(p[4].length, 32);
  assert.equal(p[5], ESCROW); assert.equal(p[6].length, 64); assert.equal(p[7].__type, "PalletComputeChannelSettlementClass"); assert.equal(p[8], 0);
  const q = seen.openChannelWithOffer; assert.equal(q.length, 8); assert.equal(q[5], ESCROW); assert.equal(q[6].length, 64);
  const f = seen.forceOpen; assert.equal(f.length, 9); assert.equal(f[0], ADDR); assert.equal(f[7], ESCROW); assert.equal(f[6].max_duration, 200n);
});
test("buildOpenCalls records why a real call could not be built and keeps the placeholder", () => {
  const { api } = fakeApi({ throwCreate: true });
  const { calls, errors } = buildOpenCalls(api, { address: ADDR, escrow: ESCROW, maxDurationBlocks: 200n });
  assert.deepEqual(Object.keys(calls), ["placeholder"]); assert.match(errors.profiled, /unknown type/); assert.match(errors.plain, /unknown type/);
});
test("buildOpenCalls tolerates a runtime without the offer opens", () => {
  const { api } = fakeApi({ missing: ["openChannelWithProfiledOffer", "openChannelWithOffer"] });
  const { calls, errors } = buildOpenCalls(api, { address: ADDR, escrow: ESCROW, maxDurationBlocks: 200n });
  assert.deepEqual(Object.keys(calls), ["placeholder"]); assert.ok(errors.profiled && errors.plain);
});

test("pickOpenFee takes the max of the real open calls and reports profiled", () => {
  const r = pickOpenFee({ profiled: 537100n, plain: 530000n, placeholder: 391300n });
  assert.equal(r.fee, 537100n); assert.equal(r.feeSource, "profiled"); assert.deepEqual(r.priced, ["profiled", "plain"]);
  assert.equal(pickOpenFee({ profiled: 500n, plain: 600n, placeholder: 1n }).fee, 600n);
});
test("pickOpenFee ignores a bigger placeholder when a real call priced", () => {
  const r = pickOpenFee({ profiled: 100n, placeholder: 9999n }); assert.equal(r.fee, 100n); assert.equal(r.feeSource, FEE_SOURCE.PROFILED);
});
test("pickOpenFee reports offer when only the plain open priced", () => {
  const r = pickOpenFee({ plain: 70n, placeholder: 50n }); assert.equal(r.fee, 70n); assert.equal(r.feeSource, "offer");
});
test("pickOpenFee falls back to the placeholder and says so", () => {
  const r = pickOpenFee({ placeholder: 391300n }); assert.equal(r.fee, 391300n); assert.equal(r.feeSource, "placeholder-fallback");
});
test("pickOpenFee never returns a zero or missing fee", () => {
  assert.throws(() => pickOpenFee({}), /no open call could be priced/);
  assert.throws(() => pickOpenFee({ profiled: 0n, plain: 0n, placeholder: 0n }), /no open call could be priced/);
  assert.equal(pickOpenFee({ profiled: 0n, plain: 40n, placeholder: 9n }).fee, 40n);
});

test("priceOpenCalls fake-signs and queries each call; a failing call is recorded, not fatal", async () => {
  const { api } = fakeApi(); const { calls } = buildOpenCalls(api, { address: ADDR, escrow: ESCROW, maxDurationBlocks: 200n });
  const { at, log } = fakeChain({ profiled: 537100n, plain: 530000n, placeholder: 391300n }, { failName: "plain" });
  const r = await priceOpenCalls({ api: { genesisHash: "0xg", runtimeVersion: {} }, at, ...common, calls });
  assert.deepEqual(r.fees, { profiled: 537100n, placeholder: 391300n }); assert.match(r.errors.plain, /queryInfo failed/); assert.equal(log.queried.length, 3);
});
test("quoteOpenFee: profiled quote beats the placeholder by the real-call premium", async () => {
  const { api } = fakeApi(); const { at } = fakeChain({ profiled: 537100000000000000n, plain: 530000000000000000n, placeholder: 391300000000000000n });
  const q = await quoteOpenFee({ api: Object.assign(api, { genesisHash: "0xg", runtimeVersion: {} }), at, ...common, escrow: ESCROW, maxDurationBlocks: 200n });
  assert.equal(q.feeSource, "profiled"); assert.equal(q.fee, 537100000000000000n); assert.equal(q.placeholderFee, 391300000000000000n);
  assert.ok(q.fee > q.placeholderFee * 13n / 10n, "real call is more than 30% above the placeholder");
  assert.deepEqual(q.problems, {});
});
test("quoteOpenFee falls back to the placeholder when the real calls cannot be built, and names the reason", async () => {
  const { api } = fakeApi({ throwCreate: true }); const { at } = fakeChain({ placeholder: 391300000000000000n });
  const q = await quoteOpenFee({ api: Object.assign(api, { genesisHash: "0xg", runtimeVersion: {} }), at, ...common, escrow: ESCROW, maxDurationBlocks: 200n });
  assert.equal(q.feeSource, "placeholder-fallback"); assert.equal(q.fee, 391300000000000000n); assert.match(q.problems.profiled, /unknown type/);
});
test("quoteOpenFee throws (fail closed) when nothing can be priced", async () => {
  const { api } = fakeApi({ missing: ["openChannelWithProfiledOffer", "openChannelWithOffer", "forceOpen"] }); const { at } = fakeChain({});
  await assert.rejects(quoteOpenFee({ api: Object.assign(api, { genesisHash: "0xg", runtimeVersion: {} }), at, ...common, escrow: ESCROW, maxDurationBlocks: 200n }), /no open call could be priced/);
});

test("preflight and open-pricing stay read-only: no signer, keystore or submit calls", () => {
  for (const f of ["../preflight.mjs", "../open-pricing.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    for (const bad of [/signAndSend/, /\.signAsync\(/, /\.send\(/, /Keyring/, /keystore/i, /author_submit/]) assert.doesNotMatch(src, bad, f + " " + bad);
  }
});
test("preflight reports fee_source and per-call fees", () => {
  const src = readFileSync(new URL("../preflight.mjs", import.meta.url), "utf8");
  for (const k of ["fee_source", "fee_by_call_flop", "placeholder_fee_flop", "quoteOpenFee"]) assert.match(src, new RegExp(k));
});
