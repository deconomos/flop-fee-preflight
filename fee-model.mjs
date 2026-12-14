// Open-fee models for the OFFLINE estimators (flop-pre-arm without a live quote, flop-fee-watch, flop-fee-windows). Pure, no I/O. New in 0.10.0.
//
// The open fee is affine in transactionPayment.nextFeeMultiplier m (FixedU128, 1e18 scale):
//   partialFee = baseFee + lenFee + adjustedWeightFee,   adjustedWeightFee = weightFee * m
// baseFee and lenFee do not scale with m; the weight fee does. So fee(m) = a + b * m with a = baseFee + lenFee and b = weightFee (per 1x).
// transactionPaymentApi.queryFeeDetails returns exactly those three parts, so a model can be DERIVED from one live reading instead of hand-fitted.
//
// 0.3.0 to 0.9.0 fitted the model on the computeChannel.forceOpen placeholder (PLACEHOLDER_FEE_MODEL), which 0.9.0 showed is about 27% below the
// real openChannelWithProfiledOffer call (0.9.0 priced that call live but left the offline model alone). 0.10.0 derives the model for the
// profiled call from PROFILED_CALIBRATION below. Re-derive it with `node calibrate.mjs` (flop-fee-calibrate, read-only) if the runtime weights change.

/** The 0.3.0 to 0.9.0 model, fitted on the forceOpen placeholder (escrow 0.5, 1200 s). Kept so older numbers can be reproduced. FLOP, FLOP per 1x. */
export const PLACEHOLDER_FEE_MODEL = Object.freeze({ a: 0.000522449, b: 0.00845929 });

/**
 * One live queryFeeDetails reading of the real call, openChannelWithProfiledOffer (492-byte extrinsic, weight refTime 2322657000,
 * proofSize 336685), read at finalized Testnet block 1382831 where nextFeeMultiplier was 41.817655113431348397x. Plancks (1 FLOP = 1e18).
 * For comparison the same block gave the forceOpen placeholder baseFee 522445000000000, lenFee 1525000000, adjustedWeightFee 0x04e8c3a219429eef
 * (weight refTime 1691858000), a per-1x weight fee ratio profiled/placeholder of about 1.3727, which equals the refTime ratio 2322657000 / 1691858000 = 1.3729.
 */
export const PROFILED_CALIBRATION = Object.freeze({
  block: 1382831,
  multiplierRaw: 41817655113431348397n,
  baseFee: 522445000000000n,
  lenFee: 2460000000n,
  adjustedWeightFee: 0x06bd57528b6ce3a8n,
});

const ONE = 10n ** 18n;

/**
 * Derive { a, b } (FLOP, FLOP per 1x) from a queryFeeDetails reading: a = baseFee + lenFee, b = adjustedWeightFee / multiplier.
 * The division is done in integer plancks first so a 1e18-scale FixedU128 does not lose precision. Throws on a reading that cannot give a slope.
 */
export function modelFromFeeDetails({ baseFee, lenFee, adjustedWeightFee, multiplierRaw }) {
  const big = (v, name) => { try { return BigInt(v); } catch { throw new Error("fee details: " + name + " is not an integer"); } };
  const base = big(baseFee, "baseFee"), len = big(lenFee, "lenFee"), adj = big(adjustedWeightFee, "adjustedWeightFee"), raw = big(multiplierRaw, "multiplierRaw");
  if (base < 0n || len < 0n || adj <= 0n) throw new Error("fee details: need baseFee >= 0, lenFee >= 0 and adjustedWeightFee > 0");
  if (raw <= 0n) throw new Error("fee details: multiplier must be > 0");
  const bPlanck = (adj * ONE) / raw; // plancks per 1x
  return { a: Number(base + len) / 1e18, b: Number(bPlanck) / 1e18 };
}

/** The offline model for the real open call: PROFILED_CALIBRATION run through modelFromFeeDetails. About { a: 0.000524905, b: 0.011613 }. */
export const PROFILED_FEE_MODEL = Object.freeze(modelFromFeeDetails(PROFILED_CALIBRATION));

/** Model for a live priced call: the details at the chosen call. fee(m) is then exact at the reading's own multiplier and linear elsewhere. */
export function liveModel(details, multiplierRaw) {
  return { ...modelFromFeeDetails({ ...details, multiplierRaw }), source: "live" };
}
