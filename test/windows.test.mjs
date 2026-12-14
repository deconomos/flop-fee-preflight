import test from "node:test";
import assert from "node:assert/strict";
import { PLACEHOLDER_FEE_MODEL, PROFILED_FEE_MODEL } from "../fee-model.mjs";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_FEE_MODEL, analyze, bucketByHour, cheapRuns, estimateOpenFee, formatTime, hourOf, maxMultiplierThatFits,
  parseWindowsArgs, percentile, planSampleTimes, rankHours, sampleHistory, sharpestMoves, summarize, zoneLabel,
} from "../fee-windows.mjs";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, a + " != " + b);
const run = (args) => spawnSync("node", [new URL("../windows.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 20000 });
const H = 3600000;
const at = (iso) => Date.parse(iso);
// 2026-12-13 is EST (UTC-5); 2026-07-01 is EDT (UTC-4).
const mk = (iso, mult) => ({ tsMs: at(iso), mult });

test("percentile interpolates linearly and ignores input order", () => {
  assert.equal(percentile([5, 1, 3], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  close(percentile([0, 10], 0.25), 2.5);
  assert.equal(percentile([7], 0.9), 7);
  assert.equal(percentile([1, 2, 3], 0), 1);
  assert.equal(percentile([1, 2, 3], 1), 3);
});
test("percentile rejects empty input and p outside 0..1; NaN is ignored", () => {
  assert.throws(() => percentile([], 0.5), /empty/);
  assert.throws(() => percentile([1], 1.5), /0\.\.1/);
  assert.equal(percentile([NaN, 4, 2], 0.5), 3);
});
test("summarize returns n, min, quartiles, p10, median and max", () => {
  const s = summarize([10, 20, 30, 40, 50]);
  assert.deepEqual([s.n, s.min, s.p25, s.median, s.p75, s.max], [5, 10, 20, 30, 40, 50]);
  close(s.p10, 14);
});

test("estimateOpenFee is affine in the multiplier and matches the live Testnet quotes", () => {
  close(estimateOpenFee(0), DEFAULT_FEE_MODEL.a);
  close(estimateOpenFee(1), DEFAULT_FEE_MODEL.a + DEFAULT_FEE_MODEL.b);
  // 0.3.0 to 0.9.0 quotes were taken on the forceOpen placeholder; that model is kept for reproducing them
  close(estimateOpenFee(37.3, PLACEHOLDER_FEE_MODEL), 0.316, 0.001); // preflight at 37.3x quoted 0.316 FLOP
  close(estimateOpenFee(8.64, PLACEHOLDER_FEE_MODEL), 0.0736, 0.001);
  // 0.10.0: the default is the profiled open the CLI really submits (live queryInfo: 0.486163 FLOP at 41.817655x; 0.5371 at 46.2x per the 0.9.0 notes)
  assert.equal(DEFAULT_FEE_MODEL, PROFILED_FEE_MODEL);
  close(estimateOpenFee(41.817655), 0.486163, 0.0005);
  close(estimateOpenFee(46.2), 0.5371, 0.001);
  close(estimateOpenFee(10, { a: 1, b: 2 }), 21);
  assert.throws(() => estimateOpenFee(-1), /multiplier/);
});
test("maxMultiplierThatFits round-trips through estimateOpenFee", () => {
  const m = maxMultiplierThatFits({ free: 0.391225, escrow: 0.01 }); // 22.47 on the old placeholder model
  close(m, 16.37, 0.01);
  close(maxMultiplierThatFits({ free: 0.391225, escrow: 0.01 }, PLACEHOLDER_FEE_MODEL), 22.47, 0.01);
  close(0.01 + 2 * estimateOpenFee(m), 0.391225, 1e-9);
  close(maxMultiplierThatFits({ free: 10.391225, escrow: 0.5, feeSafety: 1 }), (9.891225 - DEFAULT_FEE_MODEL.a) / DEFAULT_FEE_MODEL.b, 1e-6);
});
test("maxMultiplierThatFits is 0 when escrow does not fit, or the reserve floor exceeds the room", () => {
  assert.equal(maxMultiplierThatFits({ free: 0.391225, escrow: 0.5 }), 0);
  assert.equal(maxMultiplierThatFits({ free: 1, escrow: 1 }), 0);
  assert.equal(maxMultiplierThatFits({ free: 1, escrow: 0.5, reserveFloor: 0.6 }), 0);
  assert.ok(maxMultiplierThatFits({ free: 1, escrow: 0.5, reserveFloor: 0.4 }) > 0);
  assert.equal(maxMultiplierThatFits({ free: 0.5001, escrow: 0.5 }), 0); // room smaller than the 2x base fee
});

test("hourOf buckets by local hour and follows daylight saving time", () => {
  assert.equal(hourOf(at("2026-12-13T16:00:00Z")), 11);
  assert.equal(hourOf(at("2026-12-13T16:00:00Z"), "UTC"), 16);
  assert.equal(hourOf(at("2026-12-13T05:00:00Z")), 0); // midnight EST, not "24"
  assert.equal(hourOf(at("2026-07-01T04:00:00Z")), 0); // midnight EDT
  assert.equal(hourOf(at("2026-12-13T16:30:00Z"), "Asia/Kolkata"), 22);
  assert.equal(zoneLabel(at("2026-12-13T16:00:00Z")), "EST");
  assert.equal(zoneLabel(at("2026-07-01T04:00:00Z")), "EDT");
  assert.match(formatTime(at("2026-12-13T16:05:00Z")), /Dec 13, 11:05 AM EST/);
});
test("bucketByHour groups, sorts by hour and reports min/median/max and the median open fee", () => {
  const b = bucketByHour([mk("2026-12-13T16:05:00Z", 40), mk("2026-12-12T16:35:00Z", 60), mk("2026-12-13T16:50:00Z", 50), mk("2026-12-13T06:00:00Z", 3)]);
  assert.deepEqual(b.map((x) => x.hour), [1, 11]);
  assert.deepEqual([b[1].n, b[1].min, b[1].median, b[1].max], [3, 40, 50, 60]);
  close(b[1].medianOpenFeeFlop, estimateOpenFee(50));
  assert.deepEqual(bucketByHour([]), []);
  assert.deepEqual(bucketByHour([mk("2026-12-13T16:05:00Z", 1)], "UTC").map((x) => x.hour), [16]);
});
test("rankHours picks the k cheapest and k priciest hours, ties broken by earlier hour", () => {
  const buckets = [{ hour: 3, median: 5 }, { hour: 9, median: 30 }, { hour: 14, median: 60 }, { hour: 0, median: 5 }, { hour: 20, median: 11 }];
  const r = rankHours(buckets, 2);
  assert.deepEqual(r.best.map((x) => x.hour), [0, 3]);
  assert.deepEqual(r.worst.map((x) => x.hour), [14, 9]);
  assert.equal(rankHours(buckets.slice(0, 1), 3).best.length, 1);
});
test("cheapRuns finds contiguous runs at or below the threshold (inclusive), in time order", () => {
  const s = [mk("2026-12-13T05:00:00Z", 4), mk("2026-12-13T01:00:00Z", 3), mk("2026-12-13T02:00:00Z", 5), mk("2026-12-13T03:00:00Z", 9), mk("2026-12-13T04:00:00Z", 2)];
  const r = cheapRuns(s, 5);
  assert.equal(r.length, 2);
  assert.deepEqual([r[0].startMs, r[0].endMs, r[0].n, r[0].minMult], [at("2026-12-13T01:00:00Z"), at("2026-12-13T02:00:00Z"), 2, 3]);
  assert.deepEqual([r[1].n, r[1].minMult, r[1].medianMult], [2, 2, 3]);
  assert.deepEqual(cheapRuns(s, 1), []);
});
test("sharpestMoves reports the biggest consecutive drop and rise, and null when the series never falls or rises", () => {
  const s = [mk("2026-12-13T01:00:00Z", 10), mk("2026-12-13T02:00:00Z", 40), mk("2026-12-13T03:00:00Z", 5), mk("2026-12-13T04:00:00Z", 8)];
  const m = sharpestMoves(s);
  assert.deepEqual([m.rise.fromMult, m.rise.toMult, m.rise.delta], [10, 40, 30]);
  assert.deepEqual([m.drop.fromMult, m.drop.toMult, m.drop.delta], [40, 5, -35]);
  assert.equal(sharpestMoves(s.slice(0, 2)).drop, null);
  assert.deepEqual(sharpestMoves([s[0]]), { drop: null, rise: null });
});
test("planSampleTimes is newest first and spans hours / step + 1 points", () => {
  const t = planSampleTimes(100 * H, 3, 60);
  assert.deepEqual(t, [100 * H, 99 * H, 98 * H, 97 * H]);
  assert.equal(planSampleTimes(0, 24, 15).length, 97);
  assert.equal(planSampleTimes(0, 1, 90).length, 1);
});
test("analyze summarises, ranks hours and formats times in the chosen zone; empty input throws", () => {
  const s = Array.from({ length: 24 }, (_, i) => ({ block: i, tsMs: at("2026-12-13T05:00:00Z") + i * H, mult: i < 6 ? 3 : 40 + i }));
  const r = analyze(s);
  assert.equal(r.samples, 24);
  assert.equal(r.multiplier.min, 3); assert.equal(r.multiplier.max, 63);
  assert.deepEqual(r.bestHours.map((h) => h.hour), [0, 1, 2]);
  assert.equal(r.worstHours[0].hour, 23);
  assert.equal(r.cheapRuns.length, 1); assert.match(r.cheapRuns[0].start, /Dec 13, 12:00 AM EST/);
  assert.equal(r.thresholds.cheapSamples, 6); assert.equal(r.thresholds.okSamples, 6);
  assert.deepEqual([r.min.mult, r.max.mult], [3, 63]); assert.match(r.max.at, /EST$/);
  assert.equal(analyze(s, { tz: "UTC" }).bestHours[0].hour, 5);
  assert.throws(() => analyze([]), /no samples/);
});

// A fake chain: block n has timestamp BASE + n * 2000 ms and multiplier 1 + (n % 50).
const BASE = at("2026-12-01T00:00:00Z"), HEAD = 100000;
const leHex = (v, bytes) => "0x" + Array.from({ length: bytes }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");
const fakeRpc = (pruneBelow = 0) => {
  const hashOf = (n) => "0x" + n.toString(16).padStart(64, "0");
  const api = {
    query: { timestamp: { now: { key: () => "now" } }, transactionPayment: { nextFeeMultiplier: { key: () => "mult" } } },
    rpc: {
      chain: {
        getFinalizedHead: async () => ({ toHex: () => hashOf(HEAD), n: HEAD }),
        getHeader: async () => ({ number: { toNumber: () => HEAD } }),
        getBlockHash: async (n) => ({ toHex: () => hashOf(n) }),
      },
      state: {
        getStorage: async (key, hash) => {
          const n = parseInt(hash.slice(2), 16);
          if (n < pruneBelow) throw new Error("4003: State already discarded for block");
          const hex = key === "now" ? leHex(BASE + n * 2000, 8) : leHex(BigInt(1 + (n % 50)) * 10n ** 18n, 16);
          return { isNone: false, unwrap: () => ({ toHex: () => hex }) };
        },
      },
    },
  };
  return { call: async (fn) => fn(api), stats: { retries: 0 } };
};
test("sampleHistory locates blocks by timestamp and decodes raw storage (offline, fake chain)", async () => {
  const r = await sampleHistory({ rpc: fakeRpc(), hours: 6, stepMinutes: 60, spacingMs: 0 });
  assert.equal(r.samples.length, 7);
  assert.equal(r.headBlock, HEAD); close(r.blockMs, 2000, 1e-6);
  r.samples.forEach((s, i) => { assert.equal(s.block, HEAD - i * 1800); assert.equal(s.tsMs, BASE + s.block * 2000); assert.equal(s.mult, 1 + (s.block % 50)); });
  assert.equal(r.prunedAtMs, null);
});
test("sampleHistory stops at the oldest block whose state is pruned and keeps the newer samples", async () => {
  const r = await sampleHistory({ rpc: fakeRpc(HEAD - 3 * 1800 + 1), hours: 6, stepMinutes: 60, spacingMs: 0 });
  assert.equal(r.samples.length, 3);
  assert.ok(r.prunedAtMs > 0);
});

test("parseWindowsArgs defaults to 24 h, 60 min steps, New York time and the official RPC pair", () => {
  const o = parseWindowsArgs([]);
  assert.deepEqual([o.hours, o.stepMinutes, o.tz, o.json, o.help], [24, 60, "America/New_York", false, false]);
  assert.deepEqual(o.endpoints, ["wss://testnet.flop.network", "https://testnet.flop.network"]);
});
test("parseWindowsArgs reads every flag", () => {
  const o = parseWindowsArgs(["--hours", "12", "--step-minutes", "15", "--rpc", "https://a.example,wss://b.example", "--tz", "UTC", "--json"]);
  assert.deepEqual([o.hours, o.stepMinutes, o.tz, o.json], [12, 15, "UTC", true]);
  assert.deepEqual(o.endpoints, ["https://a.example", "wss://b.example"]);
  assert.equal(parseWindowsArgs(["--help"]).help, true);
  assert.equal(parseWindowsArgs(["-h"]).help, true);
});
test("parseWindowsArgs rejects bad input before any network use", () => {
  for (const [args, re] of [
    [["--bogus"], /unknown argument/], [["--hours"], /needs a value/], [["--hours", "0"], /--hours/], [["--hours", "abc"], /--hours/],
    [["--hours", "200"], /--hours/], [["--step-minutes", "0"], /--step-minutes/], [["--hours", "1", "--step-minutes", "90"], /longer than/],
    [["--hours", "168", "--step-minutes", "1"], /too many samples/], [["--tz", "Mars/Base"], /invalid --tz/], [["--rpc", "ftp://x"], /invalid RPC endpoint/],
  ]) assert.throws(() => parseWindowsArgs(args), re, args.join(" "));
});

test("windows --help documents every flag and exits 0", () => {
  const r = run(["--help"]); assert.equal(r.status, 0);
  for (const f of ["--hours", "--step-minutes", "--rpc", "--tz", "--json", "--help"]) assert.ok(r.stdout.includes(f), f);
});
test("windows with a bad flag or timezone exits 2 with submitted:false and no network", () => {
  for (const args of [["--bogus"], ["--tz", "Mars/Base"]]) { const r = run(args); assert.equal(r.status, 2); assert.match(r.stderr, /"submitted":false/); }
});
