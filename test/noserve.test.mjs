import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildStats, countsFromReliability, entryCounts, loadStats, noServeInfo, noServeTier, parseNoserveArgs, runNoserve, statsFromRows, worst } from "../noserve.mjs";
import { normalizeOptions, parseLanesArgs, rowsFromIndexer, runLanes, selectOffers } from "../lanes.mjs";

const fx = (n) => JSON.parse(fs.readFileSync(new URL("./fixtures/noserve-" + n + ".json", import.meta.url), "utf8"));
const M = (c) => "5" + c.repeat(47);
const offers = fx("offers"); const directory = fx("directory"); const pinned = fx("pinned").topCandidates; const stats = fx("stats"); const baseline = fx("baseline");
const rows = rowsFromIndexer(offers);
const run = (opts = {}, over = {}) => selectOffers({ pinned, directory: directory.data, rows, head: 100, opts, ...over });
const ids = (r) => r.lanes.map((l) => l.miner);
const NAMES = { [M("1")]: "p1", [M("2")]: "p2", [M("3")]: "p3" };
const nm = (r) => ids(r).map((m) => NAMES[m] || m[1]);

test("countsFromReliability: served = settled, unserved = timeout + voided + force-open expired; offerOpenFailed is not counted", () => {
  const c = countsFromReliability({ settledCount: 10, timeoutCount: 3, voidedCount: 2, forceOpenExpiredCount: 1, offerOpenFailedCount: 900 });
  assert.deepEqual({ served: c.served, unserved: c.unserved }, { served: 10, unserved: 6 });
  assert.equal(countsFromReliability(null), null); assert.equal(countsFromReliability("x"), null);
  assert.deepEqual(countsFromReliability({}), { served: 0, unserved: 0, timeouts: 0, voided: 0, forceOpenExpired: 0 });
  assert.equal(countsFromReliability({ settledCount: "-4", timeoutCount: "abc" }).served, 0, "garbage and negatives count as 0");
});

test("entryCounts accepts {served,unserved} or a raw reliability object, and nothing else", () => {
  assert.deepEqual(entryCounts({ served: 5, unserved: 1, extra: 1 }), { served: 5, unserved: 1 });
  assert.deepEqual(entryCounts({ settledCount: 5, timeoutCount: 1 }), { served: 5, unserved: 1 });
  assert.equal(entryCounts({}), null); assert.equal(entryCounts(null), null); assert.equal(entryCounts({ miner: "x" }), null);
});

test("noServeInfo / noServeTier: known needs min channels; the limit itself is still good; no data is unknown", () => {
  const i = noServeInfo({ served: 80, unserved: 20 }, 100);
  assert.deepEqual([i.channels, i.rate, i.known], [100, 0.2, true]); assert.equal(noServeTier(i, 0.2), 0, "rate == limit is kept"); assert.equal(noServeTier(i, 0.19), 2);
  const few = noServeInfo({ served: 0, unserved: 99 }, 100); assert.equal(few.known, false); assert.equal(noServeTier(few, 0.1), 1, "100% unserved but too few channels = unknown, not over");
  const none = noServeInfo(null, 20); assert.deepEqual([none.channels, none.rate, none.known, noServeTier(none, 0.2)], [0, null, false, 1]);
  assert.equal(noServeInfo({ served: 0, unserved: 0 }, 0).known, false, "zero channels is never known");
  assert.equal(noServeInfo({ served: 1, unserved: 2 }, 3).rate, 0.6667);
});

test("loadStats: map file, array file and raw reliability entries; anything else throws", () => {
  assert.equal(loadStats(stats).get(M("a")).unserved, 30);
  assert.deepEqual(loadStats([{ miner: "m1", served: 2, unserved: 1 }, { miner: "m2", settledCount: 7, timeoutCount: 1 }, { miner: "m3" }]).get("m2"), { served: 7, unserved: 1 });
  assert.equal(loadStats([{ miner: "m3" }]).size, 0);
  assert.equal(loadStats({ miners: [{ miner: "m1", served: 1, unserved: 0 }] }).size, 1);
  assert.throws(() => loadStats({ nope: 1 }), /unrecognised/); assert.throws(() => loadStats(null), /unrecognised/);
});

test("statsFromRows: the newest row of a miner wins; rows without reliability are skipped", () => {
  const mk = (at, s) => ({ miner: "m1", publishedAt: at, offer: {}, onChainFacts: { reliability: { settledCount: s } } });
  const m = statsFromRows([mk(5, 1), mk(9, 7), mk(7, 3), { miner: "m2", publishedAt: 1, offer: {} }]);
  assert.equal(m.get("m1").served, 7); assert.equal(m.has("m2"), false);
  assert.equal(statsFromRows(rows).get(M("e")).unserved, 400, "fixture e: 200 timeouts + 50 voided + 150 force-open expired");
});

test("buildStats: cumulative by default, window deltas against a baseline, resets and unseen miners left out, deterministic", () => {
  const cum = buildStats({ rows, generatedAt: "T" });
  assert.equal(cum.basis, "cumulative"); assert.equal(cum.minerCount, 7); assert.deepEqual(Object.keys(cum.miners), [...Object.keys(cum.miners)].sort());
  assert.deepEqual(cum.miners[M("a")], { served: 1500, unserved: 100, timeouts: 100, voided: 0, forceOpenExpired: 0 });
  assert.deepEqual(cum.miners[M("d")], { served: 1000, unserved: 15, timeouts: 0, voided: 5, forceOpenExpired: 10 }, "d's 900 failed offer opens are ignored");
  const w = buildStats({ rows, baseline, generatedAt: "T" });
  assert.equal(w.basis, "delta-vs-baseline"); assert.equal(w.baselineGeneratedAt, baseline.generatedAt);
  assert.deepEqual(w.miners[M("a")], { served: 20, unserved: 10 });
  assert.deepEqual(w.miners[M("d")], { served: 0, unserved: 0 });
  assert.deepEqual(w.miners[M("e")], { served: 100, unserved: 100 });
  assert.equal(w.miners[M("b")], undefined, "counters went down (reset): left out"); assert.equal(w.miners[M("c")], undefined, "not in the baseline: left out");
  assert.equal(w.minerCount, 3); assert.equal(w.omittedVsBaseline, 4, "b (reset), c (not in the baseline) and pinned 1 and 3 (not in the baseline); pinned 2 has no counters at all");
  assert.equal(JSON.stringify(buildStats({ rows: [...rows].reverse(), baseline, generatedAt: "T" })), JSON.stringify(w), "row order does not matter");
});

test("worst: known miners only, highest no-serve rate first, ties by channels then id", () => {
  const w = worst(buildStats({ rows, generatedAt: "T" }), { minChannels: 20, limit: 3 });
  assert.deepEqual(w.map((x) => [x.miner[1], x.rate]), [["3", 0.8], ["e", 0.2857], ["b", 0.25]]);
  assert.deepEqual(worst({ miners: { x: { served: 1, unserved: 1 } } }, { minChannels: 5 }), []);
});

test("lanes: filter off (the default) changes nothing and adds no noserve fields", () => {
  const r = run(); assert.deepEqual(nm(r), ["p1", "p2", "p3", "a", "b", "c", "d", "e"]);
  assert.equal(r.noserve, undefined); assert.equal(r.rejected.noServe, 0); assert.ok(r.lanes.every((l) => l.noserve === undefined));
  assert.equal(r.options.maxNoserveRate, undefined);
  assert.equal(JSON.stringify(run({ minChannels: 5 })), JSON.stringify(r), "--min-channels alone does nothing");
});

test("lanes: --max-noserve-rate 0.2 drops over-limit miners, keeps the limit itself, ranks unknown behind known-good", () => {
  const r = run({ maxNoserveRate: 0.2 });
  assert.deepEqual(nm(r), ["a", "c", "d", "p1", "p2"], "known-good first (c is exactly 0.2), then unknown: p1 has 4 channels, p2 no data");
  assert.equal(r.rejected.noServe, 3); assert.equal(r.laneCount, 5);
  assert.deepEqual(r.noserve.excludedMiners.map((x) => [NAMES[x.miner] || x.miner[1], x.rate, x.channels]), [["p3", 0.8, 50], ["e", 0.2857, 1400], ["b", 0.25, 1600]]);
  assert.deepEqual(r.noserve.lanes, { good: 3, unknown: 2, over: 0 }); assert.equal(r.noserve.excludedCount, 3);
  const byName = Object.fromEntries(r.lanes.map((l) => [NAMES[l.miner] || l.miner[1], l.noserve]));
  assert.deepEqual([byName.a.status, byName.a.rate, byName.a.source], ["good", 0.0625, "offer-reliability"]);
  assert.deepEqual([byName.p1.status, byName.p1.channels], ["unknown", 4]); assert.deepEqual([byName.p2.status, byName.p2.source, byName.p2.rate], ["unknown", "none", null]);
  assert.equal(byName.d.unserved, 15, "d: 5 voided + 10 force-open expired; its 900 failed offer opens do not count");
  assert.deepEqual(r.options.maxNoserveRate, 0.2);
});

test("lanes: --noserve-action last keeps over-limit miners but sorts them after everyone else", () => {
  const r = run({ maxNoserveRate: 0.2, noserveAction: "last" });
  assert.deepEqual(nm(r), ["a", "c", "d", "p1", "p2", "p3", "b", "e"]); assert.equal(r.rejected.noServe, 0);
  assert.deepEqual(r.noserve.lanes, { good: 3, unknown: 2, over: 3 }); assert.equal(r.noserve.excludedCount, 0);
  assert.equal(r.lanes.at(-1).noserve.status, "over");
});

test("lanes: --noserve-action rank drops nobody and orders each group by no-serve rate, lowest first", () => {
  const r = run({ maxNoserveRate: 0.2, noserveAction: "rank" });
  assert.deepEqual(nm(r), ["d", "a", "c", "p1", "p2", "b", "e", "p3"], "good: d 1.5%, a 6.3%, c 20%; unknown keep their old order; over: b 25%, e 28.6%, p3 80%");
  assert.equal(r.rejected.noServe, 0); assert.deepEqual(r.noserve.lanes, { good: 3, unknown: 2, over: 3 });
  const tight = run({ maxNoserveRate: 0.01, noserveAction: "rank" });
  assert.deepEqual(nm(tight), ["p1", "p2", "d", "a", "c", "b", "e", "p3"], "nobody is good: unknown first, then everyone by rate: d, a, c, b, e, p3");
  assert.equal(JSON.stringify(run({ maxNoserveRate: 0.2, noserveAction: "rank" }, { rows: [...rows].reverse() }).lanes), JSON.stringify(r.lanes), "deterministic");
});

test("lanes: --min-channels changes who is unknown; a huge value keeps the old order with every lane unknown", () => {
  const big = run({ maxNoserveRate: 0.2, minChannels: 2000 });
  assert.deepEqual(nm(big), ["p1", "p2", "p3", "a", "b", "c", "d", "e"]); assert.deepEqual(big.noserve.lanes, { good: 0, unknown: 8, over: 0 });
  const small = run({ maxNoserveRate: 0.2, minChannels: 4 });
  assert.deepEqual(nm(small), ["a", "c", "d", "p2"], "p1 (4 channels, 25%) is now known and over; p2 has no data");
  assert.deepEqual(nm(run({ maxNoserveRate: 0.2, minChannels: 0 })), ["a", "c", "d", "p2"], "zero channels is still unknown");
});

test("lanes: limits 0 and 1 are the two extremes", () => {
  assert.deepEqual(nm(run({ maxNoserveRate: 0 })), ["p1", "p2"], "only miners with no unserved channel at all stay known-good; unknown pinned miners are kept");
  assert.deepEqual(nm(run({ maxNoserveRate: 1 })), ["p3", "a", "b", "c", "d", "e", "p1", "p2"], "p3 (80%) is known and not over, so it outranks the unknown pinned miners");
});

test("lanes: a stats file overrides the row counters per miner and falls back to the rows for the rest", () => {
  const r = run({ maxNoserveRate: 0.2, noserveStats: loadStats(stats) });
  assert.deepEqual(nm(r), ["b", "c", "p1", "p2", "d"], "a is 50% in the window (dropped), b recovered (52 channels, 4%), d has 3 channels (unknown)");
  const src = Object.fromEntries(r.lanes.map((l) => [NAMES[l.miner] || l.miner[1], l.noserve.source]));
  assert.deepEqual([src.b, src.c, src.d, src.p2], ["stats-file", "offer-reliability", "stats-file", "none"]);
  const ann = run({ noserveStats: loadStats(stats) });
  assert.deepEqual(nm(ann), ["p1", "p2", "p3", "a", "b", "c", "d", "e"], "stats without a limit only annotate");
  assert.equal(ann.lanes.find((l) => l.miner === M("a")).noserve.status, "known", "no limit: status is known or unknown only");
});

test("lanes: result is a pure function of its input and independent of row order", () => {
  const snap = JSON.stringify([pinned, directory, rows]);
  const a = run({ maxNoserveRate: 0.2 }); const b = run({ maxNoserveRate: 0.2 }, { rows: [...rows].reverse() });
  assert.equal(JSON.stringify([pinned, directory, rows]), snap); assert.deepEqual(a.lanes, b.lanes); assert.deepEqual(a.noserve, b.noserve);
});

test("normalizeOptions / parseLanesArgs: validation of the no-serve flags", () => {
  const d = normalizeOptions({}); assert.deepEqual([d.maxNoserveRate, d.minChannels, d.noserveAction], [null, 20, "exclude"]);
  assert.equal(normalizeOptions({ maxNoserveRate: "0.2" }).maxNoserveRate, 0.2);
  for (const bad of ["-0.1", "1.5", "abc", ""]) assert.throws(() => normalizeOptions({ maxNoserveRate: bad }), /invalid maxNoserveRate/);
  assert.throws(() => normalizeOptions({ minChannels: -1 }), /invalid minChannels/); assert.throws(() => normalizeOptions({ minChannels: 2.5 }), /invalid minChannels/);
  assert.throws(() => normalizeOptions({ noserveAction: "drop" }), /invalid noserveAction/); assert.equal(normalizeOptions({ noserveAction: "rank" }).noserveAction, "rank");
  const a = parseLanesArgs(["--live", "--max-noserve-rate", "0.2", "--min-channels", "30", "--noserve-stats", "s.json", "--noserve-action", "last"]);
  assert.deepEqual([a.opts.maxNoserveRate, a.opts.minChannels, a.noserveStatsFile, a.opts.noserveAction], ["0.2", 30, "s.json", "last"]);
  assert.throws(() => parseLanesArgs(["--live", "--max-noserve-rate", "7"]), /invalid maxNoserveRate/); assert.throws(() => parseLanesArgs(["--live", "--noserve-stats"]), /needs a value/);
});

const dirFile = new URL("./fixtures/noserve-directory.json", import.meta.url).pathname; const offFile = new URL("./fixtures/noserve-offers.json", import.meta.url).pathname;
const pinFile = new URL("./fixtures/noserve-pinned.json", import.meta.url).pathname; const statFile = new URL("./fixtures/noserve-stats.json", import.meta.url).pathname;
const baseFile = new URL("./fixtures/noserve-baseline.json", import.meta.url).pathname;
const lanesCli = (extra) => { const out = []; return runLanes(["--directory-file", dirFile, "--offers-file", offFile, "--pinned-file", pinFile, ...extra], { log: (s) => out.push(s) }).then((code) => ({ code, j: JSON.parse(out[0]) })); };

test("runLanes in-process: --max-noserve-rate with and without --noserve-stats; exit codes", async () => {
  const a = await lanesCli(["--max-noserve-rate", "0.2"]); assert.equal(a.code, 0); assert.equal(a.j.laneCount, 5); assert.equal(a.j.noserve.excludedCount, 3);
  const b = await lanesCli(["--max-noserve-rate", "0.2", "--noserve-stats", statFile, "--noserve-action", "last"]); assert.equal(b.j.laneCount, 8); assert.equal(b.j.lanes.at(-1).noserve.status, "over");
  const none = await lanesCli(["--max-noserve-rate", "0"]); assert.equal(none.code, 0, "pinned unknown miners remain");
  const c = await lanesCli(["--max-noserve-rate", "0", "--exclude", M("1") + "," + M("2")]); assert.equal(c.code, 10, "everything excluded: exit 10");
  await assert.rejects(lanesCli(["--noserve-stats", "/nonexistent/stats.json"]));
});

test("flop-noserve CLI: stats to stdout and to a file, baseline window, bad input", async () => {
  const out = []; const err = [];
  assert.equal(await runNoserve(["--offers-file", offFile, "--generated-at", "T1", "--top", "2"], { log: (s) => out.push(s), err: (s) => err.push(s) }), 0);
  const j = JSON.parse(out[0]); assert.equal(j.generatedAt, "T1"); assert.equal(j.minerCount, 7); assert.equal(JSON.parse(err[0]).worst.length, 2); assert.equal(JSON.parse(err[0]).read_only, true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noserve-")); const f = path.join(tmp, "w.json");
  assert.equal(await runNoserve(["--offers-file", offFile, "--baseline", baseFile, "--out", f, "--generated-at", "T2"], { log: () => assert.fail("nothing on stdout with --out") }), 0);
  const w = JSON.parse(fs.readFileSync(f, "utf8")); assert.equal(w.basis, "delta-vs-baseline"); assert.equal(w.minerCount, 3);
  const o = []; assert.equal(await runNoserve(["--help"], { log: (s) => o.push(s) }), 0); assert.match(o[0], /flop-noserve/);
  assert.throws(() => parseNoserveArgs([]), /exactly one/); assert.throws(() => parseNoserveArgs(["--live", "--offers-file", "x"]), /exactly one/); assert.throws(() => parseNoserveArgs(["--top", "x", "--live"]), /invalid --top/); assert.throws(() => parseNoserveArgs(["--zzz"]), /unknown argument/);
  const empty = path.join(tmp, "e.json"); fs.writeFileSync(empty, "[]"); assert.equal(await runNoserve(["--offers-file", empty, "--generated-at", "T"], { log: () => {} }), 10, "no miners: exit 10");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("flop-noserve --live goes through the injected fetchLive; the stats it prints feed straight into flop-lanes", async () => {
  const out = []; let called = 0;
  await runNoserve(["--live", "--generated-at", "T"], { fetchLive: async () => { called++; return { rows }; }, log: (s) => out.push(s) });
  assert.equal(called, 1);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noserve-")); const f = path.join(tmp, "s.json"); fs.writeFileSync(f, out[0]);
  const viaFile = await lanesCli(["--max-noserve-rate", "0.2", "--noserve-stats", f]); const viaRows = await lanesCli(["--max-noserve-rate", "0.2"]);
  assert.deepEqual(viaFile.j.lanes.map((l) => l.miner), viaRows.j.lanes.map((l) => l.miner), "cumulative stats file = the row counters");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("process: flop-noserve and flop-lanes run as commands and stay read-only (no network without --live)", () => {
  const root = new URL("..", import.meta.url).pathname;
  const a = spawnSync("node", [root + "noserve.mjs", "--offers-file", offFile, "--generated-at", "T"], { encoding: "utf8" }); assert.equal(a.status, 0); assert.equal(JSON.parse(a.stdout).minerCount, 7);
  const b = spawnSync("node", [root + "lanes.mjs", "--directory-file", dirFile, "--offers-file", offFile, "--pinned-file", pinFile, "--head", "100", "--max-noserve-rate", "0.2", "--summary"], { encoding: "utf8" });
  assert.equal(b.status, 0); assert.equal(JSON.parse(b.stdout).laneCount, 5); assert.equal(JSON.parse(b.stdout).read_only, true);
  const c = spawnSync("node", [root + "lanes.mjs", "--directory-file", dirFile, "--offers-file", offFile, "--max-noserve-rate", "2"], { encoding: "utf8" }); assert.equal(c.status, 2); assert.match(c.stderr, /invalid maxNoserveRate/);
  const d = spawnSync("node", [root + "noserve.mjs", "--bogus"], { encoding: "utf8" }); assert.equal(d.status, 2);
});

test("read-only source guard for noserve.mjs; fixtures hold no secrets or wallet material", () => {
  const src = fs.readFileSync(new URL("../noserve.mjs", import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/method:\s*["'](POST|PUT|PATCH|DELETE)["']/i.test(src));
  assert.ok(!/(signAndSend|\.signAsync|\.sign\(|Keyring|keyring|createPair|addFromUri|mnemonic|keystore|child_process|spawn\(|process\.env)/.test(src), "no signing, key, env or process access");
  assert.ok(!/@polkadot/.test(src), "zero dependencies");
  for (const n of ["offers", "directory", "pinned", "stats", "baseline"]) {
    const s = fs.readFileSync(new URL("./fixtures/noserve-" + n + ".json", import.meta.url), "utf8");
    assert.ok(!/(mnemonic|password|bearer|receipt|keystore|secret)/i.test(s), n);
    assert.ok(!/5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s|5GEx4486PgkuWpzvYBhDDaz5XGFtpdzyvnTVF4979AkaSmvK/.test(s), "no real wallet address");
  }
});
