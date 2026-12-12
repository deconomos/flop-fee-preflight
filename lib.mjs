// Pure decision logic for flop-fee-preflight. No I/O, so it is unit-testable.
export const ONE_FLOP = 10n ** 18n;

/** Parse a decimal FLOP string ("3", "0.425") into plancks (18 decimals). Rejects anything else. */
export function parseFlop(text) {
  if (typeof text !== "string" || !/^\d+(\.\d{1,18})?$/.test(text)) {
    throw new Error(`invalid FLOP amount: ${text}`);
  }
  const [whole, frac = ""] = text.split(".");
  return BigInt(whole) * ONE_FLOP + BigInt(frac.padEnd(18, "0"));
}

export function formatFlop(raw) {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const whole = v / ONE_FLOP;
  const frac = (v % ONE_FLOP).toString().padStart(18, "0").slice(0, 6);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** FixedU128 (1e18 scale) multiplier to a plain number, e.g. 1.28 for 1.28x. */
export function multiplierToNumber(raw) {
  return Number(raw / 10n ** 12n) / 1e6;
}

/**
 * Decide whether a forceOpen is safe to submit.
 * A failed dispatch still pays its fee, so the open is only allowed when ALL hold:
 *  - the refill/balance is finalized (best free is not ahead of finalized free),
 *  - nextFeeMultiplier is at or below maxMultiplier,
 *  - escrow + reserve <= finalized free, where reserve = max(fee * feeSafety, reserveFloor).
 */
export function decide({ finalizedFree, bestFree, escrow, fee, multiplier, feeSafety, reserveFloor, maxMultiplier }) {
  const reserve = (() => {
    const scaled = fee * BigInt(Math.round(feeSafety * 1000)) / 1000n;
    return scaled > reserveFloor ? scaled : reserveFloor;
  })();
  const pendingGap = bestFree - finalizedFree;
  let skip = null;
  if (pendingGap > 10n ** 15n) skip = "balance_not_finalized";
  else if (multiplier > maxMultiplier) skip = "fee_multiplier_too_high";
  else if (escrow + reserve > finalizedFree) skip = "escrow_plus_reserve_exceeds_free";
  const maxSafeEscrow = finalizedFree > reserve ? finalizedFree - reserve : 0n;
  return { ok: skip === null, skip, reserve, required: escrow + reserve, maxSafeEscrow };
}
