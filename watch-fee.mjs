// Read-only cheap-window watcher for FLOP Testnet. Pure option parsing, threshold math and the poll loop (all unit-testable with an
// injected reader, clock and sleep) plus a reader on FailoverRpc. It never loads a key, never signs and never submits.
// Why: a failed dispatch still pays its fee and the open fee scales with transactionPayment.nextFeeMultiplier. A session runner can
// gate on this watcher's exit code instead of retrying blind: 0 = the window is open and the open fits, 2 = not met / timed out,
// 1 = error. The multiplier is read at the FINALIZED head, the same state flop-fee-preflight decides on.
import { multiplierToNumber, parseFlop } from "./lib.mjs";
import { DEFAULT_FEE_MODEL, estimateOpenFee, maxMultiplierThatFits } from "./fee-windows.mjs";
import { parseEndpoints } from "./rpc.mjs";

export const EXIT = { OPEN: 0, ERROR: 1, NOT_MET: 2 };
export const MIN_INTERVAL_SEC = 5; // public RPC rate-limits per-block reads (-32999); never poll faster than this
export const MAX_CONSECUTIVE_ERRORS = 5;
export const DEFAULTS = { maxMult: 15, escrow: 0.5, feeSafety: 2, intervalSec: 30, timeoutMin: 0 };

export const WATCH_USAGE = `usage: flop-fee-watch [options]

  --max-mult <N>         open when the finalized nextFeeMultiplier is at or below N (default 15)
  --max-open-fee <FLOP>  also require the estimated forceOpen fee to be at or below this
  --escrow <FLOP>        channel escrow for the fit check (default 0.5; the fee model is fitted at 0.5 FLOP / 1200 s)
  --balance <FLOP>       also require escrow + fee-safety x estimated fee to fit in this balance
  --fee-safety <x>       fee multiple reserved by the fit check (default 2, as flop-fee-preflight)
  --interval-sec <N>     seconds between polls (default 30, minimum 5)
  --timeout-min <N>      give up after N minutes (default 0 = wait until the window opens)
  --once                 check one time and exit
  --rpc <url>            RPC endpoint, repeatable or comma-separated (default wss://testnet.flop.network, https://testnet.flop.network)
  --json                 print one JSON object only (no progress lines)
  --help                 show this text

exit codes: 0 window open and the open fits, 2 threshold not met / timed out / unreachable, 1 error (bad argument or RPC failure)
Read-only: no keystore, no signing, no transaction. The watcher cannot open a channel.`;

const num = (name, text, { min = -Infinity, positive = false } = {}) => {
  const v = Number(text);
  if (text === "" || !Number.isFinite(v) || v < min || (positive && v <= 0)) throw new Error("invalid value for " + name + ": " + text);
  return v;
};
const flop = (name, text) => {
  try { parseFlop(text); } catch { throw new Error("invalid FLOP amount for " + name + ": " + text); }
  return Number(text);
};

/** Parse argv (without node and script). Returns { help: true } or the options. Throws on any bad argument. */
export function parseWatchArgs(argv) {
  const o = { ...DEFAULTS, maxOpenFee: null, balance: null, once: false, json: false, help: false, rpc: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--max-mult") o.maxMult = num(a, next(), { positive: true });
    else if (a === "--max-open-fee") o.maxOpenFee = flop(a, next());
    else if (a === "--escrow") o.escrow = flop(a, next());
    else if (a === "--balance") o.balance = flop(a, next());
    else if (a === "--fee-safety") o.feeSafety = num(a, next(), { positive: true });
    else if (a === "--interval-sec") o.intervalSec = num(a, next(), { min: MIN_INTERVAL_SEC });
    else if (a === "--timeout-min") o.timeoutMin = num(a, next(), { min: 0 });
    else if (a === "--once") o.once = true;
    else if (a === "--rpc") o.rpc.push(next());
    else if (a === "--json") o.json = true;
    else if (a === "--help" || a === "-h") return { help: true };
    else throw new Error("unknown argument " + a);
  }
  o.endpoints = parseEndpoints(o.rpc.join(","));
  return o;
}

/**
 * Effective multiplier ceiling: the lowest of --max-mult, the multiplier at which the estimated open fee equals --max-open-fee, and
 * the highest multiplier at which escrow + feeSafety x fee still fits in --balance. Reports which limits bind.
 */
export function ceilingFor(o, model = DEFAULT_FEE_MODEL) {
  const limits = { max_mult: o.maxMult };
  if (o.maxOpenFee != null) limits.max_open_fee = (o.maxOpenFee - model.a) / model.b;
  if (o.balance != null) limits.balance_fit = maxMultiplierThatFits({ free: o.balance, escrow: o.escrow, feeSafety: o.feeSafety }, model);
  let ceiling = Infinity, binding = null;
  for (const [k, v] of Object.entries(limits)) if (v < ceiling) { ceiling = v; binding = k; }
  return { ceiling, binding, limits, unreachable: !(ceiling > 0) };
}

/** Judge one reading against the options. Pure. */
export function evaluate(reading, o, model = DEFAULT_FEE_MODEL) {
  const fee = estimateOpenFee(reading.multiplier, model);
  const reasons = [];
  if (reading.multiplier > o.maxMult) reasons.push("multiplier_above_max");
  if (o.maxOpenFee != null && fee > o.maxOpenFee) reasons.push("open_fee_above_max");
  const required = o.balance != null ? o.escrow + o.feeSafety * fee : null;
  if (required != null && required > o.balance) reasons.push("balance_insufficient");
  return { ok: reasons.length === 0, reasons, fee, required };
}

const r6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);

/**
 * Poll until the window opens. Injected: readMultiplier() -> { multiplier, block? } (throws on RPC failure), now() -> ms,
 * sleep(ms), onSample(sample). Returns a plain result with a documented exit code; never throws for RPC errors.
 * Consecutive read errors are tolerated in polling mode up to MAX_CONSECUTIVE_ERRORS; --once fails on the first.
 */
export async function watchFee({ readMultiplier, now = Date.now, sleep, o, model = DEFAULT_FEE_MODEL, onSample = () => {} }) {
  const startMs = now(); const deadlineMs = o.timeoutMin > 0 ? startMs + o.timeoutMin * 60000 : Infinity;
  const { ceiling, binding, unreachable } = ceilingFor(o, model);
  const base = () => ({ submitted: false, max_mult: o.maxMult, max_open_fee_flop: o.maxOpenFee, escrow_flop: o.escrow, balance_flop: o.balance, fee_safety: o.feeSafety, ceiling_multiplier: Number.isFinite(ceiling) ? r6(ceiling) : null, binding_limit: binding, once: o.once, interval_sec: o.intervalSec, timeout_min: o.timeoutMin });
  let samples = 0, errors = 0, consecutive = 0, last = null, lastError = null;
  const done = (status, exit, extra = {}) => ({ ...base(), status, exit_code: exit, samples, read_errors: errors, elapsed_sec: Math.round((now() - startMs) / 100) / 10, ...(last ? { block: last.block ?? null, multiplier: last.multiplier, est_open_fee_flop: r6(last.fee), required_flop: r6(last.required), reasons: last.reasons } : {}), ...extra });
  if (unreachable) return done("unreachable", EXIT.NOT_MET, { reasons: ["limits_unreachable_at_any_multiplier"], note: "balance, escrow or --max-open-fee leave no multiplier at which the open fits" });
  for (;;) {
    let reading = null;
    try { reading = await readMultiplier(); consecutive = 0; }
    catch (e) {
      errors++; consecutive++; lastError = String((e && e.message) || e).slice(0, 160);
      onSample({ error: lastError, n: samples + 1, consecutive });
      if (o.once || consecutive >= MAX_CONSECUTIVE_ERRORS) return done("error", EXIT.ERROR, { ok: false, error: lastError });
    }
    if (reading) {
      samples++;
      if (!(Number.isFinite(reading.multiplier) && reading.multiplier >= 0)) { return done("error", EXIT.ERROR, { ok: false, error: "unreadable multiplier" }); }
      const ev = evaluate(reading, o, model);
      last = { ...reading, fee: ev.fee, required: ev.required, reasons: ev.reasons };
      onSample({ n: samples, block: reading.block, multiplier: reading.multiplier, fee: ev.fee, ok: ev.ok, reasons: ev.reasons, atMs: now() });
      if (ev.ok) return done("open", EXIT.OPEN, { ok: true });
      if (o.once) return done("not_met", EXIT.NOT_MET, { ok: false });
    }
    const remaining = deadlineMs - now();
    if (remaining <= 0) return done("timeout", EXIT.NOT_MET, { ok: false, ...(lastError && !last ? { error: lastError } : {}) });
    await sleep(Math.min(o.intervalSec * 1000, remaining));
    if (now() >= deadlineMs) {
      // one last read exactly at the deadline so a window that opened during the final sleep is not missed
      try {
        const r = await readMultiplier(); samples++;
        const ev = evaluate(r, o, model); last = { ...r, fee: ev.fee, required: ev.required, reasons: ev.reasons };
        onSample({ n: samples, block: r.block, multiplier: r.multiplier, fee: ev.fee, ok: ev.ok, reasons: ev.reasons, atMs: now() });
        if (ev.ok) return done("open", EXIT.OPEN, { ok: true });
      } catch (e) { errors++; lastError = String((e && e.message) || e).slice(0, 160); }
      return done("timeout", EXIT.NOT_MET, { ok: false });
    }
  }
}

/** Reader on a FailoverRpc: nextFeeMultiplier at the finalized head (same state flop-fee-preflight decides on). Idempotent read. */
export function makeMultiplierReader(rpc) {
  return () => rpc.call(async (api) => {
    const hash = await api.rpc.chain.getFinalizedHead();
    const header = await api.rpc.chain.getHeader(hash);
    const at = await api.at(hash);
    const raw = BigInt((await at.query.transactionPayment.nextFeeMultiplier()).toString());
    return { block: header.number.toNumber(), multiplier: multiplierToNumber(raw) };
  }, "finalized fee multiplier");
}
