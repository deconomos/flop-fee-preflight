// Open-fee pricing for flop-fee-preflight 0.9.0. Read-only: builds calls, fake-signs them, asks queryInfo. Never signs with a real key, never submits.
//
// Why: 0.8.0 priced a `computeChannel.forceOpen` placeholder. The official CLI/SDK does not submit forceOpen for an offer session; it
// submits `openChannelWithProfiledOffer` (or `openChannelWithOffer` when the offer has no feeProfile), see offerOpenCall() in
// @flop-labs/sdk compute-channel/chain.js. At 46.2x the placeholder quoted 0.3913 FLOP against 0.5371 FLOP for the real call (about 37% low),
// so a runner that reserved against the placeholder could fall short on a failed open.
//
// Argument shapes (same order the SDK uses):
//   openChannelWithProfiledOffer(offer, minerSignature, measuredRoot, decodePolicyHash, agentKey, escrow, agentSignature, settlementClass, feeProfile)
//   openChannelWithOffer        (offer, minerSignature, measuredRoot, decodePolicyHash, agentKey, escrow, agentSignature, settlementClass)
// queryInfo is weight and length based and these are fixed-size SCALE values, so zeroed hashes/signatures and default-typed offer/class price the same call.
import { randomAsU8a } from "@polkadot/util-crypto";
import { u8aToHex } from "@polkadot/util";

export const FEE_SOURCE = { PROFILED: "profiled", OFFER: "offer", FALLBACK: "placeholder-fallback" };

const errText = (e) => String((e && e.message) || e).slice(0, 160);

/** Build every open call variant. Returns { calls: {profiled?, plain?, placeholder?}, errors: {name: msg} }; a variant that cannot be built is left out and its reason recorded. */
export function buildOpenCalls(api, { address, escrow, maxDurationBlocks }) {
  const z32 = new Uint8Array(32);
  const z64 = new Uint8Array(64);
  const cc = api.tx && api.tx.computeChannel;
  const calls = {};
  const errors = {};
  const attempt = (name, fn) => { try { calls[name] = fn(); } catch (e) { errors[name] = errText(e); } };
  attempt("profiled", () => cc.openChannelWithProfiledOffer(
    api.createType("PalletComputeChannelStandingOffer"), z64, z32, z32, z32, escrow, z64,
    api.createType("PalletComputeChannelSettlementClass"), 0));
  attempt("plain", () => cc.openChannelWithOffer(
    api.createType("PalletComputeChannelStandingOffer"), z64, z32, z32, z32, escrow, z64,
    api.createType("PalletComputeChannelSettlementClass")));
  attempt("placeholder", () => cc.forceOpen(
    address, z32, z32, z32, 0, randomAsU8a(32),
    { max_turns: 1, max_duration: maxDurationBlocks, reattest_every: 1 },
    escrow, BigInt(u8aToHex(randomAsU8a(8)))));
  return { calls, errors };
}

const toBig = (v) => BigInt(typeof v === "bigint" || typeof v === "number" || typeof v === "string" ? v : v.toString());

/**
 * Fake-sign each built call at `at` and ask queryInfo. Returns { fees: {name: bigint}, errors: {name: msg}, details: {name: {baseFee, lenFee, adjustedWeightFee}} }.
 * 0.10.0: also asks transactionPaymentApi.queryFeeDetails (read-only, same fake-signed bytes) so a caller can split the fee into the fixed part and the part
 * that scales with the multiplier. That call is best effort: a node without it just leaves `details` empty and never changes `fees`.
 */
export async function priceOpenCalls({ api, at, address, head, header, nonce, calls }) {
  const fees = {};
  const errors = {};
  const details = {};
  for (const [name, tx] of Object.entries(calls)) {
    try {
      const encoded = at.tx(tx.toU8a()).signFake(address, {
        blockHash: head,
        genesisHash: api.genesisHash,
        nonce,
        era: at.registry.createType("ExtrinsicEra", { current: header.number, period: 64 }),
        runtimeVersion: api.runtimeVersion,
        signedExtensions: at.registry.signedExtensions,
      }).toU8a();
      const info = await at.call.transactionPaymentApi.queryInfo(encoded, encoded.length);
      fees[name] = BigInt(info.partialFee.toString());
      try {
        const inc = (await at.call.transactionPaymentApi.queryFeeDetails(encoded, encoded.length)).inclusionFee;
        const f = inc && (inc.isSome === false ? null : inc.isSome ? inc.unwrap() : inc);
        if (f) details[name] = { baseFee: toBig(f.baseFee), lenFee: toBig(f.lenFee), adjustedWeightFee: toBig(f.adjustedWeightFee) };
      } catch { /* queryFeeDetails is optional */ }
    } catch (e) { errors[name] = errText(e); }
  }
  return { fees, errors, details };
}

const good = (v) => typeof v === "bigint" && v > 0n;

/**
 * Pure choice. The open fee is the max over the REAL open calls that priced (profiled, plain); the placeholder is only used when neither did.
 * feeSource: "profiled" (the profiled call priced), "offer" (only the plain offer call priced), "placeholder-fallback" (no real call priced).
 * Throws when nothing priced, so a caller never gets a zero fee.
 */
export function pickOpenFee(fees) {
  const real = ["profiled", "plain"].filter((k) => good(fees[k]));
  if (real.length) {
    const fee = real.reduce((m, k) => (fees[k] > m ? fees[k] : m), 0n);
    return { fee, feeSource: good(fees.profiled) ? FEE_SOURCE.PROFILED : FEE_SOURCE.OFFER, priced: real };
  }
  if (good(fees.placeholder)) return { fee: fees.placeholder, feeSource: FEE_SOURCE.FALLBACK, priced: ["placeholder"] };
  throw new Error("no open call could be priced with queryInfo");
}

/** Build, price and choose in one step. `fallbackReasons` lists why a real call was not used (empty when feeSource is "profiled"). */
export async function quoteOpenFee({ api, at, address, head, header, nonce, escrow, maxDurationBlocks }) {
  const built = buildOpenCalls(api, { address, escrow, maxDurationBlocks });
  const priced = await priceOpenCalls({ api, at, address, head, header, nonce, calls: built.calls });
  const picked = pickOpenFee(priced.fees);
  const problems = { ...built.errors, ...priced.errors };
  // Split of the chosen call's fee (profiled first, then plain), kept only when baseFee + lenFee + adjustedWeightFee adds up to that fee exactly.
  const chosen = picked.priced[0] === "placeholder" ? "placeholder" : (good(priced.fees.profiled) && priced.fees.profiled === picked.fee ? "profiled" : "plain");
  const d = priced.details[chosen];
  const feeDetails = d && d.baseFee + d.lenFee + d.adjustedWeightFee === picked.fee ? { call: chosen, ...d } : null;
  return { ...picked, byCall: priced.fees, feeDetails, placeholderFee: good(priced.fees.placeholder) ? priced.fees.placeholder : null, problems };
}
