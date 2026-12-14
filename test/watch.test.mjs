import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DEFAULT_FEE_MODEL, estimateOpenFee } from "../fee-windows.mjs";
import { FailoverRpc } from "../rpc.mjs";
import { EXIT, MAX_CONSECUTIVE_ERRORS, MIN_INTERVAL_SEC, WATCH_USAGE, ceilingFor, evaluate, makeMultiplierReader, parseWatchArgs, watchFee } from "../watch-fee.mjs";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, a + " != " + b);
const opts = (args = []) => parseWatchArgs(args);

// Fake clock: sleep advances time, nothing really waits.
function clock(start = 1_800_000_000_000) {
  let t = start; const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps, at: () => t };
}
// Scripted reader: each entry is a multiplier, an Error, or { multiplier, block }.
function script(entries) {
  let i = 0; const calls = [];
  const read = async () => {
    const e = entries[Math.min(i, entries.length - 1)]; i++; calls.push(i);
    if (e instanceof Error) throw e;
    return typeof e === "number" ? { multiplier: e, block: 1000 + i } : e;
  };
  read.calls = calls; return read;
}

test("parseWatchArgs defaults match the documented defaults", () => {
  const o = opts();
  assert.equal(o.maxMult, 15); assert.equal(o.intervalSec, 30); assert.equal(o.timeoutMin, 0); assert.equal(o.once, false); assert.equal(o.json, false);
  assert.equal(o.escrow, 0.5); assert.equal(o.feeSafety, 2); assert.equal(o.balance, null); assert.equal(o.maxOpenFee, null);
  assert.deepEqual(o.endpoints, ["wss://testnet.flop.network", "https://testnet.flop.network"]);
});
test("parseWatchArgs reads every flag, repeatable --rpc and comma lists", () => {
  const o = opts(["--max-mult", "8.5", "--max-open-fee", "0.08", "--escrow", "0.4", "--balance", "1.2", "--fee-safety", "3", "--interval-sec", "10", "--timeout-min", "90", "--once", "--json", "--rpc", "wss://a.example", "--rpc", "https://b.example,wss://c.example"]);
  assert.deepEqual([o.maxMult, o.maxOpenFee, o.escrow, o.balance, o.feeSafety, o.intervalSec, o.timeoutMin, o.once, o.json], [8.5, 0.08, 0.4, 1.2, 3, 10, 90, true, true]);
  assert.deepEqual(o.endpoints, ["wss://a.example", "https://b.example", "wss://c.example"]);
});
test("parseWatchArgs rejects bad input and enforces the minimum poll interval", () => {
  for (const bad of [["--nope"], ["--max-mult"], ["--max-mult", "0"], ["--max-mult", "abc"], ["--balance", "1e3"], ["--escrow", "-1"], ["--timeout-min", "-1"], ["--interval-sec", "1"], ["--interval-sec", String(MIN_INTERVAL_SEC - 1)], ["--rpc", "ftp://x"], ["--fee-safety", "0"]]) {
    assert.throws(() => opts(bad), undefined, bad.join(" "));
  }
  assert.doesNotThrow(() => opts(["--interval-sec", String(MIN_INTERVAL_SEC)]));
  assert.deepEqual(opts(["--help"]), { help: true });
  assert.ok(/exit codes: 0 .*2 .*1 /.test(WATCH_USAGE));
});

test("evaluate: multiplier gate, open-fee gate and balance fit gate", () => {
  const o = opts(["--max-mult", "15", "--max-open-fee", "0.15", "--balance", "0.6", "--escrow", "0.5"]);
  assert.deepEqual(evaluate({ multiplier: 10 }, o).reasons, ["balance_insufficient"]); // 0.5 + 2 x 0.1167 > 0.6 (fee 0.1167 is under the 0.15 cap); 0.0911 and a 0.1 cap before 0.10.0
  assert.deepEqual(evaluate({ multiplier: 20 }, o).reasons, ["multiplier_above_max", "open_fee_above_max", "balance_insufficient"]);
  const o2 = opts(["--max-mult", "15"]);
  assert.equal(evaluate({ multiplier: 15 }, o2).ok, true); // boundary is inclusive
  assert.equal(evaluate({ multiplier: 15.0001 }, o2).ok, false);
  close(evaluate({ multiplier: 10 }, o2).fee, estimateOpenFee(10));
});
test("ceilingFor takes the lowest limit and names the binding one", () => {
  assert.deepEqual([ceilingFor(opts()).ceiling, ceilingFor(opts()).binding], [15, "max_mult"]);
  const c = ceilingFor(opts(["--max-mult", "30", "--balance", "0.7", "--escrow", "0.5"]));
  assert.equal(c.binding, "balance_fit"); close(c.ceiling, (0.2 / 2 - DEFAULT_FEE_MODEL.a) / DEFAULT_FEE_MODEL.b);
  const f = ceilingFor(opts(["--max-mult", "30", "--max-open-fee", "0.05"]));
  assert.equal(f.binding, "max_open_fee"); close(f.ceiling, (0.05 - DEFAULT_FEE_MODEL.a) / DEFAULT_FEE_MODEL.b);
  assert.equal(ceilingFor(opts(["--balance", "0.4", "--escrow", "0.5"])).unreachable, true);
});

test("--once immediate hit: exit 0, status open, one read, no sleep, submitted false", async () => {
  const c = clock(); const r = script([6.5]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--once"]) });
  assert.equal(res.exit_code, EXIT.OPEN); assert.equal(res.status, "open"); assert.equal(res.ok, true);
  assert.equal(res.samples, 1); assert.deepEqual(c.sleeps, []); assert.equal(res.submitted, false); assert.equal(res.multiplier, 6.5);
  close(res.est_open_fee_flop, estimateOpenFee(6.5), 1e-6);
});
test("--once immediate miss: exit 2, status not_met, reasons listed, no sleep", async () => {
  const c = clock(); const r = script([43.9]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--once"]) });
  assert.equal(res.exit_code, EXIT.NOT_MET); assert.equal(res.status, "not_met"); assert.equal(res.ok, false);
  assert.deepEqual(res.reasons, ["multiplier_above_max"]); assert.equal(res.samples, 1); assert.deepEqual(c.sleeps, []); assert.equal(res.block, 1001);
});
test("poll until hit: sleeps the interval between reads, stops on the first cheap reading", async () => {
  const c = clock(); const r = script([44, 31, 18, 14.2, 3]); const seen = [];
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--interval-sec", "20"]), onSample: (s) => seen.push(s.multiplier) });
  assert.equal(res.exit_code, 0); assert.equal(res.status, "open"); assert.equal(res.samples, 4); assert.equal(res.multiplier, 14.2);
  assert.deepEqual(c.sleeps, [20000, 20000, 20000]); assert.deepEqual(seen, [44, 31, 18, 14.2]); assert.equal(res.elapsed_sec, 60);
});
test("timeout: exit 2 after --timeout-min with a final read at the deadline, sleep capped to the time left", async () => {
  const c = clock(); const r = script([40]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--interval-sec", "30", "--timeout-min", "1.25"]) });
  assert.equal(res.exit_code, 2); assert.equal(res.status, "timeout"); assert.equal(res.ok, false);
  assert.deepEqual(c.sleeps, [30000, 30000, 15000]); assert.equal(res.samples, 4); assert.equal(res.elapsed_sec, 75);
});
test("timeout: a window that opens during the last sleep is still caught by the deadline read", async () => {
  const c = clock(); const r = script([40, 40, 9]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--interval-sec", "30", "--timeout-min", "1"]) });
  assert.equal(res.exit_code, 0); assert.equal(res.status, "open"); assert.equal(res.multiplier, 9);
});
test("--timeout-min 0 waits without a deadline until the window opens", async () => {
  const c = clock(); const r = script([...Array(200).fill(30), 5]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts([]) });
  assert.equal(res.exit_code, 0); assert.equal(res.samples, 201); assert.equal(c.sleeps.length, 200);
});

test("balance + escrow fit gating: cheap multiplier but balance too small keeps waiting, then fits", async () => {
  const c = clock(); const r = script([4, 3.5, 3]);
  // 0.5 escrow + 2 x fee must fit in 0.55: fits only when the fee <= 0.025 FLOP, i.e. multiplier <= about 2.1 (2.9 on the pre-0.10.0 placeholder model)
  const o = opts(["--balance", "0.55", "--escrow", "0.5", "--interval-sec", "5", "--timeout-min", "1"]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o });
  assert.equal(res.status, "timeout"); assert.equal(res.binding_limit, "balance_fit"); assert.deepEqual(res.reasons, ["balance_insufficient"]);
  const c2 = clock(); const r2 = script([4, 2.0]);
  const res2 = await watchFee({ readMultiplier: r2, now: c2.now, sleep: c2.sleep, o: { ...o, timeoutMin: 0 } });
  assert.equal(res2.status, "open"); assert.equal(res2.multiplier, 2.0); assert.ok(res2.required_flop <= 0.55);
});
test("balance that can never fit: exit 2 'unreachable' at once, without reading or sleeping", async () => {
  const c = clock(); const r = script([1]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--balance", "0.391225", "--escrow", "0.5"]) });
  assert.equal(res.exit_code, 2); assert.equal(res.status, "unreachable"); assert.deepEqual(res.reasons, ["limits_unreachable_at_any_multiplier"]);
  assert.equal(r.calls.length, 0); assert.deepEqual(c.sleeps, []);
});
test("--max-open-fee gate", async () => {
  const c = clock(); const r = script([12]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--once", "--max-mult", "15", "--max-open-fee", "0.05"]) });
  assert.equal(res.exit_code, 2); assert.deepEqual(res.reasons, ["open_fee_above_max"]); assert.equal(res.binding_limit, "max_open_fee");
});

test("--once with an RPC error: exit 1, status error, no retry loop", async () => {
  const c = clock(); const r = script([new Error("finalized fee multiplier failed after 6 attempts: 1006:: Abnormal Closure")]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--once"]) });
  assert.equal(res.exit_code, EXIT.ERROR); assert.equal(res.status, "error"); assert.match(res.error, /1006/); assert.equal(res.samples, 0); assert.equal(r.calls.length, 1);
});
test("polling rides out transient read errors and still opens", async () => {
  const c = clock(); const r = script([new Error("1006"), new Error("-32999 rate limit"), 41, new Error("timed out"), 7]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts(["--interval-sec", "5"]) });
  assert.equal(res.exit_code, 0); assert.equal(res.status, "open"); assert.equal(res.read_errors, 3); assert.equal(res.samples, 2);
});
test("polling gives up with exit 1 after " + MAX_CONSECUTIVE_ERRORS + " consecutive read errors", async () => {
  const c = clock(); const r = script([new Error("1006 Abnormal Closure")]);
  const res = await watchFee({ readMultiplier: r, now: c.now, sleep: c.sleep, o: opts([]) });
  assert.equal(res.exit_code, 1); assert.equal(res.status, "error"); assert.equal(res.read_errors, MAX_CONSECUTIVE_ERRORS); assert.equal(r.calls.length, MAX_CONSECUTIVE_ERRORS);
});
test("a non-finite reading is an error, never a hit", async () => {
  const c = clock();
  const res = await watchFee({ readMultiplier: async () => ({ multiplier: NaN }), now: c.now, sleep: c.sleep, o: opts(["--once"]) });
  assert.equal(res.exit_code, 1); assert.equal(res.status, "error");
});

// FailoverRpc + real reader against a fake chain: first endpoint drops with 1006, the second answers.
function fakeChain({ failFirstEndpoint }) {
  const raw = (x) => ({ toString: () => String(BigInt(Math.round(x * 1e6)) * 10n ** 12n) });
  const hits = [];
  class WsProvider { constructor(url) { this.url = url; } async connect() { hits.push("connect " + this.url); if (failFirstEndpoint && this.url === "wss://a.example") throw new Error("1006:: Abnormal Closure"); } on() {} disconnect() {} }
  class HttpProvider { constructor(url) { this.url = url; } on() {} disconnect() {} }
  class ApiPromise {
    static async create({ provider }) {
      const a = new ApiPromise(); a.isConnected = true; a.disconnect = async () => {}; a.url = provider.url;
      a.rpc = { chain: { getFinalizedHead: async () => "0xhead", getHeader: async () => ({ number: { toNumber: () => 1364624 } }) } };
      a.at = async (h) => { hits.push("at " + h); return { query: { transactionPayment: { nextFeeMultiplier: async () => raw(12.5) } } }; };
      return a;
    }
  }
  return { ApiPromise, WsProvider, HttpProvider, hits };
}
test("makeMultiplierReader on FailoverRpc fails over from a 1006 endpoint and reads the finalized multiplier", async () => {
  const f = fakeChain({ failFirstEndpoint: true });
  const rpc = new FailoverRpc({ ApiPromise: f.ApiPromise, WsProvider: f.WsProvider, HttpProvider: f.HttpProvider, endpoints: ["wss://a.example", "https://b.example"], backoffBaseMs: 1, connectTimeoutMs: 500, callTimeoutMs: 500 });
  const read = makeMultiplierReader(rpc);
  assert.deepEqual(await read(), { block: 1364624, multiplier: 12.5 });
  assert.equal(rpc.endpoint, "https://b.example"); assert.ok(rpc.stats.failovers >= 1);
  assert.ok(f.hits.includes("at 0xhead")); // read at the finalized head hash
  const c = clock();
  const res = await watchFee({ readMultiplier: read, now: c.now, sleep: c.sleep, o: opts(["--once"]) });
  assert.equal(res.exit_code, 0); assert.equal(res.block, 1364624);
  await rpc.close();
});

const run = (args) => spawnSync("node", [new URL("../watch.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 20000 });
test("CLI: --help exits 0 and documents the exit codes", () => {
  const r = run(["--help"]); assert.equal(r.status, 0); assert.match(r.stdout, /exit codes: 0 .*2 .*1/);
});
test("CLI: bad arguments exit 1 with a JSON error on stderr and submitted:false", () => {
  const r = run(["--max-mult", "nope"]); assert.equal(r.status, 1);
  const j = JSON.parse(r.stderr.trim()); assert.equal(j.ok, false); assert.equal(j.submitted, false);
  assert.equal(run(["--bogus"]).status, 1);
});
test("CLI and library never import a signer or keystore (read-only guarantee)", async () => {
  const fs = await import("node:fs");
  for (const f of ["../watch.mjs", "../watch-fee.mjs"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(src, /Keyring|signAndSend|signAsync|\.signFake|api\.tx|\.tx\.|mnemonic|readFileSync|password/i, f);
  }
});
