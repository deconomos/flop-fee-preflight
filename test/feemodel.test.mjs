import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { PLACEHOLDER_FEE_MODEL, PROFILED_CALIBRATION, PROFILED_FEE_MODEL, liveModel, modelFromFeeDetails } from "../fee-model.mjs";
import { DEFAULT_FEE_MODEL, estimateOpenFee } from "../fee-windows.mjs";
import { CALIBRATE_USAGE, calibrationReport } from "../calibrate.mjs";
import { quoteOpenFee } from "../open-pricing.mjs";
import { OFFLINE_SOURCE, checkBalance, checkMultiplier, liveOpenFee, makeChainReader, parsePreArmArgs, preArm, requiredFree } from "../pre-arm.mjs";
import { formatFlop, multiplierToNumber, parseFlop } from "../lib.mjs";

const ADDR = "5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s";
const opts = (extra = []) => parsePreArmArgs(["--address", ADDR, ...extra], {});
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, a + " != " + b);
// Live Testnet reading, finalized block 1382831, multiplier 41.817655113431348397x: queryInfo partialFee of each call and its queryFeeDetails split.
const LIVE = { multiplierRaw: 41817655113431348397n, profiledFee: 486162794323985576n, placeholderFee: 354270118249498671n,
  profiled: { baseFee: 522445000000000n, lenFee: 2460000000n, adjustedWeightFee: 0x06bd57528b6ce3a8n },
  placeholder: { baseFee: 522445000000000n, lenFee: 1525000000n, adjustedWeightFee: 0x04e8c3a219429eefn } };

test("PROFILED_CALIBRATION is a consistent live reading: base + len + weight fee is exactly the queried partialFee", () => {
  const c = PROFILED_CALIBRATION;
  assert.equal(c.baseFee + c.lenFee + c.adjustedWeightFee, LIVE.profiledFee);
  assert.equal(c.multiplierRaw, LIVE.multiplierRaw);
  assert.equal(LIVE.placeholder.baseFee + LIVE.placeholder.lenFee + LIVE.placeholder.adjustedWeightFee, LIVE.placeholderFee);
});
test("modelFromFeeDetails: a = base + len, b = weight fee per 1x; reproduces the quoted fee at its own multiplier", () => {
  const m = modelFromFeeDetails({ ...LIVE.profiled, multiplierRaw: LIVE.multiplierRaw });
  close(m.a, 0.00052244746, 1e-12); close(m.b, 0.011613285, 1e-8);
  close(m.a + m.b * multiplierToNumber(LIVE.multiplierRaw), Number(LIVE.profiledFee) / 1e18, 1e-8);
  assert.deepEqual({ a: PROFILED_FEE_MODEL.a, b: PROFILED_FEE_MODEL.b }, m);
  const p = modelFromFeeDetails({ ...LIVE.placeholder, multiplierRaw: LIVE.multiplierRaw });
  close(p.b, PLACEHOLDER_FEE_MODEL.b, 3e-6); close(p.a, PLACEHOLDER_FEE_MODEL.a, 5e-9); // the derivation reproduces the old hand-fitted model
});
test("the profiled slope is the placeholder slope times the weight ratio (refTime 2322657000 / 1691858000), not a hardcoded fudge", () => {
  close(PROFILED_FEE_MODEL.b / PLACEHOLDER_FEE_MODEL.b, 2322657000 / 1691858000, 1e-3);
  close(PROFILED_FEE_MODEL.b / PLACEHOLDER_FEE_MODEL.b, Number(LIVE.profiled.adjustedWeightFee) / Number(LIVE.placeholder.adjustedWeightFee), 1e-3);
  assert.equal(DEFAULT_FEE_MODEL, PROFILED_FEE_MODEL);
});
test("the offline default matches every live profiled quote on record within 3%, and the old model does not", () => {
  const points = [[41.817655, 0.486163], [46.2, 0.5371], [43.98, 0.50]]; // live queryInfo; 43.98x is the 'about 0.50' pre-arm was compared with
  for (const [m, fee] of points) {
    assert.ok(Math.abs(estimateOpenFee(m) / fee - 1) < 0.03, "new model at " + m);
    assert.ok(estimateOpenFee(m, PLACEHOLDER_FEE_MODEL) / fee < 0.8, "old model ran more than 20% low at " + m);
  }
  // per-1x cost from the live measurement (fee / multiplier): 0.011625 for profiled versus about 0.0084 for the placeholder
  close(Number(LIVE.profiledFee) / 1e18 / 41.817655, 0.011625, 1e-6); close(PROFILED_FEE_MODEL.b, 0.011613, 2e-5);
});
test("modelFromFeeDetails rejects readings that cannot give a slope", () => {
  const ok = { ...LIVE.profiled, multiplierRaw: LIVE.multiplierRaw };
  assert.throws(() => modelFromFeeDetails({ ...ok, multiplierRaw: 0n }), /multiplier/);
  assert.throws(() => modelFromFeeDetails({ ...ok, adjustedWeightFee: 0n }), /adjustedWeightFee/);
  assert.throws(() => modelFromFeeDetails({ ...ok, baseFee: "x" }), /baseFee/);
  assert.equal(liveModel(LIVE.profiled, LIVE.multiplierRaw).source, "live");
});

// --- pre-arm live fee ---
const feeDetails = { call: "profiled", ...LIVE.profiled };
const fakeQuote = (over = {}) => async () => ({ fee: LIVE.profiledFee, feeSource: "profiled", feeDetails, byCall: {}, problems: {}, placeholderFee: LIVE.placeholderFee, priced: ["profiled", "plain"], ...over });
const base = { api: {}, at: { consts: { babe: { expectedBlockTime: { toString: () => "6000" } } } }, head: "0xh", header: { number: 7 }, address: ADDR, nonce: 1, escrow: parseFlop("0.5"), raw: LIVE.multiplierRaw, multiplier: multiplierToNumber(LIVE.multiplierRaw) };

test("liveOpenFee: profiled quote gives the live fee, fee_source and a model derived from the same reading", async () => {
  const r = await liveOpenFee({ ...base, quote: fakeQuote() });
  assert.equal(r.openFee, LIVE.profiledFee); assert.equal(r.feeSource, "profiled"); assert.equal(r.feeModel.source, "live");
  close(r.feeModel.a + r.feeModel.b * base.multiplier, Number(LIVE.profiledFee) / 1e18, 1e-8);
});
test("liveOpenFee without a fee split scales the offline slope to the live fee; a placeholder-only or failed quote falls back to the offline model", async () => {
  const s = await liveOpenFee({ ...base, quote: fakeQuote({ feeDetails: null }) });
  assert.equal(s.feeModel.source, "live-scaled"); close(s.feeModel.a + s.feeModel.b * base.multiplier, Number(LIVE.profiledFee) / 1e18, 1e-9);
  const f = await liveOpenFee({ ...base, quote: fakeQuote({ feeSource: "placeholder-fallback", fee: LIVE.placeholderFee, feeDetails: null, problems: { profiled: "x" } }) });
  assert.equal(f.openFee, undefined); assert.equal(f.feeModel, undefined); assert.match(f.feeProblem, /placeholder/);
  const e = await liveOpenFee({ ...base, quote: async () => { throw new Error("no open call could be priced Bearer rcpt_9f8e7d6c5b4a39281706aabbccddeeff"); } });
  assert.equal(e.openFee, undefined); assert.match(e.feeProblem, /no open call/); assert.ok(!e.feeProblem.includes("rcpt_9f8e"));
  assert.equal((await liveOpenFee({ ...base, multiplier: 0, quote: fakeQuote() })).openFee, undefined);
});
test("checkMultiplier labels the live fee with fee_source and shows the offline model beside it, within 3% of each other", async () => {
  const reading = { multiplier: base.multiplier, block: 7, ...(await liveOpenFee({ ...base, quote: fakeQuote() })) };
  const c = checkMultiplier(reading, opts());
  assert.equal(c.fee_source, "profiled"); close(c.est_open_fee_flop, 0.486163, 1e-6);
  assert.ok(Math.abs(c.est_open_fee_model_flop / c.est_open_fee_flop - 1) < 0.03);
  const off = checkMultiplier({ multiplier: 10, block: 1 }, opts());
  assert.equal(off.fee_source, OFFLINE_SOURCE); assert.equal(off.est_open_fee_flop, off.est_open_fee_model_flop); close(off.est_open_fee_flop, estimateOpenFee(10), 1e-6);
  const prob = checkMultiplier({ multiplier: 10, feeProblem: "boom" }, opts()); assert.equal(prob.fee_problem, "boom"); assert.equal(prob.fee_source, OFFLINE_SOURCE);
});
test("checkBalance requirement at the ceiling follows the live model when there is one, and the offline profiled model when there is not", async () => {
  const o = opts(); const live = await liveOpenFee({ ...base, quote: fakeQuote() });
  const a = checkBalance(parseFlop("1.2"), { multiplier: base.multiplier, ...live }, o);
  const b = checkBalance(parseFlop("1.2"), { multiplier: base.multiplier }, o);
  assert.equal(a.fee_source, "profiled"); assert.equal(b.fee_source, OFFLINE_SOURCE);
  close(Number(a.required_at_ceiling_flop), Number(b.required_at_ceiling_flop), 1e-4); // live and offline agree at the same multiplier to well under 0.01%
  close(Number(a.required_at_ceiling_flop), 1.3494, 5e-4);
  const noRead = checkBalance(parseFlop("1.2"), { multiplier: 1, feeModel: { a: 0.01, b: 0.02 }, feeSource: "profiled" }, o);
  close(Number(noRead.required_at_ceiling_flop), 0.5 + 2 * (0.01 + 15 * 0.02) + 0.5, 1e-5);
  assert.equal(requiredFree(o, 15), requiredFree(o, 15, DEFAULT_FEE_MODEL));
});
test("preArm reports fee_source at the top level and in both checks; stranded wallet at 44x is NO-GO on balance and multiplier only", async () => {
  const live = await liveOpenFee({ ...base, multiplier: 43.98, raw: 43980000000000000000n, quote: fakeQuote({ fee: parseFlop("0.5"), feeDetails: { call: "profiled", baseFee: 522445000000000n, lenFee: 2460000000n, adjustedWeightFee: parseFlop("0.5") - 524905000000000n } }) });
  const r = await preArm({ o: opts(), readChain: async () => ({ free: parseFlop("0.391225"), multiplier: 43.98, block: 9, ...live }), readFaucet: async () => null, runSession: async () => null });
  assert.equal(r.fee_source, "profiled"); assert.equal(r.checks.fee_multiplier.fee_source, "profiled"); assert.equal(r.checks.balance.fee_source, "profiled");
  assert.deepEqual(r.reasons, ["balance_below_required", "fee_multiplier_above_max"]); assert.equal(r.submitted, false); assert.equal(r.claim_sent, false);
  close(r.checks.fee_multiplier.est_open_fee_flop, 0.5, 1e-6);
  assert.ok(Math.abs(r.checks.fee_multiplier.est_open_fee_model_flop / 0.5 - 1) < 0.03, "offline model within 3% of the live 0.50 at 43.98x");
  const off = await preArm({ o: opts(), readChain: async () => ({ free: parseFlop("0.391225"), multiplier: 43.98, block: 9 }), readFaucet: async () => null, runSession: async () => null });
  assert.equal(off.fee_source, OFFLINE_SOURCE);
});
test("--no-live-fee is a new optional flag; every older flag and default is unchanged", () => {
  assert.equal(opts().liveFee, true); assert.equal(opts(["--no-live-fee"]).liveFee, false);
  const d = opts(); assert.deepEqual([d.escrow, d.maxMult, d.feeSafety, d.minReserve, d.minFree], ["0.5", 15, 2, "0.5", null]);
});

// --- makeChainReader live path ---
const readerApi = ({ withTx = true, quoteFee = LIVE.profiledFee } = {}) => ({ calls: [], rpc: { chain: { getFinalizedHead: async () => ({ toHex: () => "0xh" }), getHeader: async () => ({ number: { toNumber: () => 101 } }) } },
  at: async () => ({ consts: { babe: { expectedBlockTime: { toString: () => "6000" } } }, query: { system: { account: async () => ({ nonce: 1, data: { free: { toString: () => "391225000000000000" } } }) }, transactionPayment: { nextFeeMultiplier: async () => ({ toString: () => LIVE.multiplierRaw.toString() }) } } }) });
test("makeChainReader prices the open live by default (injected quote), with the same head, and can be switched off", async () => {
  const seen = []; const rpcs = [{ endpoint: "x", call: async (fn) => fn(readerApi()) }, { endpoint: "y", call: async (fn) => fn(readerApi()) }];
  const highest = async () => ({ best: { slot: 0, number: 101 }, numbers: [101] });
  const quote = async (a) => { seen.push(a); return fakeQuote()(); };
  const r = await makeChainReader({ rpcs, highestFinalized: highest, address: ADDR, quote })();
  assert.equal(r.openFee, LIVE.profiledFee); assert.equal(r.feeSource, "profiled"); assert.equal(seen.length, 1); assert.equal(seen[0].head.toHex(), "0xh"); assert.equal(seen[0].nonce, 1);
  assert.equal(seen[0].maxDurationBlocks, 200n);
  const off = await makeChainReader({ rpcs, highestFinalized: highest, address: ADDR, quote, liveFee: false })();
  assert.equal(off.openFee, undefined); assert.equal(seen.length, 1);
  const failing = await makeChainReader({ rpcs, highestFinalized: highest, address: ADDR, quote: async () => { throw new Error("rpc dropped"); } })();
  assert.equal(failing.block, 101); assert.equal(failing.openFee, undefined); assert.match(failing.feeProblem, /rpc dropped/);
});

// --- open-pricing fee split ---
function pricedAt({ details = true, mismatch = false } = {}) {
  const ENC = new Map([[1, "profiled"], [2, "plain"], [3, "placeholder"]]);
  const fee = { profiled: 486162794323985576n, plain: 486162794318985576n, placeholder: 354270118249498671n };
  const split = { profiled: LIVE.profiled, plain: { ...LIVE.profiled, lenFee: 2455000000n }, placeholder: LIVE.placeholder };
  return { registry: { createType: () => ({}), signedExtensions: [] }, tx: (u8) => ({ signFake: () => ({ toU8a: () => u8 }) }),
    call: { transactionPaymentApi: {
      queryInfo: async (enc) => ({ partialFee: { toString: () => String(fee[ENC.get(enc[0])]) } }),
      ...(details ? { queryFeeDetails: async (enc) => { const s = split[ENC.get(enc[0])]; return { inclusionFee: { isSome: true, unwrap: () => ({ baseFee: { toString: () => String(s.baseFee) }, lenFee: { toString: () => String(s.lenFee + (mismatch ? 1n : 0n)) }, adjustedWeightFee: { toString: () => String(s.adjustedWeightFee) } }) } }; } } : {}) } } };
}
const priceApi = () => { const mk = (n) => () => ({ toU8a: () => Uint8Array.from([n]) }); return { genesisHash: "0xg", runtimeVersion: {}, createType: () => ({}), tx: { computeChannel: { openChannelWithProfiledOffer: mk(1), openChannelWithOffer: mk(2), forceOpen: mk(3) } } }; };
const qargs = { address: ADDR, head: "0xh", header: { number: 7 }, nonce: 1, escrow: parseFlop("0.5"), maxDurationBlocks: 200n };
test("quoteOpenFee returns the fee split of the chosen call when it adds up exactly, and the fee itself is unchanged", async () => {
  const q = await quoteOpenFee({ api: priceApi(), at: pricedAt(), ...qargs });
  assert.equal(q.fee, 486162794323985576n); assert.equal(q.feeSource, "profiled"); assert.equal(q.feeDetails.call, "profiled");
  assert.equal(q.feeDetails.baseFee + q.feeDetails.lenFee + q.feeDetails.adjustedWeightFee, q.fee);
  assert.deepEqual(modelFromFeeDetails({ ...q.feeDetails, multiplierRaw: LIVE.multiplierRaw }), { a: PROFILED_FEE_MODEL.a, b: PROFILED_FEE_MODEL.b });
});
test("quoteOpenFee: no queryFeeDetails on the node, or a split that does not add up, gives feeDetails null and never changes the fee", async () => {
  for (const at of [pricedAt({ details: false }), pricedAt({ mismatch: true })]) {
    const q = await quoteOpenFee({ api: priceApi(), at, ...qargs });
    assert.equal(q.feeDetails, null); assert.equal(q.fee, 486162794323985576n); assert.equal(q.feeSource, "profiled");
  }
});

// --- calibrate ---
test("calibrationReport derives the model from a live split and shows the drift of the shipped model", () => {
  const rep = calibrationReport({ block: 1382831, multiplierRaw: LIVE.multiplierRaw, quote: { fee: LIVE.profiledFee, feeSource: "profiled", feeDetails } });
  assert.equal(rep.submitted, false); assert.equal(rep.calibration.adjustedWeightFee, "0x" + PROFILED_CALIBRATION.adjustedWeightFee.toString(16));
  assert.equal(rep.calibration.baseFee, "522445000000000"); close(rep.derived_model.b, PROFILED_FEE_MODEL.b, 1e-12);
  assert.ok(Math.abs(rep.drift_pct) < 0.01 && rep.b_drift_pct === 0, JSON.stringify(rep));
  const stale = calibrationReport({ block: 1, multiplierRaw: LIVE.multiplierRaw, quote: { fee: LIVE.profiledFee, feeSource: "profiled", feeDetails }, shipped: PLACEHOLDER_FEE_MODEL });
  assert.ok(stale.drift_pct < -25 && stale.drift_pct > -30, "placeholder runs about 27% low: " + stale.drift_pct);
  assert.throws(() => calibrationReport({ block: 1, multiplierRaw: 1n, quote: { fee: 1n, feeDetails: null } }), /cannot calibrate/);
});
test("flop-fee-calibrate: --help and bad arguments exit cleanly; fee-model and calibrate stay read-only", () => {
  const run = (args) => spawnSync("node", [new URL("../calibrate.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 30000 });
  const h = run(["--help"]); assert.equal(h.status, 0); assert.match(h.stdout, /Read-only/); assert.match(CALIBRATE_USAGE, /exit codes/);
  const b = run([]); assert.equal(b.status, 2); assert.match(b.stderr, /"submitted":false/);
  for (const f of ["../fee-model.mjs", "../calibrate.mjs", "../pre-arm.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    for (const bad of [/signAndSend/, /\.signAsync\(/, /\.send\(/, /Keyring/, /keystore\s*[:=(]/i, /author_submit/, /method:\s*"POST"/]) assert.doesNotMatch(src, bad, f + " " + bad);
  }
});
