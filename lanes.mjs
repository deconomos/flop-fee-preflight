#!/usr/bin/env node
// flop-lanes: read-only lane selector for FLOP Testnet paid sessions. Given a public miner directory and the signed spot offers from the
// public indexer, it lists which miners are eligible "lanes" and why the rest are not. Pure functions below; the CLI at the bottom only
// reads local JSON files or, with --live, does plain GET requests. No keys, no signing, no wallet, no transaction, no POST.
//
// Rules (the same ones a session runner applies before it asks the official CLI to verify an offer):
//   independence   miners/operators matching --exclude-pattern (default "flopmesh", tested on operator, name and endpoint of directory miners,
//                  and on the operator and the published venue of an offer) and every miner in --exclude are never lanes
//   readiness      directory miners must have ready:true, no gasPaused, an https endpoint and a model slug
//   track record   directory miners need on-chain settledCount >= --min-settled (default 1000); pinned miners (--pinned) are exempt
//   price band     offer.minEscrow >= --min-offer (0.425), <= --escrow (0.5) and <= --max-escrow (1.0) FLOP
//   duration       offer.maxDuration >= 600 s
//   freshness      offer.expiry > head + --min-expiry-blocks (default 60)
//   dedupe         rows with the same miner:nonce count once; one lane per miner
//   order          pinned miners before directory miners, then newest publishedAt first
//   no-serve       optional (--max-noserve-rate): a miner whose share of opened-but-never-served channels (unserved / (served + unserved), from the
//                  offer row's on-chain reliability counters or a --noserve-stats file) is above the limit is dropped, or with --noserve-action last
//                  sorted behind everyone else (--noserve-action rank drops nobody and also orders each group by rate); a miner with fewer than --min-channels channels is "unknown" and sorts behind the known-good ones
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { countsFromReliability, loadStats, noServeInfo, noServeTier } from "./noserve.mjs";

export const DIRECTORY_URL = "https://flopmesh.com/api/miners?all=1";
export const OFFERS_URL = "https://mailbox.testnet.flop.network/api/session-offers";
export const ONE_FLOP = 10n ** 18n;
export const DEFAULTS = Object.freeze({ escrow: "0.5", maxEscrow: "1", minOffer: "0.425", minExpiryBlocks: 60, minSettled: 1000, minDurationSec: 600, excludePattern: "flopmesh", exclude: Object.freeze([]), maxNoserveRate: null, minChannels: 20, noserveAction: "exclude" });

/** "0.425" -> plancks. Accepts a number or a decimal string with up to 18 decimals. */
export function toWei(x) {
  const t = typeof x === "number" ? String(x) : String(x ?? "").trim();
  if (!/^\d+(\.\d{1,18})?$/.test(t)) throw new Error("invalid FLOP amount: " + t);
  const [w, f = ""] = t.split(".");
  return BigInt(w) * ONE_FLOP + BigInt(f.padEnd(18, "0"));
}
/** plancks -> "0.480000" (6 decimals, truncated). */
export function fromWei(raw) {
  const v = BigInt(raw);
  return (v / ONE_FLOP).toString() + "." + (v % ONE_FLOP).toString().padStart(18, "0").slice(0, 6);
}

/** Merge user options over DEFAULTS and validate them. Returns a normalised options object (wei amounts included). */
export function normalizeOptions(opts = {}) {
  const m = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined && v !== null)) };
  const nonNeg = (name, v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error("invalid " + name + ": " + v); return n; };
  const o = {
    escrow: String(m.escrow), maxEscrow: String(m.maxEscrow), minOffer: String(m.minOffer),
    minExpiryBlocks: nonNeg("minExpiryBlocks", m.minExpiryBlocks), minSettled: nonNeg("minSettled", m.minSettled), minDurationSec: nonNeg("minDurationSec", m.minDurationSec),
    excludePattern: m.excludePattern == null ? "" : String(m.excludePattern),
    exclude: [...new Set((Array.isArray(m.exclude) ? m.exclude : String(m.exclude || "").split(",")).map((s) => String(s).trim()).filter(Boolean))],
    maxNoserveRate: m.maxNoserveRate == null ? null : String(m.maxNoserveRate).trim() === "" ? NaN : Number(m.maxNoserveRate), minChannels: nonNeg("minChannels", m.minChannels), noserveAction: String(m.noserveAction),
    noserveStats: m.noserveStats instanceof Map ? m.noserveStats : null,
  };
  if (o.maxNoserveRate != null && !(Number.isFinite(o.maxNoserveRate) && o.maxNoserveRate >= 0 && o.maxNoserveRate <= 1)) throw new Error("invalid maxNoserveRate (need 0..1): " + m.maxNoserveRate);
  if (!Number.isInteger(o.minChannels)) throw new Error("invalid minChannels: " + m.minChannels);
  if (!["exclude", "last", "rank"].includes(o.noserveAction)) throw new Error("invalid noserveAction (exclude, last or rank): " + o.noserveAction);
  o.escrowWei = toWei(o.escrow); o.maxEscrowWei = toWei(o.maxEscrow); o.minOfferWei = toWei(o.minOffer);
  o.excludeRe = o.excludePattern ? new RegExp(o.excludePattern, "i") : null; // empty pattern = no pattern exclusion (an empty RegExp would match everything)
  return o;
}
const hits = (re, v) => !!re && re.test(String(v == null ? "" : v));

/**
 * Split a public miner directory into lanes you could route to. pinned = miners you already vetted (they are kept as they are).
 * Returns { added[], dropped{ flopmesh (matched the exclude pattern), notReady, noEndpointOrModel, skippedPinnedOrExcluded }, listed }.
 */
export function classifyDirectory(directory, pinned = [], opts = {}) {
  const o = normalizeOptions(opts);
  const have = new Set(pinned.map((c) => c.miner));
  const skip = new Set(o.exclude);
  const added = []; let listed = 0;
  const dropped = { flopmesh: 0, notReady: 0, noEndpointOrModel: 0, skippedPinnedOrExcluded: 0 };
  for (const m of directory || []) {
    listed++;
    if (have.has(m.miner) || skip.has(m.miner)) { dropped.skippedPinnedOrExcluded++; continue; }
    if (hits(o.excludeRe, m.operator) || hits(o.excludeRe, m.name) || hits(o.excludeRe, m.endpoint)) { dropped.flopmesh++; continue; } // key name kept from the 0.5.x runner summaries
    if (m.ready !== true || m.gasPaused) { dropped.notReady++; continue; }
    if (!/^https:\/\//.test(String(m.endpoint || "")) || !m.model) { dropped.noEndpointOrModel++; continue; }
    added.push({ miner: m.miner, operator: m.operator, name: m.name, endpoint: m.endpoint, model: m.model, fromDirectory: true });
  }
  return { added, dropped, listed };
}

const venueUrl = (v) => (v ? (v.endpoint || v.url || (typeof v === "string" ? v : null)) : null);

/**
 * Filter and rank offer rows. Row shape (as the public indexer returns it): { miner, offer:{minEscrow, expiry, maxDuration, nonce, modelHash}, publishedAt, venue, onChainFacts:{reliability:{settledCount}} }.
 * Input: { pinned[], directory[] (raw directory entries), rows[], head (best block number), opts }.
 * Returns { valid[] (ranked rows), lanes[] (one per miner, ranked), directory{listed,added,dropped}, rowsFetched, validCount, laneCount, routableLaneCount, rejected{...} }.
 */
export function selectOffers({ pinned = [], directory = [], rows = [], head, opts = {} }) {
  if (!Number.isFinite(Number(head))) throw new Error("head (current block number) is required");
  const o = normalizeOptions(opts);
  const cls = classifyDirectory(directory, pinned, o);
  const cand = [...pinned, ...cls.added];
  const byMiner = new Map(cand.map((c) => [c.miner, c]));
  const excl = new Set(o.exclude);
  const seen = new Set(); const uniq = []; let rowsExcluded = 0;
  for (const r of rows) {
    if (!r || !r.offer) continue;
    if (excl.has(r.miner)) { rowsExcluded++; continue; }
    const k = r.miner + ":" + r.offer.nonce; if (r.offer.nonce != null) { if (seen.has(k)) continue; seen.add(k); }
    uniq.push(r);
  }
  const rejected = { independence: 0, settledFloor: 0, belowMinOffer: 0, aboveEscrow: 0, aboveMaxEscrow: 0, shortDuration: 0, expiresTooSoon: 0, unknownMinerNoVenue: 0, noServe: 0 };
  const nsOn = o.maxNoserveRate != null; const nsInfo = new Map(); // miner -> { info, tier, source }
  const nsRankCmp = (x, y) => (x.known && y.known ? x.rateExact - y.rateExact : 0); // "rank": within a tier, the lower no-serve rate first
  const nsFor = (r) => {
    let e = nsInfo.get(r.miner);
    if (!e) {
      const fromStats = o.noserveStats ? o.noserveStats.get(r.miner) : null; const rel = (r.onChainFacts && r.onChainFacts.reliability) || null;
      const counts = fromStats || countsFromReliability(rel); const info = noServeInfo(counts, o.minChannels);
      e = { info, source: fromStats ? "stats-file" : counts ? "offer-reliability" : "none", tier: nsOn ? noServeTier(info, o.maxNoserveRate) : 0 };
      nsInfo.set(r.miner, e);
    }
    return e;
  };
  const valid = uniq.filter((r) => {
    const me = BigInt(r.offer.minEscrow); const exp = Number(r.offer.expiry); const cx = byMiner.get(r.miner);
    if (hits(o.excludeRe, JSON.stringify(r.venue || "")) || hits(o.excludeRe, (cx || {}).operator)) { rejected.independence++; return false; }
    const rel = (r.onChainFacts && r.onChainFacts.reliability) || {};
    if (cx && cx.fromDirectory && !(Number(rel.settledCount || 0) >= o.minSettled)) { rejected.settledFloor++; return false; }
    if (me < o.minOfferWei) { rejected.belowMinOffer++; return false; }
    if (me > o.escrowWei) { rejected.aboveEscrow++; return false; }
    if (me > o.maxEscrowWei) { rejected.aboveMaxEscrow++; return false; }
    if (!(Number(r.offer.maxDuration) >= o.minDurationSec)) { rejected.shortDuration++; return false; }
    if (!(exp > Number(head) + o.minExpiryBlocks)) { rejected.expiresTooSoon++; return false; }
    if (!(cx || r.venue)) { rejected.unknownMinerNoVenue++; return false; }
    if (nsOn && o.noserveAction === "exclude" && nsFor(r).tier === 2) { rejected.noServe++; return false; }
    return true;
  }).sort((a, b) => (nsOn ? nsFor(a).tier - nsFor(b).tier : 0) || (nsOn && o.noserveAction === "rank" ? nsRankCmp(nsFor(a).info, nsFor(b).info) : 0) || (Number(!!(byMiner.get(a.miner) || {}).fromDirectory) - Number(!!(byMiner.get(b.miner) || {}).fromDirectory)) || (b.publishedAt - a.publishedAt));
  const lanes = []; const laneIdx = new Map();
  for (const r of valid) {
    const cx = byMiner.get(r.miner);
    let ln = laneIdx.get(r.miner);
    if (!ln) {
      const rel = (r.onChainFacts && r.onChainFacts.reliability) || {};
      ln = { miner: r.miner, name: cx ? cx.name : null, operator: cx ? cx.operator : null, endpoint: cx ? cx.endpoint : venueUrl(r.venue), model: cx ? cx.model : null,
        source: !cx ? "indexer-extra" : cx.fromDirectory ? "directory" : "pinned", routable: !!(cx && cx.endpoint && cx.model),
        settledCount: rel.settledCount == null ? null : Number(rel.settledCount), offers: 0,
        ...(nsOn || o.noserveStats ? { noserve: noserveField(nsFor(r), nsOn) } : {}),
        best: { minEscrowFlop: fromWei(r.offer.minEscrow), expiry: Number(r.offer.expiry), blocksToExpiry: Number(r.offer.expiry) - Number(head), publishedAt: r.publishedAt, modelHash: r.offer.modelHash || null } };
      laneIdx.set(r.miner, ln); lanes.push(ln);
    }
    ln.offers++;
  }
  let noserve;
  if (nsOn) {
    const seen = new Set(valid.map((r) => r.miner)); const dropped = [];
    for (const r of uniq) if (!seen.has(r.miner) && nsInfo.has(r.miner) && nsInfo.get(r.miner).tier === 2 && o.noserveAction === "exclude" && !dropped.some((d) => d.miner === r.miner)) dropped.push({ miner: r.miner, name: (byMiner.get(r.miner) || {}).name || null, ...pubInfo(nsInfo.get(r.miner)) });
    dropped.sort((a, b) => (b.rate - a.rate) || (b.channels - a.channels) || (a.miner < b.miner ? -1 : 1));
    const cnt = { good: 0, unknown: 0, over: 0 }; for (const l of lanes) cnt[["good", "unknown", "over"][l.noserve.tier]]++;
    noserve = { active: true, action: o.noserveAction, maxRate: o.maxNoserveRate, minChannels: o.minChannels, statsFile: !!o.noserveStats, lanes: cnt, excludedMiners: dropped, excludedCount: dropped.length };
  }
  return { head: Number(head), ...(noserve ? { noserve } : {}), options: publicOptions(o), directory: { listed: cls.listed, added: cls.added.length, dropped: cls.dropped }, rowsFetched: rows.length, rowsExcluded, rowsUnique: uniq.length, validCount: valid.length, laneCount: lanes.length, routableLaneCount: lanes.filter((l) => l.routable).length, rejected, lanes, valid };
}
function publicOptions(o) { return { escrow: o.escrow, maxEscrow: o.maxEscrow, minOffer: o.minOffer, minExpiryBlocks: o.minExpiryBlocks, minSettled: o.minSettled, minDurationSec: o.minDurationSec, excludePattern: o.excludePattern, exclude: o.exclude.length, ...(o.maxNoserveRate != null ? { maxNoserveRate: o.maxNoserveRate, minChannels: o.minChannels, noserveAction: o.noserveAction } : {}) }; }
const pubInfo = (e) => ({ served: e.info.served, unserved: e.info.unserved, channels: e.info.channels, rate: e.info.rate, source: e.source });
const noserveField = (e, on) => ({ ...pubInfo(e), status: !e.info.known ? "unknown" : !on ? "known" : e.tier === 2 ? "over" : "good", tier: e.tier });

/** Accept either the API envelope ({data:[...]}) or a bare array. */
export const unwrap = (j) => (Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : []));

/** Flatten indexer pages into rows (one row per offer) in the shape selectOffers expects. */
export function rowsFromIndexer(data) {
  return unwrap(data).map((d) => (d && d.offer ? { miner: d.miner || d.offer.miner, offer: d.offer, publishedAt: d.publishedAt, venue: d.venue, venueVerified: d.venueVerified, onChainFacts: d.onChainFacts } : null)).filter(Boolean);
}

/** GET-only JSON fetch with retries. fetchImpl is injectable; a non-GET method is refused. */
export async function getJson(url, { fetchImpl = globalThis.fetch, retries = 3, timeoutMs = 20000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try { const r = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }); if (r.ok) return await r.json(); last = "HTTP " + r.status; } catch (e) { last = String((e && e.message) || e).slice(0, 80); }
    if (i < retries) await sleep(1500 * (i + 1));
  }
  throw new Error("GET " + url.replace(/\?.*/, "") + ": " + last);
}

/** Live read: directory + every indexer page (3 at a time). Plain GETs only. Returns { directory[], rows[], head }. */
export async function fetchLive({ fetchImpl = globalThis.fetch, directoryUrl = DIRECTORY_URL, offersUrl = OFFERS_URL, pinned = [], pageSize = 100, retries = 3, sleep } = {}) {
  const g = (u) => getJson(u, { fetchImpl, retries, ...(sleep ? { sleep } : {}) });
  const dj = await g(directoryUrl);
  const first = await g(offersUrl + "?limit=" + pageSize + "&offset=0");
  const total = Number((first.pagination || {}).total || 0); const pages = [first.data || []]; const offs = [];
  for (let off = pageSize; off < total; off += pageSize) offs.push(off);
  let next = 0; let pageErrors = 0;
  await Promise.all(Array.from({ length: 3 }, async () => { while (next < offs.length) { const off = offs[next++]; try { pages.push((await g(offersUrl + "?limit=" + pageSize + "&offset=" + off)).data || []); } catch { pageErrors++; } } }));
  const rows = rowsFromIndexer(pages.flat());
  for (const p of pinned) { try { rows.push(...rowsFromIndexer((await g(offersUrl + "?miner=" + encodeURIComponent(p.miner) + "&limit=50")).data)); } catch { pageErrors++; } }
  return { directory: unwrap(dj), rows, head: dj && Number(dj.head), indexerTotal: total, pageErrors };
}

export const LANES_USAGE = `usage: flop-lanes [--live | --directory-file <json> --offers-file <json>] [options]

  --live                     read the public directory and indexer with GET requests (no key, no signing, no POST)
  --directory-file <path>    miner directory JSON (the flopmesh.com /api/miners?all=1 shape {data:[...],head} or a bare array)
  --offers-file <path>       session offers JSON (indexer shape {data:[...]} or a bare array of {miner,offer,publishedAt,venue,onChainFacts})
  --pinned-file <path>       optional JSON list of miners you vetted: [{miner,name,operator,endpoint,model}] (exempt from --min-settled; also read as {topCandidates:[...]})
  --head <N>                 current block number (default: the "head" field of the directory file, which can lag the chain)
  --escrow <FLOP>            session escrow, upper bound of an acceptable minEscrow (default 0.5)
  --max-escrow <FLOP>        hard upper bound (default 1.0)
  --min-offer <FLOP>         lower bound of an acceptable minEscrow (default 0.425)
  --min-expiry-blocks <N>    offer must expire more than N blocks after head (default 60; Testnet blocks take about 2 s)
  --min-settled <N>          directory miners need settledCount >= N (default 1000)
  --exclude <ss58,...>       miner ids that must never be a lane (your own, the operator you are trying to stay independent of, ...)
  --exclude-pattern <regex>  case-insensitive; matches operator/name/endpoint/venue (default "flopmesh"; pass "" to disable)
  --max-noserve-rate <0..1>  drop miners whose share of opened-but-never-served channels is above this (e.g. 0.2); unset = filter off
  --min-channels <N>         channels (served + unserved) needed before a rate counts; fewer = "unknown", kept but ranked below known-good miners (default 20)
  --noserve-stats <path>     stats JSON from flop-noserve (a recent window); default: the on-chain reliability counters in each offer row
  --noserve-action <a>       exclude (default) drops over-limit miners; last keeps them and ranks them after everyone else;
                             rank drops nobody and, inside each group, puts the lower no-serve rate first (use it when every lane is over the limit)
  --limit <N>                print at most N lanes (default all)
  --summary                  print counts only
  --help

stdout: one JSON object { head, noserve (only with --max-noserve-rate), options, directory, rowsFetched, validCount, laneCount, routableLaneCount, rejected, lanes[] }.
exit codes: 0 at least one lane, 10 no lane, 2 error. Read-only.`;

export function parseLanesArgs(argv) {
  const o = { live: false, directoryFile: null, offersFile: null, pinnedFile: null, noserveStatsFile: null, head: null, limit: null, summary: false, help: false, opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--live") o.live = true;
    else if (a === "--directory-file") o.directoryFile = next();
    else if (a === "--offers-file") o.offersFile = next();
    else if (a === "--pinned-file") o.pinnedFile = next();
    else if (a === "--head") { o.head = Number(next()); if (!Number.isFinite(o.head)) throw new Error("invalid --head"); }
    else if (a === "--escrow") o.opts.escrow = next();
    else if (a === "--max-escrow") o.opts.maxEscrow = next();
    else if (a === "--min-offer") o.opts.minOffer = next();
    else if (a === "--min-expiry-blocks") o.opts.minExpiryBlocks = Number(next());
    else if (a === "--min-settled") o.opts.minSettled = Number(next());
    else if (a === "--max-noserve-rate") o.opts.maxNoserveRate = next();
    else if (a === "--min-channels") o.opts.minChannels = Number(next());
    else if (a === "--noserve-stats") o.noserveStatsFile = next();
    else if (a === "--noserve-action") o.opts.noserveAction = next();
    else if (a === "--exclude") o.opts.exclude = next();
    else if (a === "--exclude-pattern") o.opts.excludePattern = next();
    else if (a === "--limit") { o.limit = Number(next()); if (!Number.isInteger(o.limit) || o.limit < 0) throw new Error("invalid --limit"); }
    else if (a === "--summary") o.summary = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error("unknown argument " + a);
  }
  if (o.help) return o;
  if (o.live && (o.directoryFile || o.offersFile)) throw new Error("--live and --directory-file/--offers-file are exclusive");
  if (!o.live && !(o.directoryFile && o.offersFile)) throw new Error("need --live or both --directory-file and --offers-file");
  normalizeOptions(o.opts); // validate early
  return o;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const pinnedFrom = (j) => (Array.isArray(j) ? j : (j && (j.topCandidates || j.pinned || j.data)) || []);

export async function runLanes(argv, { fetchImpl = globalThis.fetch, log = (s) => console.log(s) } = {}) {
  const o = parseLanesArgs(argv);
  if (o.help) { log(LANES_USAGE); return 0; }
  const pinned = o.pinnedFile ? pinnedFrom(readJson(o.pinnedFile)) : [];
  let directory; let rows; let head = o.head; let extra = {};
  if (o.live) {
    const live = await fetchLive({ fetchImpl, pinned });
    directory = live.directory; rows = live.rows; if (head == null) head = live.head; extra = { indexerTotal: live.indexerTotal, pageErrors: live.pageErrors, headSource: o.head != null ? "--head" : "directory.head (may lag the chain)" };
  } else {
    const dj = readJson(o.directoryFile); directory = unwrap(dj); rows = rowsFromIndexer(readJson(o.offersFile));
    if (head == null && dj && Number.isFinite(Number(dj.head))) head = Number(dj.head);
  }
  if (head == null || !Number.isFinite(head)) throw new Error("no head block: pass --head <N>");
  const opts = o.noserveStatsFile ? { ...o.opts, noserveStats: loadStats(readJson(o.noserveStatsFile)) } : o.opts;
  const res = selectOffers({ pinned, directory, rows, head, opts });
  const out = { ...res, ...extra, read_only: true }; delete out.valid;
  if (o.summary) delete out.lanes; else if (o.limit != null) out.lanes = out.lanes.slice(0, o.limit);
  log(JSON.stringify(out));
  return res.laneCount > 0 ? 0 : 10;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLanes(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
    console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 200), read_only: true }));
    process.exitCode = 2;
  });
}
