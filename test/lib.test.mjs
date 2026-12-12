import test from "node:test";
import assert from "node:assert/strict";
import { decide, parseFlop, formatFlop, multiplierToNumber, ONE_FLOP } from "../lib.mjs";

const base = { finalizedFree: 10n * ONE_FLOP, bestFree: 10n * ONE_FLOP, escrow: 3n * ONE_FLOP, fee: ONE_FLOP / 100n, multiplier: 1.3, feeSafety: 2, reserveFloor: 0n, maxMultiplier: 20 };

test("parseFlop and formatFlop round-trip", () => {
  assert.equal(parseFlop("0.425"), 425n * 10n ** 15n);
  assert.equal(formatFlop(parseFlop("3")), "3.000000");
  assert.throws(() => parseFlop("-1"));
  assert.throws(() => parseFlop("1e3"));
});

test("multiplierToNumber reads a FixedU128", () => {
  assert.equal(multiplierToNumber(1_280_000_000_000_000_000n), 1.28);
});

test("normal conditions are ok", () => {
  const v = decide(base);
  assert.equal(v.ok, true);
  assert.equal(v.skip, null);
});

test("fee spike is refused by the multiplier limit", () => {
  const v = decide({ ...base, multiplier: 294 });
  assert.equal(v.ok, false);
  assert.equal(v.skip, "fee_multiplier_too_high");
});

test("escrow plus reserve above free balance is refused", () => {
  const v = decide({ ...base, finalizedFree: 3n * ONE_FLOP + ONE_FLOP / 200n, bestFree: 3n * ONE_FLOP + ONE_FLOP / 200n });
  assert.equal(v.ok, false);
  assert.equal(v.skip, "escrow_plus_reserve_exceeds_free");
});

test("a refill that is not finalized yet is refused", () => {
  const v = decide({ ...base, bestFree: base.finalizedFree + ONE_FLOP });
  assert.equal(v.ok, false);
  assert.equal(v.skip, "balance_not_finalized");
});

test("reserve floor overrides a tiny fee", () => {
  const v = decide({ ...base, reserveFloor: 8n * ONE_FLOP });
  assert.equal(v.ok, false);
  assert.equal(v.reserve, 8n * ONE_FLOP);
});
