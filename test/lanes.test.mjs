import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULTS, classifyDirectory, fetchLive, fromWei, getJson, normalizeOptions, parseLanesArgs, rowsFromIndexer, runLanes, selectOffers, toWei, unwrap } from "../lanes.mjs";

const fixture = (n) => JSON.parse(fs.readFileSync(new URL("./fixtures/lanes-" + n + ".json", import.meta.url), "utf8"));
const MH = "0x" + "ab".repeat(32);
const M = (c) => "5" + c.repeat(47); // fake 48-char ids
const dir = (c, o = {}) => ({ name: "n" + c, operator: "op" + c, miner: M(c), endpoint: "https://" + c + ".example.net", model: "m/x", ready: true, gasPaused: false, ...o });
let nonce = 1;
const row = (miner, o = {}) => ({ miner, offer: { miner, minEscrow: toWei(o.price ?? 0.5).toString(), expiry: String(o.expiry ?? 1000), maxDuration: String(o.maxDuration ?? 1200), nonce: String(o.nonce ?? nonce++), modelHash: MH }, publishedAt: o.at ?? 1000, venue: o.venue ?? null, onChainFacts: { reliability: { settledCount: o.settled ?? 5000 } } });
const sel = (over = {}) => selectOffers({ head: 100, ...over });

test("toWei/fromWei: exact decimal handling and validation", () => {
  assert.equal(toWei("0.425"), 425000000000000000n); assert.equal(toWei(1), 10n ** 18n); assert.equal(toWei("0.5"), 5n * 10n ** 17n);
  assert.equal(fromWei("480000000000000000"), "0.480000"); assert.equal(fromWei(1500000000000000000n), "1.500000");
  for (const bad of ["", "-1", "1e3", "0.1234567890123456789", "abc", null]) assert.throws(() => toWei(bad), /invalid FLOP amount/);
});

test("normalizeOptions: defaults, validation, and an empty pattern disables pattern exclusion", () => {
  const o = normalizeOptions({}); assert.equal(o.minExpiryBlocks, 60); assert.equal(o.minSettled, 1000); assert.equal(o.escrow, "0.5"); assert.equal(o.excludePattern, "flopmesh");
  assert.throws(() => normalizeOptions({ minExpiryBlocks: -1 }), /invalid minExpiryBlocks/); assert.throws(() => normalizeOptions({ escrow: "x" }), /invalid FLOP amount/);
  assert.equal(normalizeOptions({ excludePattern: "" }).excludeRe, null);
  assert.deepEqual(normalizeOptions({ exclude: "a, b,,a" }).exclude, ["a", "b"]);
  assert.ok(Object.isFrozen(DEFAULTS));
});

test("classifyDirectory: pattern, readiness, endpoint/model, pinned and excluded are each dropped for the right reason", () => {
  const d = [dir("a"), dir("b", { operator: "FlopMesh" }), dir("c", { name: "x-flopmesh-1" }), dir("d", { endpoint: "https://m1.flopmesh.com" }), dir("e", { ready: false }), dir("f", { gasPaused: true }), dir("g", { endpoint: "http://plain.example.net" }), dir("h", { model: "" }), dir("i"), dir("j")];
  const r = classifyDirectory(d, [{ miner: M("i") }], { exclude: [M("j")] });
  assert.deepEqual(r.added.map((x) => x.miner), [M("a")]);
  assert.deepEqual(r.dropped, { flopmesh: 3, notReady: 2, noEndpointOrModel: 2, skippedPinnedOrExcluded: 2 }); assert.equal(r.listed, 10);
  assert.ok(r.added[0].fromDirectory);
  assert.equal(classifyDirectory(d, [], { excludePattern: "" }).dropped.flopmesh, 0, "empty pattern: nobody is excluded by name");
  assert.equal(classifyDirectory([dir("k", { operator: "Acme" })], [], { excludePattern: "acme" }).added.length, 0, "the pattern is configurable");
});

test("selectOffers: price band is inclusive at both ends (0.425 and escrow), exclusive outside", () => {
  const ds = ["a", "b", "c", "d", "e"].map((c) => dir(c));
  const rows = [row(M("a"), { price: 0.425 }), row(M("b"), { price: 0.5 }), row(M("c"), { price: 0.424999 }), row(M("d"), { price: 0.500001 }), row(M("e"), { price: 0.45 })];
  const r = sel({ directory: ds, rows });
  assert.deepEqual(r.lanes.map((l) => l.miner).sort(), [M("a"), M("b"), M("e")]);
  assert.equal(r.rejected.belowMinOffer, 1); assert.equal(r.rejected.aboveEscrow, 1);
  const wide = sel({ directory: ds, rows, opts: { escrow: "0.6", maxEscrow: "0.5" } });
  assert.equal(wide.rejected.aboveMaxEscrow, 1, "maxEscrow caps even when escrow allows more");
});

test("selectOffers: expiry must be strictly more than head + min-expiry-blocks; maxDuration >= 600", () => {
  const ds = ["a", "b", "c", "d"].map((c) => dir(c));
  const rows = [row(M("a"), { expiry: 160 }), row(M("b"), { expiry: 161 }), row(M("c"), { expiry: 1000, maxDuration: 599 }), row(M("d"), { expiry: 1000, maxDuration: 600 })];
  assert.deepEqual(sel({ directory: ds, rows }).lanes.map((l) => l.miner).sort(), [M("b"), M("d")]);
  assert.deepEqual(sel({ directory: ds, rows, opts: { minExpiryBlocks: 240 } }).lanes.map((l) => l.miner), [M("d")]);
  assert.deepEqual(sel({ directory: ds, rows, opts: { minExpiryBlocks: 0 } }).lanes.map((l) => l.miner).sort(), [M("a"), M("b"), M("d")]);
});

test("selectOffers: settledCount floor applies to directory miners only; pinned miners are exempt", () => {
  const rows = [row(M("a"), { settled: 999 }), row(M("b"), { settled: 1000 }), row(M("p"), { settled: 5 })];
  const r = sel({ pinned: [{ miner: M("p"), name: "pinned", operator: "me", endpoint: "https://p.example.net", model: "m/x" }], directory: [dir("a"), dir("b")], rows });
  assert.deepEqual(r.lanes.map((l) => [l.miner, l.source]), [[M("p"), "pinned"], [M("b"), "directory"]]);
  assert.equal(r.rejected.settledFloor, 1);
  assert.equal(sel({ directory: [dir("a")], rows: [row(M("a"), { settled: 999 })], opts: { minSettled: 500 } }).laneCount, 1);
});

test("selectOffers: independence: pattern on directory fields, venue and pinned operator, plus an explicit exclude list", () => {
  const rows = [row(M("a")), row(M("b")), row(M("v"), { venue: { endpoint: "https://x.flopmesh.com" } }), row(M("p")), row(M("q"))];
  const pinned = [{ miner: M("p"), operator: "FlopMesh Labs", endpoint: "https://p.example.net", model: "m/x" }, { miner: M("q"), operator: "ok", endpoint: "https://q.example.net", model: "m/x" }];
  const r = sel({ pinned, directory: [dir("a"), dir("b"), dir("v")], rows, opts: { exclude: [M("b")] } });
  assert.deepEqual(r.lanes.map((l) => l.miner).sort(), [M("a"), M("q")].sort());
  assert.ok(r.rejected.independence >= 2, "venue and pinned-operator matches are counted as independence rejections");
  assert.equal(sel({ pinned, directory: [dir("a"), dir("v")], rows: [row(M("v"), { venue: { endpoint: "https://x.flopmesh.com" } })], opts: { excludePattern: "" } }).laneCount, 1, "pattern can be disabled");
});

test("selectOffers: rows deduped by miner:nonce, one lane per miner, offers counted, order = pinned first then newest publishedAt", () => {
  const pinned = [{ miner: M("p"), name: "p", operator: "o", endpoint: "https://p.example.net", model: "m/x" }];
  const rows = [row(M("a"), { at: 50, nonce: 1 }), row(M("a"), { at: 50, nonce: 1 }), row(M("a"), { at: 70, nonce: 2 }), row(M("b"), { at: 90, nonce: 3 }), row(M("p"), { at: 10, nonce: 4 })];
  const r = sel({ pinned, directory: [dir("a"), dir("b")], rows });
  assert.equal(r.rowsFetched, 5); assert.equal(r.rowsUnique, 4); assert.equal(r.validCount, 4); assert.equal(r.laneCount, 3);
  assert.deepEqual(r.valid.map((v) => v.miner), [M("p"), M("b"), M("a"), M("a")]);
  assert.deepEqual(r.lanes.map((l) => [l.miner, l.offers]), [[M("p"), 1], [M("b"), 1], [M("a"), 2]]);
  assert.equal(r.lanes[2].best.publishedAt, 70, "the lane's best offer is its newest");
  assert.equal(r.validCount + Object.values(r.rejected).reduce((x, y) => x + y, 0), r.rowsUnique);
});

test("selectOffers: an unlisted miner is a lane only if it published a venue, and then it is not routable", () => {
  const r = sel({ directory: [], rows: [row(M("x")), row(M("y"), { venue: { endpoint: "https://y.example.net" } })] });
  assert.equal(r.laneCount, 1); assert.equal(r.lanes[0].source, "indexer-extra"); assert.equal(r.lanes[0].routable, false); assert.equal(r.lanes[0].endpoint, "https://y.example.net"); assert.equal(r.routableLaneCount, 0);
  assert.equal(r.rejected.unknownMinerNoVenue, 1);
});

test("selectOffers: needs a head; unwrap/rowsFromIndexer accept the API envelope or a bare array", () => {
  assert.throws(() => selectOffers({ rows: [] }), /head/);
  assert.deepEqual(unwrap({ data: [1] }), [1]); assert.deepEqual(unwrap([2]), [2]); assert.deepEqual(unwrap(null), []);
  const raw = { data: [{ offer: { miner: M("a"), nonce: "1" }, publishedAt: 5, venue: null, onChainFacts: { x: 1 } }, { nothing: true }] };
  assert.deepEqual(rowsFromIndexer(raw).map((r) => [r.miner, r.publishedAt]), [[M("a"), 5]]);
});

for (const [tag, nameAt240] of [["1430", null], ["1440", null]]) {
  test("replay " + tag + ": rejects every decoy and the invariant validCount + rejected = unique rows holds", () => {
    const f = fixture(tag);
    const r = selectOffers({ pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head, opts: { exclude: f.excludeMiners } });
    assert.equal(r.directory.dropped.flopmesh, 6); assert.equal(r.directory.dropped.notReady, 5); assert.equal(r.directory.dropped.noEndpointOrModel, 1); assert.equal(r.directory.dropped.skippedPinnedOrExcluded, 1);
    assert.equal(r.rowsExcluded, 1, "the excluded miner's row"); assert.equal(r.rowsFetched, r.rowsUnique + r.rowsExcluded + 1, "plus one duplicate row");
    assert.equal(r.validCount + Object.values(r.rejected).reduce((x, y) => x + y, 0), r.rowsUnique);
    assert.ok(r.rejected.settledFloor >= 1 && r.rejected.belowMinOffer >= 1 && r.rejected.aboveEscrow >= 2 && r.rejected.shortDuration >= 1 && r.rejected.expiresTooSoon >= 1);
    assert.ok(!r.lanes.some((l) => /flopmesh/i.test(String(l.operator) + String(l.endpoint))), "no FlopMesh-run lane");
    assert.ok(!r.lanes.some((l) => f.excludeMiners.includes(l.miner)), "excluded miner never a lane");
  });
}

test("replay 1430 (2026-12-13 2:05 PM dry-run, default freshness 60): 33 lanes, 42 valid rows, first lane = the dry-run's chosen miner", () => {
  const f = fixture("1430"); const e = f.expected;
  const r = selectOffers({ pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head, opts: { exclude: f.excludeMiners } });
  assert.equal(r.validCount, 42); assert.equal(e.validCount, 42);
  assert.equal(r.routableLaneCount, 33); assert.equal(e.routableLaneCount, 33);
  assert.equal(r.laneCount, 34, "33 routable lanes plus one venue-only extra that cannot be routed");
  assert.deepEqual(r.lanes.filter((l) => l.routable).map((l) => l.name).sort(), [...e.laneNamesAt60].sort());
  assert.equal(r.lanes[0].name, e.chosen); assert.equal(r.lanes[0].source, "pinned"); assert.equal(r.lanes[0].best.blocksToExpiry, 85);
  assert.equal(r.lanes.filter((l) => l.source === "pinned").length, 4); assert.equal(r.lanes.find((l) => l.name === "thefmdev-gpu9").settledCount, 796, "pinned miner under the settled floor is still a lane");
  const late = selectOffers({ pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head, opts: { exclude: f.excludeMiners, minExpiryBlocks: 240 } });
  assert.ok(late.routableLaneCount < 33 && late.routableLaneCount > 0); assert.ok(!late.lanes.some((l) => l.name === "antju"), "antju expires in 85 blocks");
  assert.ok(late.lanes.every((l) => l.best.blocksToExpiry > 240));
});

test("replay 1440 (2026-12-13 2:10 PM dry-run, --min-expiry-blocks 240): 16 lanes, 19 valid rows; 21 at the default 60", () => {
  const f = fixture("1440"); const e = f.expected;
  const base = { pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head };
  const r = selectOffers({ ...base, opts: { exclude: f.excludeMiners, minExpiryBlocks: 240 } });
  assert.equal(r.validCount, 19); assert.equal(r.routableLaneCount, 16); assert.equal(e.routableLaneCount, 16);
  assert.deepEqual(r.lanes.filter((l) => l.routable).map((l) => l.name).sort(), [...e.laneNamesAt60].sort());
  assert.equal(r.lanes[0].name, "brasco-a100"); assert.equal(r.lanes[0].best.blocksToExpiry, 598); assert.equal(r.lanes[0].best.minEscrowFlop, "0.500000");
  const d60 = selectOffers({ ...base, opts: { exclude: f.excludeMiners } });
  assert.equal(d60.routableLaneCount, 16 + e.nearLaneNames.length); assert.equal(e.nearLaneNames.length, 5);
  for (const n of e.nearLaneNames) assert.ok(d60.lanes.some((l) => l.name === n) && !r.lanes.some((l) => l.name === n));
});

test("replay: result is a pure function of its input (no mutation, stable order)", () => {
  const f = fixture("1440"); const snap = JSON.stringify(f);
  const a = selectOffers({ pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head, opts: { exclude: f.excludeMiners, minExpiryBlocks: 240 } });
  const b = selectOffers({ pinned: f.pinned, directory: f.directory, rows: f.rows, head: f.head, opts: { exclude: f.excludeMiners, minExpiryBlocks: 240 } });
  assert.equal(JSON.stringify(f), snap); assert.deepEqual(a.lanes, b.lanes);
});

test("parseLanesArgs: modes, validation, and unknown flags", () => {
  assert.equal(parseLanesArgs(["--help"]).help, true);
  assert.throws(() => parseLanesArgs([]), /need --live or both/); assert.throws(() => parseLanesArgs(["--live", "--offers-file", "x"]), /exclusive/);
  assert.throws(() => parseLanesArgs(["--live", "--bogus"]), /unknown argument/); assert.throws(() => parseLanesArgs(["--live", "--head", "x"]), /invalid --head/);
  assert.throws(() => parseLanesArgs(["--live", "--escrow", "abc"]), /invalid FLOP amount/); assert.throws(() => parseLanesArgs(["--live", "--min-expiry-blocks"]), /needs a value/);
  const o = parseLanesArgs(["--directory-file", "d", "--offers-file", "o", "--min-expiry-blocks", "240", "--exclude", "a,b", "--exclude-pattern", ""]);
  assert.equal(o.opts.minExpiryBlocks, 240); assert.equal(o.opts.exclude, "a,b"); assert.equal(o.opts.excludePattern, "");
});

test("getJson/fetchLive: GET only, paginates, retries once, survives a failed page", async () => {
  const calls = []; let flaky = true;
  const pages = { 0: [{ offer: { miner: M("a"), nonce: "1", minEscrow: "500000000000000000", expiry: "9999", maxDuration: "1200" }, publishedAt: 1 }], 2: [{ offer: { miner: M("b"), nonce: "2", minEscrow: "500000000000000000", expiry: "9999", maxDuration: "1200" }, publishedAt: 2 }] };
  const fetchImpl = async (url, init) => {
    calls.push([init && init.method, url]);
    if (url.startsWith("https://dir.example/")) return { ok: true, json: async () => ({ head: 100, data: [dir("a"), dir("b")] }) };
    const u = new URL(url); const off = Number(u.searchParams.get("offset"));
    if (off === 1) return { ok: false, status: 503, json: async () => ({}) }; // a page that never succeeds
    if (off === 2 && flaky) { flaky = false; return { ok: false, status: 502, json: async () => ({}) }; }
    return { ok: true, json: async () => ({ pagination: { total: 3 }, data: pages[off] || [] }) };
  };
  const live = await fetchLive({ fetchImpl, directoryUrl: "https://dir.example/api", offersUrl: "https://idx.example/offers", pageSize: 1, sleep: async () => {} }).catch((e) => e);
  assert.ok(calls.length >= 4); assert.ok(calls.every(([m]) => m === "GET"), "every request is a GET");
  assert.equal(live.head, 100); assert.equal(live.indexerTotal, 3); assert.equal(live.pageErrors, 1); assert.equal(live.rows.length, 2);
  await assert.rejects(getJson("https://x.example/", { fetchImpl: async () => ({ ok: false, status: 500 }), retries: 1, sleep: async () => {} }), /GET https:\/\/x.example\/: HTTP 500/);
});

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), "lanes-"));
const runCli = (args) => spawnSync("node", [new URL("../lanes.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 20000 });

test("CLI as a process on the replay fixtures: 33 and 16 lanes, exit 0; --summary; --limit; no lanes exits 10; bad input exits 2", () => {
  const d = tmpdir();
  try {
    for (const [tag, minExpiry, routable, total] of [["1430", "60", 33, 34], ["1440", "240", 16, 17]]) {
      const f = fixture(tag); const df = path.join(d, "dir" + tag + ".json"); const of = path.join(d, "off" + tag + ".json"); const pf = path.join(d, "pin" + tag + ".json");
      fs.writeFileSync(df, JSON.stringify({ head: f.head, data: f.directory })); fs.writeFileSync(of, JSON.stringify({ data: f.rows.map((r) => ({ offer: r.offer, publishedAt: r.publishedAt, venue: r.venue, onChainFacts: r.onChainFacts })) })); fs.writeFileSync(pf, JSON.stringify({ topCandidates: f.pinned }));
      const r = runCli(["--directory-file", df, "--offers-file", of, "--pinned-file", pf, "--exclude", f.excludeMiners.join(","), "--min-expiry-blocks", minExpiry]);
      assert.equal(r.status, 0, r.stderr); const j = JSON.parse(r.stdout);
      assert.equal(j.routableLaneCount, routable); assert.equal(j.laneCount, total); assert.equal(j.read_only, true); assert.equal(j.head, f.head);
      const s = JSON.parse(runCli(["--directory-file", df, "--offers-file", of, "--pinned-file", pf, "--exclude", f.excludeMiners.join(","), "--min-expiry-blocks", minExpiry, "--summary"]).stdout); assert.equal(s.lanes, undefined); assert.equal(s.laneCount, total);
      const l = JSON.parse(runCli(["--directory-file", df, "--offers-file", of, "--pinned-file", pf, "--exclude", f.excludeMiners.join(","), "--limit", "2"]).stdout); assert.equal(l.lanes.length, 2);
    }
    const df = path.join(d, "dir1430.json"); const of = path.join(d, "off1430.json");
    assert.equal(runCli(["--directory-file", df, "--offers-file", of, "--min-expiry-blocks", "99999"]).status, 10);
    assert.equal(runCli(["--directory-file", path.join(d, "nope.json"), "--offers-file", of]).status, 2);
    const bare = path.join(d, "bare.json"); fs.writeFileSync(bare, "[]");
    const nohead = runCli(["--directory-file", bare, "--offers-file", bare]); assert.equal(nohead.status, 2); assert.match(nohead.stderr, /no head block/);
    assert.equal(runCli(["--directory-file", bare, "--offers-file", bare, "--head", "5"]).status, 10);
    const h = runCli(["--help"]); assert.equal(h.status, 0); assert.match(h.stdout, /usage: flop-lanes/); assert.match(h.stdout, /Read-only/);
    assert.equal(runCli(["--nope"]).status, 2);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("runLanes in-process: --live goes through the injected fetch (GET) and prints one JSON object", async () => {
  const f = fixture("1440"); const out = []; const methods = [];
  const fetchImpl = async (url, init) => { methods.push(init.method); if (url.includes("flopmesh.com")) return { ok: true, json: async () => ({ head: f.head, data: f.directory }) }; return { ok: true, json: async () => ({ pagination: { total: f.rows.length }, data: f.rows.slice(0, 100).map((r) => ({ offer: r.offer, publishedAt: r.publishedAt, venue: r.venue, onChainFacts: r.onChainFacts })) }) }; };
  const code = await runLanes(["--live", "--pinned-file", (() => { const p = path.join(os.tmpdir(), "lanes-pin-" + process.pid + ".json"); fs.writeFileSync(p, JSON.stringify(f.pinned)); return p; })(), "--exclude", f.excludeMiners.join(","), "--min-expiry-blocks", "240", "--summary"], { fetchImpl, log: (s) => out.push(s) });
  assert.equal(code, 0); const j = JSON.parse(out[0]); assert.equal(j.routableLaneCount, 16); assert.ok(methods.length >= 3 && methods.every((m) => m === "GET")); assert.match(j.headSource, /directory\.head/);
});

test("read-only source guard: lanes.mjs never POSTs, signs, spawns a process or reads a keystore/password", () => {
  const src = fs.readFileSync(new URL("../lanes.mjs", import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/method:\s*["']POST["']/i.test(src) && !/method:\s*["'](PUT|PATCH|DELETE)["']/i.test(src));
  assert.ok(!/(signAndSend|\.signAsync|\.sign\(|Keyring|keyring|createPair|addFromUri|mnemonic|keystore|child_process|spawn\(|process\.env)/.test(src), "no signing, key, env or process access");
  assert.ok(!/@polkadot/.test(src), "zero dependencies");
});

test("fixtures hold no secrets or wallet material", () => {
  for (const tag of ["1430", "1440"]) {
    const s = fs.readFileSync(new URL("./fixtures/lanes-" + tag + ".json", import.meta.url), "utf8");
    assert.ok(!/(mnemonic|password|bearer|receipt|keystore|secret)/i.test(s), tag);
    assert.ok(!/5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s|5GEx4486PgkuWpzvYBhDDaz5XGFtpdzyvnTVF4979AkaSmvK/.test(s), "no wallet address of the maintainer");
  }
});
