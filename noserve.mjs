#!/usr/bin/env node
// flop-noserve: per-miner "opened but never served" statistics for FLOP Testnet payment channels, plus the pure helpers the lane selector
// (lanes.mjs --max-noserve-rate) uses to rank down or drop miners that lock an agent's escrow and never answer (flop-labs/network#3668).
// Read-only and dependency-free: the CLI reads a local offers JSON file or, with --live, plain GET requests to the public indexer. No key,
// no signing, no wallet, no transaction, no POST.
//
// Where the numbers come from: every signed offer row of the public indexer (GET /api/session-offers) carries onChainFacts.reliability, the
// indexer's per-miner counters derived from computeChannel events (Settled with a miner payout, TimedOutRefunded, ForceOpenExpired,
// OfferOpenFailed, voided settlements). Definitions used here:
//   served    = settledCount                   channel opened and settled
//   unserved  = timeoutCount + voidedCount + forceOpenExpiredCount
//                                              channel opened and refunded on timeout, voided, or a force-open the miner never acknowledged
//   channels  = served + unserved
//   rate      = unserved / channels
// offerOpenFailedCount is NOT counted: the indexer itself marks it "weak_unattributed_timeout" (the failure cannot be pinned on the miner).
// The counters are cumulative since the miner first appeared. For a recent window, take two snapshots and pass the older one as --baseline:
// the deltas are what the window added. A miner missing from the baseline, or whose counters went down (a reset), is left out (unknown).
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const STATS_VERSION = 1;
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0; };

/** Counts from an indexer reliability object (or null when the row has none). */
export function countsFromReliability(rel) {
  if (!rel || typeof rel !== "object") return null;
  const served = num(rel.settledCount); const timeouts = num(rel.timeoutCount); const voided = num(rel.voidedCount); const forceOpenExpired = num(rel.forceOpenExpiredCount);
  return { served, unserved: timeouts + voided + forceOpenExpired, timeouts, voided, forceOpenExpired };
}

/** Normalise one stats entry. Accepts { served, unserved } or a raw reliability object. Returns { served, unserved } or null. */
export function entryCounts(e) {
  if (!e || typeof e !== "object") return null;
  if (e.served != null || e.unserved != null) return { served: num(e.served), unserved: num(e.unserved) };
  const c = countsFromReliability(e);
  return c && (e.settledCount != null || e.timeoutCount != null) ? { served: c.served, unserved: c.unserved } : null;
}

/** { served, unserved, channels, rate, known } with rate rounded to 4 decimals (null with no channels). known = channels >= minChannels. */
export function noServeInfo(counts, minChannels = 20) {
  if (!counts) return { served: null, unserved: null, channels: 0, rate: null, rateExact: null, known: false };
  const channels = counts.served + counts.unserved; const exact = channels > 0 ? counts.unserved / channels : null;
  return { served: counts.served, unserved: counts.unserved, channels, rate: exact == null ? null : Math.round(exact * 10000) / 10000, rateExact: exact, known: channels >= minChannels && channels > 0 };
}

/** Tier for ranking: 0 known and at or below the threshold, 1 unknown (too few channels or no data), 2 known and above the threshold. */
export function noServeTier(info, maxRate) {
  if (!info.known) return 1;
  return info.rateExact > maxRate ? 2 : 0;
}

/** Parse a stats file: { version, miners: { <ss58>: {served, unserved,...} } } or an array of { miner, ... }. Returns a Map miner -> { served, unserved }. */
export function loadStats(j) {
  const m = new Map();
  const put = (miner, e) => { const c = entryCounts(e); if (miner && c) m.set(String(miner), c); };
  if (Array.isArray(j)) for (const e of j) put(e && e.miner, e);
  else if (j && j.miners && typeof j.miners === "object") { if (Array.isArray(j.miners)) for (const e of j.miners) put(e && e.miner, e); else for (const [k, e] of Object.entries(j.miners)) put(k, e); }
  else throw new Error("unrecognised no-serve stats file (need { miners: {...} } or an array)");
  return m;
}

/** Latest reliability per miner from indexer rows (newest publishedAt wins). Returns Map miner -> counts. */
export function statsFromRows(rows) {
  const best = new Map();
  for (const r of rows || []) {
    const rel = r && r.onChainFacts && r.onChainFacts.reliability; const miner = r && (r.miner || (r.offer && r.offer.miner));
    if (!miner || !rel) continue;
    const at = Number(r.publishedAt) || 0; const cur = best.get(miner);
    if (!cur || at > cur.at) best.set(miner, { at, rel });
  }
  const out = new Map();
  for (const [miner, { rel }] of best) out.set(miner, countsFromReliability(rel));
  return out;
}

/**
 * Build a stats document. With a baseline (an older stats document) each miner's counters are the delta since the baseline; miners that are
 * missing from the baseline or whose counters decreased are omitted. generatedAt is passed in, so the result is deterministic.
 */
export function buildStats({ rows, baseline = null, generatedAt, source = "indexer-reliability" }) {
  const cur = statsFromRows(rows); const base = baseline ? loadStats(baseline) : null;
  const miners = {}; let omitted = 0;
  for (const miner of [...cur.keys()].sort()) {
    const c = cur.get(miner);
    if (base) {
      const b = base.get(miner);
      if (!b || c.served < b.served || c.unserved < b.unserved) { omitted++; continue; }
      miners[miner] = { served: c.served - b.served, unserved: c.unserved - b.unserved };
    } else miners[miner] = { served: c.served, unserved: c.unserved, timeouts: c.timeouts, voided: c.voided, forceOpenExpired: c.forceOpenExpired };
  }
  return { version: STATS_VERSION, generatedAt: generatedAt || null, source, basis: base ? "delta-vs-baseline" : "cumulative", baselineGeneratedAt: baseline && baseline.generatedAt ? baseline.generatedAt : null, minerCount: Object.keys(miners).length, omittedVsBaseline: omitted, miners };
}

/** Rank miners of a stats document by no-serve rate, worst first (ties: more channels, then miner id). */
export function worst(stats, { minChannels = 20, limit = 10 } = {}) {
  const rows = [];
  for (const [miner, e] of Object.entries(stats.miners || {})) { const i = noServeInfo(entryCounts(e), minChannels); if (i.known) rows.push({ miner, served: i.served, unserved: i.unserved, channels: i.channels, rate: i.rate }); }
  rows.sort((a, b) => (b.rate - a.rate) || (b.channels - a.channels) || (a.miner < b.miner ? -1 : 1));
  return rows.slice(0, limit);
}

export const NOSERVE_USAGE = `usage: flop-noserve (--offers-file <json> | --live) [options]

  --offers-file <path>   session offers JSON saved from the public indexer (shape {data:[...]} or a bare array)
  --live                 read every page of https://mailbox.testnet.flop.network/api/session-offers with GET requests
  --baseline <path>      an older stats file; the output then holds only what changed since it (a recent window)
  --out <path>           write the stats JSON here instead of stdout
  --generated-at <iso>   timestamp to record (default: now)
  --min-channels <N>     channels needed before a miner counts as known in the --top list (default 20)
  --top <N>              also print the N worst known miners to stderr (default 0)
  --help

The output is a stats file for: flop-lanes --noserve-stats <file> --max-noserve-rate 0.2. Read-only: GET requests only.`;

export function parseNoserveArgs(argv) {
  const o = { offersFile: null, live: false, baseline: null, out: null, generatedAt: null, minChannels: 20, top: 0, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--offers-file") o.offersFile = next(); else if (a === "--live") o.live = true; else if (a === "--baseline") o.baseline = next(); else if (a === "--out") o.out = next();
    else if (a === "--generated-at") o.generatedAt = next();
    else if (a === "--min-channels") { o.minChannels = Number(next()); if (!Number.isInteger(o.minChannels) || o.minChannels < 0) throw new Error("invalid --min-channels"); }
    else if (a === "--top") { o.top = Number(next()); if (!Number.isInteger(o.top) || o.top < 0) throw new Error("invalid --top"); }
    else if (a === "--help" || a === "-h") o.help = true; else throw new Error("unknown argument " + a);
  }
  if (o.help) return o;
  if (o.live === !!o.offersFile) throw new Error("need exactly one of --live or --offers-file");
  return o;
}

export async function runNoserve(argv, { fetchLive, log = (s) => console.log(s), err = (s) => console.error(s), now = () => new Date().toISOString() } = {}) {
  const o = parseNoserveArgs(argv);
  if (o.help) { log(NOSERVE_USAGE); return 0; }
  let rows;
  if (o.live) { if (!fetchLive) ({ fetchLive } = await import("./lanes.mjs")); rows = (await fetchLive({})).rows; }
  else { const j = JSON.parse(fs.readFileSync(o.offersFile, "utf8")); rows = (Array.isArray(j) ? j : (j.data || [])).map((d) => (d && d.offer ? { miner: d.miner || d.offer.miner, offer: d.offer, publishedAt: d.publishedAt, onChainFacts: d.onChainFacts } : null)).filter(Boolean); }
  const baseline = o.baseline ? JSON.parse(fs.readFileSync(o.baseline, "utf8")) : null;
  const stats = buildStats({ rows, baseline, generatedAt: o.generatedAt || now() });
  const text = JSON.stringify(stats, null, 1);
  if (o.out) fs.writeFileSync(o.out, text + "\n"); else log(text);
  if (o.top) err(JSON.stringify({ worst: worst(stats, { minChannels: o.minChannels, limit: o.top }), read_only: true }));
  return stats.minerCount > 0 ? 0 : 10;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNoserve(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 200), read_only: true })); process.exitCode = 2; });
}
