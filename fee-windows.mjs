// Historical fee-window analysis for FLOP Testnet. Pure statistics, windowing and fee math (unit-testable, no I/O) plus a read-only
// sampler that reads transactionPayment.nextFeeMultiplier at past blocks through FailoverRpc. It never signs and never submits.
// Why: a failed dispatch still pays its fee and the open fee scales with the fee multiplier (see lib.mjs decide()). Knowing when
// the multiplier is usually low tells you when a session open fits, instead of retrying blind.
import { OFFICIAL_RPC, isRateLimit, parseEndpoints } from "./rpc.mjs";
import { PLACEHOLDER_FEE_MODEL, PROFILED_FEE_MODEL } from "./fee-model.mjs";

export { PLACEHOLDER_FEE_MODEL, PROFILED_FEE_MODEL };

export const DEFAULT_TZ = "America/New_York";
// fee = a + b * multiplier, in FLOP. Base and length fees are not scaled by the multiplier, the weight fee is.
// Since 0.10.0 this is the model of the call the official CLI/SDK really submits (openChannelWithProfiledOffer), derived from a live
// queryFeeDetails reading in fee-model.mjs (PROFILED_CALIBRATION). 0.3.0 to 0.9.0 used PLACEHOLDER_FEE_MODEL, fitted on the forceOpen
// placeholder, which runs about 27% low: b 0.00845929 versus 0.011613 FLOP per 1x. Pass PLACEHOLDER_FEE_MODEL as the model to reproduce old numbers.
export const DEFAULT_FEE_MODEL = PROFILED_FEE_MODEL;

/** Linear-interpolation percentile (p in 0..1) of a list of numbers. */
export function percentile(values, p) {
  const x = values.filter(Number.isFinite).sort((m, n) => m - n);
  if (!x.length) throw new Error("percentile of an empty list");
  if (!(p >= 0 && p <= 1)) throw new Error("p must be within 0..1");
  const i = (x.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return x[lo] + (x[hi] - x[lo]) * (i - lo);
}

export function summarize(values) {
  const x = values.filter(Number.isFinite);
  return { n: x.length, min: Math.min(...x), p10: percentile(x, 0.1), p25: percentile(x, 0.25), median: percentile(x, 0.5), p75: percentile(x, 0.75), max: Math.max(...x) };
}

/** FLOP fee for opening a channel at a given fee multiplier. */
export function estimateOpenFee(multiplier, model = DEFAULT_FEE_MODEL) {
  if (!(multiplier >= 0)) throw new Error("multiplier must be >= 0");
  return model.a + model.b * multiplier;
}

/** Highest multiplier at which escrow + max(feeSafety * fee, reserveFloor) still fits in free FLOP (0 when nothing fits). */
export function maxMultiplierThatFits({ free, escrow, feeSafety = 2, reserveFloor = 0 }, model = DEFAULT_FEE_MODEL) {
  const room = free - escrow;
  if (room <= 0 || reserveFloor > room) return 0;
  return Math.max(0, (room / feeSafety - model.a) / model.b);
}

/** Hour of day (0-23) of an epoch-ms timestamp in an IANA zone. */
export function hourOf(ms, tz = DEFAULT_TZ) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)));
}

/** Short zone label such as "EST" for display. */
export function zoneLabel(ms, tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName").value;
}

export function formatTime(ms, tz = DEFAULT_TZ) {
  const t = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
  return t + " " + zoneLabel(ms, tz);
}

/** Group samples ({tsMs, mult}) by local hour of day; only hours that have samples are returned, in hour order. */
export function bucketByHour(samples, tz = DEFAULT_TZ, model = DEFAULT_FEE_MODEL) {
  const groups = new Map();
  for (const s of samples) { const h = hourOf(s.tsMs, tz); if (!groups.has(h)) groups.set(h, []); groups.get(h).push(s.mult); }
  return [...groups.keys()].sort((x, y) => x - y).map((hour) => {
    const m = groups.get(hour), median = percentile(m, 0.5);
    return { hour, n: m.length, min: Math.min(...m), median, max: Math.max(...m), medianOpenFeeFlop: estimateOpenFee(median, model) };
  });
}

/** The k cheapest and k most expensive hours by median multiplier. */
export function rankHours(buckets, k = 3) {
  const asc = [...buckets].sort((x, y) => x.median - y.median || x.hour - y.hour);
  return { best: asc.slice(0, k), worst: asc.slice(-k).reverse() };
}

/** Consecutive chronological samples at or below maxMult, as runs {startMs, endMs, n, minMult, medianMult}. */
export function cheapRuns(samples, maxMult) {
  const runs = []; let cur = null;
  for (const s of [...samples].sort((x, y) => x.tsMs - y.tsMs)) {
    if (s.mult <= maxMult) { if (!cur) { cur = { startMs: s.tsMs, endMs: s.tsMs, mults: [] }; runs.push(cur); } cur.endMs = s.tsMs; cur.mults.push(s.mult); }
    else cur = null;
  }
  return runs.map((r) => ({ startMs: r.startMs, endMs: r.endMs, n: r.mults.length, minMult: Math.min(...r.mults), medianMult: percentile(r.mults, 0.5) }));
}

/** Largest drop and largest rise between two consecutive samples. */
export function sharpestMoves(samples) {
  const s = [...samples].sort((x, y) => x.tsMs - y.tsMs);
  let drop = null, rise = null;
  for (let i = 1; i < s.length; i++) {
    const d = s[i].mult - s[i - 1].mult, mv = { fromMs: s[i - 1].tsMs, toMs: s[i].tsMs, fromMult: s[i - 1].mult, toMult: s[i].mult, delta: d };
    if (!drop || d < drop.delta) drop = mv;
    if (!rise || d > rise.delta) rise = mv;
  }
  return { drop: drop && drop.delta < 0 ? drop : null, rise: rise && rise.delta > 0 ? rise : null };
}

/** Target timestamps, newest first: endMs, endMs - step, ... for the whole span (hours / step + 1 points). */
export function planSampleTimes(endMs, hours, stepMinutes) {
  const stepMs = stepMinutes * 60000, count = Math.floor((hours * 60) / stepMinutes);
  return Array.from({ length: count + 1 }, (_, i) => endMs - i * stepMs);
}

const extreme = (s, better, tz, model) => { const e = s.reduce((a, b) => (better(a, b) ? b : a)); return { block: e.block, mult: e.mult, openFeeFlop: estimateOpenFee(e.mult, model), at: formatTime(e.tsMs, tz) }; };

/** Everything the CLI prints, from raw samples. */
export function analyze(samples, { tz = DEFAULT_TZ, model = DEFAULT_FEE_MODEL, cheap = 5, ok = 15 } = {}) {
  if (!samples.length) throw new Error("no samples");
  const s = [...samples].sort((x, y) => x.tsMs - y.tsMs), mults = s.map((x) => x.mult);
  const buckets = bucketByHour(s, tz, model), ranked = rankHours(buckets, 3);
  const withTime = (r) => ({ ...r, start: formatTime(r.startMs, tz), end: formatTime(r.endMs, tz) });
  const mv = sharpestMoves(s), mvT = (m) => m && { ...m, from: formatTime(m.fromMs, tz), to: formatTime(m.toMs, tz) };
  return {
    tz, samples: s.length,
    from: formatTime(s[0].tsMs, tz), to: formatTime(s[s.length - 1].tsMs, tz),
    multiplier: summarize(mults),
    openFeeFlop: summarize(mults.map((m) => estimateOpenFee(m, model))),
    feeModel: model,
    thresholds: { cheap, ok, cheapSamples: mults.filter((m) => m <= cheap).length, okSamples: mults.filter((m) => m <= ok).length },
    byHour: buckets, bestHours: ranked.best, worstHours: ranked.worst,
    cheapRuns: cheapRuns(s, cheap).map(withTime),
    sharpest: { drop: mvT(mv.drop), rise: mvT(mv.rise) },
    min: extreme(s, (a, b) => b.mult < a.mult, tz, model),
    max: extreme(s, (a, b) => b.mult > a.mult, tz, model),
  };
}

const leBig = (hex) => { const h = hex.replace(/^0x/, ""); let n = 0n; for (let i = h.length - 2; i >= 0; i -= 2) n = (n << 8n) | BigInt("0x" + h.slice(i, i + 2)); return n; };
/** FixedU128 (1e18 scale) to a plain number, identical to lib.mjs multiplierToNumber. */
const toMult = (raw) => Number(raw / 10n ** 12n) / 1e6;
const PRUNED = /discarded|pruned|unknown block|state already|header not found/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Read-only sampler. For each target time it finds the block whose timestamp is closest (interpolate by block time, correct,
 * repeat) and reads timestamp.now and nextFeeMultiplier there as raw storage. Stops at the oldest block whose state is pruned.
 * rpc is a FailoverRpc; every read is idempotent so failover retries are safe.
 */
export async function sampleHistory({ rpc, hours, stepMinutes, nowMs = Date.now(), spacingMs = 150, toleranceMs = 25000, log = () => {} }) {
  const keys = await rpc.call(async (api) => ({ now: api.query.timestamp.now.key(), mult: api.query.transactionPayment.nextFeeMultiplier.key() }), "storage keys");
  const paced = async (fn, what) => { await sleep(spacingMs); return rpc.call(fn, what); };
  const readAt = async (n) => {
    const hash = (await paced((api) => api.rpc.chain.getBlockHash(n), "block hash " + n)).toHex();
    try {
      const ts = await paced((api) => api.rpc.state.getStorage(keys.now, hash), "timestamp " + n);
      const m = await paced((api) => api.rpc.state.getStorage(keys.mult, hash), "multiplier " + n);
      if (ts.isNone || m.isNone) return { block: n, pruned: true };
      return { block: n, hash, tsMs: Number(leBig(ts.unwrap().toHex())), mult: toMult(leBig(m.unwrap().toHex())) };
    } catch (e) {
      if (PRUNED.test(String((e && e.message) || e)) && !isRateLimit(e)) return { block: n, pruned: true };
      throw e;
    }
  };
  const headN = await rpc.call(async (api) => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber(), "finalized head");
  const top = await readAt(headN);
  if (top.pruned) throw new Error("cannot read state at the finalized head " + headN);
  let blockMs = 2000;
  const back = await readAt(Math.max(1, headN - 10000));
  if (!back.pruned && back.block < headN) blockMs = (top.tsMs - back.tsMs) / (headN - back.block);
  // Interpolate by block time, read, correct by the timestamp error, repeat until within tolerance.
  const locate = async (target, from) => {
    let n = from, best = null;
    for (let it = 0; it < 6; it++) {
      const x = await readAt(n);
      if (x.pruned) return x;
      best = x;
      const next = Math.max(1, Math.round(n - (x.tsMs - target) / blockMs));
      if (Math.abs(x.tsMs - target) <= toleranceMs || next === n) break;
      n = next;
    }
    return best;
  };
  const samples = []; let prunedAtMs = null, guess = headN, prevTs = top.tsMs;
  for (const target of planSampleTimes(top.tsMs, hours, stepMinutes)) {
    const r = samples.length === 0 ? top : await locate(target, Math.max(1, Math.round(guess - (prevTs - target) / blockMs)));
    if (r.pruned) { prunedAtMs = target; break; }
    samples.push({ block: r.block, tsMs: r.tsMs, mult: r.mult }); guess = r.block; prevTs = r.tsMs;
    log("sample " + samples.length + " block " + r.block + " x" + r.mult.toFixed(3));
  }
  return { samples, headBlock: headN, blockMs, prunedAtMs, rpc: rpc.stats };
}

export const USAGE = `usage: flop-fee-windows [options]

Read-only history of transactionPayment.nextFeeMultiplier on FLOP Testnet: cheapest and priciest hours, cheap runs, sharpest moves.

  --hours <n>           look back this many hours (default 24, max 168)
  --step-minutes <n>    sample spacing in minutes (default 60)
  --rpc <urls>          comma-separated RPC endpoints with failover (default ${OFFICIAL_RPC.join(",")})
  --tz <zone>           IANA zone for hour-of-day buckets and times (default ${DEFAULT_TZ})
  --json                print one JSON object only
  --help, -h            show this help

exit codes: 0 ok, 2 error`;

/** Parse CLI flags. Throws on anything invalid so the CLI can exit 2 before touching the network. */
export function parseWindowsArgs(argv) {
  const o = { hours: 24, stepMinutes: 60, rpc: OFFICIAL_RPC.join(","), tz: DEFAULT_TZ, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--hours") o.hours = Number(next());
    else if (a === "--step-minutes") o.stepMinutes = Number(next());
    else if (a === "--rpc") o.rpc = next();
    else if (a === "--tz") o.tz = next();
    else if (a === "--json") o.json = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error("unknown argument " + a);
  }
  if (o.help) return o;
  if (!Number.isFinite(o.hours) || o.hours <= 0 || o.hours > 168) throw new Error("--hours must be within 0..168");
  if (!Number.isFinite(o.stepMinutes) || o.stepMinutes < 1) throw new Error("--step-minutes must be >= 1");
  if (o.stepMinutes > o.hours * 60) throw new Error("--step-minutes is longer than --hours");
  if (o.hours * 60 / o.stepMinutes > 500) throw new Error("too many samples (max 500); raise --step-minutes");
  try { new Intl.DateTimeFormat("en-US", { timeZone: o.tz }); } catch { throw new Error("invalid --tz " + o.tz); }
  o.endpoints = parseEndpoints(o.rpc);
  return o;
}
