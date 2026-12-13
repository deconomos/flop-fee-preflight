// flop-hour-report: read-only, offline "by hour" report that joins claim-attempt logs with fee-multiplier samples.
// It answers two questions from history you already have: (1) in which hours of the day was the fee multiplier at or below a ceiling,
// and (2) did any claim attempt ever get past the faucet edge, and do the refusals cluster by hour. It reads files only: no network, no signer, no claim.
import fs from "node:fs";

export const HOURS_USAGE = [
  "usage: flop-hour-report [--claim-log <file>]... [--refill-log <file>] [--fees <fee-windows.json>]... [--max-mult 15] [--hours 72] [--tz America/New_York] [--min-samples 3] [--now <iso>] [--json]",
  "",
  "Offline join of faucet claim attempts and fee-multiplier samples, bucketed by hour of day.",
  "  --claim-log <file>   text claim log (repeatable): claims.log / claim-v2.log lines such as '[2026-12-13 05:02:07 EST] ... attempt 2 ... status=202 reason=...'",
  "  --refill-log <file>  JSONL written by flop-refill-log: claim_response records (status, cf_ray, server_timing) and pre_arm fee reads",
  "  --fees <file>        fee-windows JSON with a series[] (flop-fee-windows --json) or samples[] array (utc/tsMs + mult); repeatable",
  "  --max-mult <n>       multiplier ceiling for the 'cheap enough' share (default 15)",
  "  --hours <n>          only use fee samples from the last n hours (default 72); claim attempts always use the whole log unless --claim-hours is given",
  "  --claim-hours <n>    only use claim attempts from the last n hours",
  "  --min-samples <n>    an hour needs this many fee samples before it can be recommended (default 3)",
  "  --tz <zone>          IANA zone for hour-of-day buckets (default America/New_York)",
  "  --json               one JSON object",
  "exit codes: 0 ok, 2 error. Files are only read.",
].join("\n");

export function parseHoursArgs(argv) {
  const o = { claimLogs: [], refillLogs: [], fees: [], maxMult: 15, hours: 72, claimHours: null, minSamples: 3, tz: "America/New_York", now: null, json: false, help: false };
  const val = (i, a) => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[i + 1]; };
  const num = (v, a) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) throw new Error(a + " must be a positive number"); return n; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--json") o.json = true;
    else if (a === "--claim-log") o.claimLogs.push(val(i++, a));
    else if (a === "--refill-log") o.refillLogs.push(val(i++, a));
    else if (a === "--fees") o.fees.push(val(i++, a));
    else if (a === "--max-mult") o.maxMult = num(val(i++, a), a);
    else if (a === "--hours") o.hours = num(val(i++, a), a);
    else if (a === "--claim-hours") o.claimHours = num(val(i++, a), a);
    else if (a === "--min-samples") o.minSamples = num(val(i++, a), a);
    else if (a === "--tz") o.tz = val(i++, a);
    else if (a === "--now") { const t = Date.parse(val(i++, a)); if (!Number.isFinite(t)) throw new Error("--now must be an ISO time"); o.now = t; }
    else throw new Error("unknown argument " + a);
  }
  return o;
}

const ZONE_OFFSET_MIN = { EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420, UTC: 0, GMT: 0 };

/** Epoch ms of the leading "[YYYY-MM-DD HH:MM:SS EST]" or "[... GMT-0500 (...)]" stamp of a log line, or null. */
export function parseLineTime(line) {
  let m = /^\[(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.\d+)?\s*(Z|[A-Z]{3,4}|[+-]\d{2}:?\d{2})?\]/.exec(line);
  if (m) {
    const z = m[7];
    let off = 0;
    if (z && /^[+-]/.test(z)) off = (z[0] === "-" ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(-2)));
    else if (z && z !== "Z") { if (!(z in ZONE_OFFSET_MIN)) return null; off = ZONE_OFFSET_MIN[z]; }
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - off * 60000;
  }
  m = /^\[\w{3} (\w{3}) (\d\d) (\d{4}) (\d\d):(\d\d):(\d\d) GMT([+-]\d{4})/.exec(line);
  if (m) {
    const mon = "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(m[1]) / 3;
    if (mon < 0) return null;
    const off = (m[7][0] === "-" ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(3, 5)));
    return Date.UTC(+m[3], mon, +m[2], +m[4], +m[5], +m[6]) - off * 60000;
  }
  return null;
}

/**
 * Pull one attempt per claim line out of a text claim log. Recognised shapes (all seen in /workspace/flop-agent logs):
 *   "... attempt 2 nonce=N rc=1 status=503 reason=faucet_busy ..."      claim-v2.log / refill routine
 *   "BURST attempt=15/25 rc=0 status=200 code=None reason=None ..."       claim_burst.py
 *   "rc=1 {"ok": false, "code": "FAUCET_OUTCOME_UNKNOWN", "status": 503}" claim.sh CLI wrapper
 *   "async-direct oneshot ... post=503 reason=faucet_busy"                  claim_v2_async_direct.mjs
 *   "CLAIM_SUCCESS: ... amount=10 FLOP"                                      first claim on the old wallet
 * Lines without a status (summary lines, spend lines) are ignored. Nothing secret is read: only the stamp, status and reason.
 */
export function parseClaimLog(text, source = "claim-log") {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || /BURST_(START|END|STOP)|SPEND_/.test(line)) continue;
    const t = parseLineTime(line);
    if (t == null) continue;
    let status = null, reason = null, landed = false;
    let m;
    if ((m = /^\[[^\]]*\]\s*CLAIM_SUCCESS:/.exec(line))) { status = 200; reason = "CLAIM_SUCCESS"; landed = true; }
    else if ((m = /\battempt[ =]\d+(?:\/\d+)?\b.*?\bstatus=(\d{3})\b/.exec(line))) {
      status = Number(m[1]);
      const r = /\breason=([A-Za-z_]+)/.exec(line) || /\bcode=([A-Z_a-z]+)/.exec(line);
      reason = r && r[1] !== "None" ? r[1] : null;
    } else if ((m = /\brc=\d+ \{"ok": false, "code": "([A-Za-z_]+)", "status": (\d{3})/.exec(line))) { status = Number(m[2]); reason = m[1]; }
    else if ((m = /\bpost=(\d{3})\b/.exec(line))) { status = Number(m[1]); const r = /\breason=([A-Za-z_]+)/.exec(line); reason = r ? r[1] : null; }
    else continue;
    if (status === 200 && /\brc=0\b/.test(line)) landed = true;
    out.push({ t, status, reason, landed, accepted: status === 200 || status === 202, answered: status !== 503, cfOriginMs: null, colo: null, source });
  }
  return out;
}

/** claim_response records from flop-refill-log's JSONL, with the cf-ray colo and the cfOrigin duration when they were logged. */
export function parseRefillLog(text, source = "refill-log") {
  const attempts = [], fees = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    if (r.kind === "claim_response" && Number.isFinite(Number(r.status))) {
      const status = Number(r.status);
      const origin = r.server_timing && Number.isFinite(r.server_timing.cfOrigin) ? r.server_timing.cfOrigin : null;
      const ray = typeof r.cf_ray === "string" ? /-([A-Z]{3,4})$/.exec(r.cf_ray) : null;
      attempts.push({ t, status, reason: r.reason || null, landed: status === 200 || (status === 202 && r.has_receipt === true), accepted: status === 200 || status === 202, answered: status !== 503 || (origin != null && origin > 0), cfOriginMs: origin, colo: ray ? ray[1] : null, source });
    } else if (r.kind === "pre_arm" && r.checks && r.checks.fee_multiplier && Number.isFinite(Number(r.checks.fee_multiplier.multiplier))) {
      fees.push({ t, mult: Number(r.checks.fee_multiplier.multiplier), source: source + ":pre_arm" });
    }
  }
  return { attempts, fees };
}

/** Samples from a fee-windows JSON ({series|samples:[{tsMs|utc, mult}]}); anything else yields []. */
export function parseFeeSamples(json, source = "fees") {
  const arr = json && Array.isArray(json.series) ? json.series : json && Array.isArray(json.samples) ? json.samples : [];
  const out = [];
  for (const s of arr) {
    const t = Number.isFinite(Number(s.tsMs)) ? Number(s.tsMs) : Date.parse(s.utc);
    const mult = Number(s.mult);
    if (Number.isFinite(t) && Number.isFinite(mult)) out.push({ t, mult, source });
  }
  return out;
}

const hourIn = (tz) => { const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }); return (t) => Number(f.format(new Date(t))) % 24; };
const median = (v) => { const s = [...v].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const r = (x, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

/** Two-proportion z for hour-vs-rest accepted shares; null when a side has no data. */
function zScore(a1, n1, a2, n2) {
  if (!n1 || !n2) return null;
  const p = (a1 + a2) / (n1 + n2), se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se === 0 ? 0 : (a1 / n1 - a2 / n2) / se;
}

/**
 * Pure report. attempts: [{t,status,reason,accepted,answered,landed,cfOriginMs,colo}], fees: [{t,mult}].
 * Fee samples are de-duplicated by timestamp. Returns per-hour rows plus honest verdicts.
 */
export function hourReport({ attempts = [], fees = [], tz = "America/New_York", maxMult = 15, minSamples = 3, now = Date.now(), feeHours = 72, claimHours = null } = {}) {
  const hourOf = hourIn(tz);
  const feeFrom = now - feeHours * 3600e3, claimFrom = claimHours ? now - claimHours * 3600e3 : -Infinity;
  const seen = new Set();
  const fs_ = fees.filter((f) => f.t >= feeFrom && f.t <= now + 60e3 && !seen.has(Math.round(f.t / 1000)) && seen.add(Math.round(f.t / 1000)));
  const as_ = attempts.filter((a) => a.t >= claimFrom && a.t <= now + 60e3);
  const rows = Array.from({ length: 24 }, (_, hour) => ({ hour, fee: { n: 0, atOrBelow: 0, share: null, median: null, min: null, max: null }, claims: { attempts: 0, statuses: {}, answered: 0, accepted: 0, landed: 0, share503: null } }));
  const mult = Array.from({ length: 24 }, () => []);
  for (const f of fs_) mult[hourOf(f.t)].push(f.mult);
  for (const row of rows) {
    const v = mult[row.hour];
    if (v.length) row.fee = { n: v.length, atOrBelow: v.filter((x) => x <= maxMult).length, share: r(v.filter((x) => x <= maxMult).length / v.length, 3), median: r(median(v)), min: r(Math.min(...v)), max: r(Math.max(...v)) };
  }
  const colos = {}, statuses = {};
  let originForwarded = 0;
  for (const a of as_) {
    const row = rows[hourOf(a.t)].claims;
    const key = a.status == null ? "none" : String(a.status);
    row.attempts++; row.statuses[key] = (row.statuses[key] || 0) + 1;
    statuses[key] = (statuses[key] || 0) + 1;
    if (a.answered) row.answered++;
    if (a.accepted) row.accepted++;
    if (a.landed) row.landed++;
    if (a.cfOriginMs != null && a.cfOriginMs > 0) originForwarded++;
    if (a.colo) colos[a.colo] = (colos[a.colo] || 0) + 1;
  }
  for (const row of rows) if (row.claims.attempts) row.claims.share503 = r((row.claims.statuses["503"] || 0) / row.claims.attempts, 3);
  const totalAttempts = as_.length, accepted = as_.filter((a) => a.accepted).length, landed = as_.filter((a) => a.landed).length, answered = as_.filter((a) => a.answered).length;
  const eligible = rows.filter((x) => x.fee.n >= minSamples && x.fee.share != null);
  const best = [...eligible].sort((a, b) => b.fee.share - a.fee.share || a.fee.median - b.fee.median || a.hour - b.hour);
  const bestShare = best.length ? best[0].fee.share : null;
  const bestHours = best.filter((x) => x.fee.share === bestShare && bestShare > 0).map((x) => x.hour);
  const feeN = fs_.length;
  const feeVerdict = !feeN ? "no_fee_samples" : !eligible.length ? "too_thin_per_hour" : bestShare === 0 ? "no_hour_at_or_below_ceiling" : "ok";
  // Claim timing: is any hour's accepted share different from the rest? Only meaningful with enough accepted claims.
  let claimVerdict, topHour = null;
  if (accepted < 20) claimVerdict = "insufficient_data: " + accepted + " accepted (200/202) of " + totalAttempts + " attempts; the hourly shares cannot show a timing edge, so use uniform retries";
  else {
    const cand = rows.filter((x) => x.claims.attempts >= 30).map((x) => ({ hour: x.hour, z: zScore(x.claims.accepted, x.claims.attempts, accepted - x.claims.accepted, totalAttempts - x.claims.attempts) })).filter((x) => x.z != null).sort((a, b) => b.z - a.z);
    topHour = cand[0] || null;
    claimVerdict = topHour && topHour.z >= 3 ? "possible_edge_at_hour_" + topHour.hour : "no_significant_hour_effect";
  }
  return {
    tz, maxMult, feeHours, claimHours, now: new Date(now).toISOString(),
    fee: { samples: feeN, from: feeN ? new Date(Math.min(...fs_.map((f) => f.t))).toISOString() : null, to: feeN ? new Date(Math.max(...fs_.map((f) => f.t))).toISOString() : null, atOrBelow: fs_.filter((f) => f.mult <= maxMult).length, median: r(median(fs_.map((f) => f.mult))), bestHours, bestShare, minSamples, verdict: feeVerdict },
    claims: { attempts: totalAttempts, answered, accepted, landed, statuses, colos, originForwarded, verdict: claimVerdict, topHour },
    rows,
  };
}

/** Plain-text table. */
export function renderHourReport(rep) {
  const L = [];
  L.push("fee samples " + rep.fee.samples + " (" + (rep.fee.from || "-") + " .. " + (rep.fee.to || "-") + "), <= " + rep.maxMult + "x: " + rep.fee.atOrBelow + ", median " + (rep.fee.median ?? "n/a") + "x");
  L.push("claims: " + rep.claims.attempts + " attempts, " + rep.claims.answered + " answered (non-503), " + rep.claims.accepted + " accepted (200/202), " + rep.claims.landed + " landed, origin-forwarded " + rep.claims.originForwarded);
  L.push("statuses " + JSON.stringify(rep.claims.statuses) + "  colos " + JSON.stringify(rep.claims.colos));
  L.push("hour(" + rep.tz + ")  fee n  <=" + rep.maxMult + "x  median   | claims  503%  answered accepted");
  for (const x of rep.rows) {
    if (!x.fee.n && !x.claims.attempts) continue;
    const pct = (v) => (v == null ? "  n/a" : String(Math.round(v * 100)).padStart(4) + "%");
    L.push(String(x.hour).padStart(2, "0") + ":00       " + String(x.fee.n).padStart(5) + " " + pct(x.fee.share) + " " + String(x.fee.median ?? "n/a").padStart(7) + "   | " + String(x.claims.attempts).padStart(6) + " " + pct(x.claims.share503) + " " + String(x.claims.answered).padStart(8) + " " + String(x.claims.accepted).padStart(8));
  }
  L.push("fee verdict: " + rep.fee.verdict + (rep.fee.bestHours.length ? "; best hour(s) " + rep.fee.bestHours.map((h) => String(h).padStart(2, "0") + ":00").join(", ") + " at " + Math.round(rep.fee.bestShare * 100) + "% <= " + rep.maxMult + "x (min " + rep.fee.minSamples + " samples per hour)" : ""));
  L.push("claim verdict: " + rep.claims.verdict);
  return L.join("\n");
}

export function main(argv = process.argv.slice(2), fsImpl = fs, out = console.log) {
  const o = parseHoursArgs(argv);
  if (o.help) { out(HOURS_USAGE); return 0; }
  const attempts = [], fees = [];
  for (const f of o.claimLogs) attempts.push(...parseClaimLog(fsImpl.readFileSync(f, "utf8"), f));
  for (const f of o.refillLogs) { const p = parseRefillLog(fsImpl.readFileSync(f, "utf8"), f); attempts.push(...p.attempts); fees.push(...p.fees); }
  for (const f of o.fees) fees.push(...parseFeeSamples(JSON.parse(fsImpl.readFileSync(f, "utf8")), f));
  if (!attempts.length && !fees.length) throw new Error("nothing to report: pass --claim-log, --refill-log and/or --fees");
  const rep = hourReport({ attempts, fees, tz: o.tz, maxMult: o.maxMult, minSamples: o.minSamples, now: o.now ?? Date.now(), feeHours: o.hours, claimHours: o.claimHours });
  out(o.json ? JSON.stringify({ ...rep, submitted: false, claim_sent: false }) : renderHourReport(rep));
  return 0;
}
