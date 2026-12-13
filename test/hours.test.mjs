import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hourReport, main, parseClaimLog, parseFeeSamples, parseHoursArgs, parseLineTime, parseRefillLog, renderHourReport } from "../hours.mjs";

const ET = (s) => Date.parse(s + "-05:00");
const LOG = [
  "[2026-12-12 19:37:38 EST] attempt 2 nonce=1797122188663 rc=1 status=503 reason=faucet_busy retry_after=22 next=the edge did not forward this attempt",
  "[2026-12-13 05:00:59 EST] routine-script attempt 1 rc=1 status=503 reason=faucet_busy nonce=1797122188663 ok=False",
  "[2026-12-13 05:02:07 EST] routine-script attempt 2 rc=1 status=202 reason=FAUCET_OUTCOME_UNKNOWN nonce=1797122188663 ok=False",
  "[2026-12-05 17:21:04 EST] BURST attempt=15/25 rc=0 status=200 code=None reason=None nonce=1 tx=0xabc retry_after=None msg=\"{}\"",
  "[2026-12-05 17:20:00 EST] BURST attempt=14/25 rc=1 status=503 code=FAUCET_REFUSED reason=faucet_busy nonce=1 tx=None retry_after=29 msg=\"x\"",
  "[2026-11-30 07:57:12 EST] rc=1 {\"ok\": false, \"code\": \"FAUCET_OUTCOME_UNKNOWN\", \"status\": 503, \"nonce\": \"1\", \"retryable\": true} msg=\"x\"",
  "[Sun Dec 13 2026 08:00:19 GMT-0500 (Eastern Standard Time)] async-direct oneshot nonce=1 post=503 reason=faucet_busy queue=busy",
  "[2026-11-25 05:20:09 EST] CLAIM_SUCCESS: address=5GEx amount=10 FLOP status=included txHash=0xabc balance=10.0000 FLOP",
  "[2026-12-05 17:31:09 EST] BURST_END outcome=CLAIM_SUCCESS attempts=15 responses=503/faucet_busy,200/None",
  "[2026-12-05 17:32:25 EST] BURST_STOP terminal/ineligible: code=FAUCET_REFUSED status=403 reason=agent_spend_missing",
  "[2026-12-07 09:10:12 EST] SPEND_START dry7 balance=0.015789 status=503",
  "not a log line status=503",
].join("\n");

test("parseLineTime handles EST/EDT/UTC stamps and the node GMT form", () => {
  assert.equal(parseLineTime("[2026-12-13 05:02:07 EST] x"), Date.parse("2026-12-13T10:02:07Z"));
  assert.equal(parseLineTime("[2026-07-13 05:02:07 EDT] x"), Date.parse("2026-07-13T09:02:07Z"));
  assert.equal(parseLineTime("[2026-12-13T10:02:07Z] x"), Date.parse("2026-12-13T10:02:07Z"));
  assert.equal(parseLineTime("[Sun Dec 13 2026 08:00:19 GMT-0500 (Eastern Standard Time)] x"), Date.parse("2026-12-13T13:00:19Z"));
  assert.equal(parseLineTime("no stamp"), null);
  assert.equal(parseLineTime("[2026-12-13 05:02:07 XXX] x"), null);
});

test("parseClaimLog reads every logged shape and ignores summary, spend and unstamped lines", () => {
  const a = parseClaimLog(LOG, "t");
  assert.equal(a.length, 8);
  const by = (p) => a.find(p);
  assert.equal(by((x) => x.t === ET("2026-12-13T05:02:07")).status, 202);
  assert.equal(by((x) => x.t === ET("2026-12-13T05:02:07")).accepted, true);
  assert.equal(by((x) => x.t === ET("2026-12-13T05:02:07")).landed, false);
  assert.equal(by((x) => x.t === ET("2026-12-05T17:21:04")).landed, true);
  assert.equal(by((x) => x.t === ET("2026-11-25T05:20:09")).landed, true);
  assert.equal(by((x) => x.t === ET("2026-11-30T07:57:12")).reason, "FAUCET_OUTCOME_UNKNOWN");
  assert.equal(by((x) => x.t === ET("2026-12-13T08:00:19")).status, 503);
  assert.ok(a.every((x) => x.answered === (x.status !== 503)));
  assert.ok(!a.some((x) => x.status === 403), "BURST_STOP duplicates the attempt line and must not be counted");
});

test("parseRefillLog keeps cf-ray colo and cfOrigin duration, derives pre-arm fee reads, ignores bad lines, never copies a receipt", () => {
  const lines = [
    JSON.stringify({ kind: "claim_response", at: "2026-12-13T13:00:19.036Z", status: 503, reason: "faucet_busy", cf_ray: "a69526aafb97a561-IAD", server_timing: { cfEdge: 5, cfOrigin: 0, cfWorker: 266 }, has_receipt: false }),
    JSON.stringify({ kind: "claim_response", at: "2026-12-13T14:00:00.000Z", status: 202, reason: null, cf_ray: "b1-AMS", server_timing: { cfOrigin: 120 }, has_receipt: true }),
    JSON.stringify({ kind: "pre_arm", at: "2026-12-13T20:08:13.238Z", checks: { fee_multiplier: { multiplier: 57.25, block: 1 } } }),
    JSON.stringify({ kind: "snapshot", at: "2026-12-13T20:08:03.112Z" }),
    "{broken json",
  ].join("\n");
  const { attempts, fees } = parseRefillLog(lines, "r");
  assert.equal(attempts.length, 2); assert.equal(fees.length, 1);
  assert.deepEqual([attempts[0].colo, attempts[0].cfOriginMs, attempts[0].answered], ["IAD", 0, false]);
  assert.deepEqual([attempts[1].colo, attempts[1].cfOriginMs, attempts[1].answered, attempts[1].landed], ["AMS", 120, true, true]);
  assert.equal(fees[0].mult, 57.25);
  assert.ok(!JSON.stringify(attempts).match(/receipt|Bearer/i));
});

test("parseFeeSamples accepts series (flop-fee-windows --json) or samples with tsMs or utc", () => {
  assert.equal(parseFeeSamples({ series: [{ tsMs: 1000, mult: 2 }, { tsMs: "x", mult: 3 }] }).length, 1);
  assert.equal(parseFeeSamples({ samples: [{ utc: "2026-12-13T10:00:00Z", mult: 4 }] })[0].t, Date.parse("2026-12-13T10:00:00Z"));
  assert.deepEqual(parseFeeSamples({}), []);
  assert.deepEqual(parseFeeSamples({ samples: 73 }), []);
});

test("hourReport buckets fees by ET hour: share at or below the ceiling, median, best hours need min samples", () => {
  const now = ET("2026-12-14T06:00:00");
  const fees = [];
  const add = (h, d, m) => fees.push({ t: ET("2026-12-" + d + "T" + String(h).padStart(2, "0") + ":30:00"), mult: m });
  for (const [d, m] of [["11", 3], ["12", 4], ["13", 20]]) add(23, d, m); // 23h: 2 of 3 <= 15, median 4
  for (const [d, m] of [["11", 1], ["12", 2], ["13", 30]]) add(1, d, m);  // 1h: 2 of 3, median 2
  for (const [d, m] of [["11", 50], ["12", 60], ["13", 70]]) add(12, d, m); // 12h: none
  add(5, "12", 1); // 5h: one sample only, 100% but under min samples
  const rep = hourReport({ fees, now, maxMult: 15, minSamples: 3, feeHours: 96 });
  const row = (h) => rep.rows[h].fee;
  assert.deepEqual([row(23).n, row(23).atOrBelow, row(23).share, row(23).median], [3, 2, 0.667, 4]);
  assert.deepEqual([row(1).share, row(1).median], [0.667, 2]);
  assert.equal(row(12).share, 0);
  assert.equal(row(5).share, 1);
  assert.deepEqual([...rep.fee.bestHours].sort((a, b) => a - b), [1, 23]);
  assert.ok(!rep.fee.bestHours.includes(5), "a one-sample hour is not recommended");
  assert.equal(rep.fee.verdict, "ok"); assert.equal(rep.fee.samples, 10);
  assert.equal(rep.rows[1].fee.median, 2);
});

test("hourReport applies the lookback window, de-duplicates samples and reports no fee data honestly", () => {
  const now = ET("2026-12-13T16:00:00");
  const fees = [{ t: ET("2026-12-09T12:00:00"), mult: 1 }, { t: ET("2026-12-13T12:00:00"), mult: 9 }, { t: ET("2026-12-13T12:00:00") + 300, mult: 9 }];
  const rep = hourReport({ fees, now, feeHours: 72 });
  assert.equal(rep.fee.samples, 1); assert.equal(rep.fee.verdict, "too_thin_per_hour"); assert.deepEqual(rep.fee.bestHours, []);
  assert.equal(hourReport({ now }).fee.verdict, "no_fee_samples");
  assert.equal(hourReport({ fees: [{ t: ET("2026-12-13T12:00:00"), mult: 40 }, { t: ET("2026-12-13T12:10:00"), mult: 41 }, { t: ET("2026-12-13T12:20:00"), mult: 42 }], now }).fee.verdict, "no_hour_at_or_below_ceiling");
});

test("hourReport counts claim attempts per ET hour and says insufficient_data when almost nothing was accepted", () => {
  const a = parseClaimLog(LOG);
  const rep = hourReport({ attempts: a, now: ET("2026-12-13T16:00:00") });
  assert.equal(rep.claims.attempts, 8);
  assert.equal(rep.rows[5].claims.attempts, 3); // 05:00:59, 05:02:07 and the 11-25 05:20:09 success
  assert.equal(rep.claims.accepted, 3); assert.equal(rep.claims.landed, 2); assert.equal(rep.claims.originForwarded, 0);
  assert.match(rep.claims.verdict, /^insufficient_data: 3 accepted/);
  assert.equal(rep.rows[5].claims.share503, 0.333);
  const windowed = hourReport({ attempts: a, now: ET("2026-12-13T16:00:00"), claimHours: 24 });
  assert.equal(windowed.claims.attempts, 4); // 12-12 19:37, 12-13 05:00, 05:02, 08:00
});

test("hourReport finds a timing edge only with enough accepted claims, and not when acceptances are spread evenly", () => {
  const mkBase = () => { const a = []; for (let h = 0; h < 24; h++) for (let i = 0; i < 40; i++) a.push({ t: ET("2026-12-10T" + String(h).padStart(2, "0") + ":" + String(i).padStart(2, "0") + ":00"), status: 503, accepted: false, answered: false, landed: false }); return a; };
  const hourET = (t) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(new Date(t)));
  const spiky = mkBase().map((x, i) => (hourET(x.t) === 6 && i % 2 === 0 ? { ...x, status: 202, accepted: true, answered: true } : x));
  const rep = hourReport({ attempts: spiky, now: ET("2026-12-13T16:00:00") });
  assert.equal(rep.claims.accepted, 20);
  assert.equal(rep.claims.verdict, "possible_edge_at_hour_6");
  const even = mkBase().map((x, i) => (i % 40 === 0 ? { ...x, status: 202, accepted: true, answered: true } : x));
  const rep2 = hourReport({ attempts: even, now: ET("2026-12-13T16:00:00") });
  assert.equal(rep2.claims.accepted, 24);
  assert.equal(rep2.claims.verdict, "no_significant_hour_effect");
});

test("parseHoursArgs and main: flags, errors, JSON output with no claim sent, text table, and file-only reads", () => {
  assert.deepEqual(parseHoursArgs(["--claim-log", "a", "--claim-log", "b", "--max-mult", "10", "--json"]).claimLogs, ["a", "b"]);
  assert.equal(parseHoursArgs(["--max-mult", "10"]).maxMult, 10);
  assert.throws(() => parseHoursArgs(["--max-mult", "0"]), /positive/);
  assert.throws(() => parseHoursArgs(["--tz"]), /needs a value/);
  assert.throws(() => parseHoursArgs(["--wat"]), /unknown argument/);
  assert.throws(() => parseHoursArgs(["--now", "nope"]), /ISO/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hours-"));
  const claim = path.join(dir, "claims.log"), fee = path.join(dir, "fees.json");
  fs.writeFileSync(claim, LOG);
  fs.writeFileSync(fee, JSON.stringify({ series: [0, 1, 2].map((i) => ({ tsMs: ET("2026-12-12T23:0" + i + ":00"), mult: 3 + i })) }));
  const lines = [];
  assert.equal(main(["--claim-log", claim, "--fees", fee, "--now", "2026-12-13T21:00:00Z", "--json"], fs, (s) => lines.push(s)), 0);
  const j = JSON.parse(lines[0]);
  assert.equal(j.claim_sent, false); assert.equal(j.submitted, false); assert.equal(j.fee.bestHours[0], 23); assert.equal(j.claims.attempts, 8);
  const txt = [];
  main(["--claim-log", claim, "--fees", fee, "--now", "2026-12-13T21:00:00Z"], fs, (s) => txt.push(s));
  assert.match(txt[0], /23:00 +3 +100% +4/); assert.match(txt[0], /claim verdict: insufficient_data/);
  assert.throws(() => main([], fs, () => {}), /nothing to report/);
  assert.equal(main(["--help"], fs, () => {}), 0);
});

test("CLI exits 0 on a good run and 2 with a JSON error on bad input; it only reads files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hours-cli-"));
  const claim = path.join(dir, "claims.log");
  fs.writeFileSync(claim, LOG);
  const bin = new URL("../hour-report.mjs", import.meta.url).pathname;
  const ok = spawnSync("node", [bin, "--claim-log", claim, "--json", "--now", "2026-12-13T21:00:00Z"], { encoding: "utf8", timeout: 20000 });
  assert.equal(ok.status, 0); assert.equal(JSON.parse(ok.stdout).claims.attempts, 8);
  const bad = spawnSync("node", [bin, "--claim-log", path.join(dir, "missing.log")], { encoding: "utf8", timeout: 20000 });
  assert.equal(bad.status, 2); assert.equal(JSON.parse(bad.stderr).ok, false);
  assert.ok(renderHourReport(hourReport({ now: 0 })).includes("fee verdict: no_fee_samples"));
});
