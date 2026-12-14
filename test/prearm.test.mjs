import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { DEFAULT_FEE_MODEL, estimateOpenFee } from "../fee-windows.mjs";
import { PLACEHOLDER_FEE_MODEL } from "../fee-model.mjs";
import { formatFlop, parseFlop } from "../lib.mjs";
import { EXIT, PREARM_USAGE, checkBalance, checkFaucet, checkMultiplier, checkSessionDryRun, makeChainReader, parsePreArmArgs, preArm, requiredFree, runSessionDryRun } from "../pre-arm.mjs";

const ADDR = "5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s";
const BEARER = "Bearer rcpt_9f8e7d6c5b4a39281706aabbccddeeff";
const opts = (extra = []) => parsePreArmArgs(["--address", ADDR, ...extra], {}); // {} = no $FLOP_SESSION_RUNNER
const F = (s) => parseFlop(s);
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, a + " != " + b);
const run = (args) => spawnSync("node", [new URL("../pre-arm.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 60000 });
const snapOpen = { limits: { verdict: "open_accepting", queue: "30/2800", pending_grants: 12 }, health: { origin_reached: true }, chain: { async_claims: true, minimum_refill_spend_flop: "0.425" } };
const snapFull = { limits: { verdict: "queue_full", queue: "2800/2800", pending_grants: 900 }, health: {}, chain: {} };
const goodRun = { exit: 0, summary: { wouldSubmit: true, decision: "dry-run ok: would open escrow 0.50 FLOP with antju", checks: { offers: { validCount: 14, chosen: { name: "antju", minEscrowFlop: "0.48", blocksToExpiry: 300 } } } } };

test("parsePreArmArgs: defaults, every flag, repeatable --rpc", () => {
  const d = opts(); assert.deepEqual([d.escrow, d.maxMult, d.feeSafety, d.minReserve, d.minFree, d.requireFaucet, d.skipFaucet, d.sessionDryRun], ["0.5", 15, 2, "0.5", null, false, false, false]);
  assert.deepEqual(d.endpoints, ["wss://testnet.flop.network", "https://testnet.flop.network"]);
  const o = opts(["--escrow", "0.48", "--max-mult", "8", "--fee-safety", "3", "--min-reserve", "0.6", "--min-free", "2", "--require-faucet", "--session-dry-run", "--runner", "/r.mjs", "--runner-arg", "--directory", "--runner-arg=--escrow", "--session-timeout-sec", "60", "--rpc", "wss://a.example", "--rpc", "https://b.example", "--log", "/tmp/x.jsonl"]);
  assert.deepEqual([o.escrow, o.maxMult, o.feeSafety, o.minReserve, o.minFree, o.requireFaucet, o.sessionDryRun, o.runner, o.sessionTimeoutSec, o.log], ["0.48", 8, 3, "0.6", "2", true, true, "/r.mjs", 60, "/tmp/x.jsonl"]);
  assert.deepEqual(o.runnerArgs, ["--directory", "--escrow"]); assert.deepEqual(o.endpoints, ["wss://a.example", "https://b.example"]);
  assert.deepEqual(parsePreArmArgs(["--help"]), { help: true });
});

test("parsePreArmArgs rejects bad input, conflicting flags and any runner flag that could sign or leave dry-run", () => {
  for (const bad of [[], ["--address"], ["--nope"], ["--escrow", "abc"], ["--max-mult", "0"], ["--fee-safety", "-1"], ["--min-reserve", "1e3"], ["--require-faucet", "--skip-faucet"], ["--session-dry-run"], ["--rpc", "ftp://x"]]) {
    assert.throws(() => (bad.includes("--address") && bad.length === 1 ? parsePreArmArgs(bad) : parsePreArmArgs(bad.length === 0 || bad[0] === "--address" ? bad : ["--address", ADDR, ...bad], {})), undefined, bad.join(" "));
  }
  for (const f of ["--keystore", "--password-env", "--password-file", "--signer", "--suri", "--mnemonic", "--seed", "--live", "--no-dry-run", "--test-fake-cli", "--mock-cli"]) {
    assert.throws(() => opts(["--runner-arg", f]), /refused runner argument/, f);
    assert.throws(() => opts(["--runner-arg=" + f + "=x"]), /refused runner argument/, f + "=");
  }
});

test("requiredFree matches the runner's rule: escrow + fee-safety x fee + post-session reserve (about 1.2547 FLOP at 15x)", () => {
  const o = opts(); const req = requiredFree(o, 15);
  close(Number(formatFlop(req)), 0.5 + 2 * estimateOpenFee(15) + 0.5, 1e-5); close(Number(formatFlop(req)), 1.3494, 5e-4); // 0.10.0 profiled model
  close(Number(formatFlop(requiredFree(o, 15, PLACEHOLDER_FEE_MODEL))), 1.2547, 5e-4); // 0.5.0 to 0.9.0 placeholder model
  assert.ok(requiredFree(o, 50) > requiredFree(o, 15));
  assert.equal(requiredFree(opts(["--min-free", "3"]), 15), F("3"));
});

test("checkBalance: the stranded 0.391225 FLOP wallet fails with the exact shortfall, 1.3 FLOP passes", () => {
  const o = opts(); const r = { multiplier: 51.8 };
  const bad = checkBalance(F("0.391225"), r, o);
  assert.equal(bad.pass, false); assert.deepEqual(bad.reasons, ["balance_below_required"]); assert.equal(bad.free_flop, "0.391225");
  close(Number(bad.shortfall_flop), Number(bad.required_at_ceiling_flop) - 0.391225); assert.ok(Number(bad.required_now_flop) > Number(bad.required_at_ceiling_flop));
  const good = checkBalance(F("1.4"), { multiplier: 10 }, o); assert.equal(good.pass, true); assert.equal(good.shortfall_flop, "0.000000");
  const edge = requiredFree(o, 15); assert.equal(checkBalance(edge, r, o).pass, true); assert.equal(checkBalance(edge - 1n, r, o).pass, false);
});

test("checkMultiplier: inclusive boundary, estimated fee from the fee model", () => {
  const o = opts();
  assert.equal(checkMultiplier({ multiplier: 15, block: 7 }, o).pass, true); const hi = checkMultiplier({ multiplier: 15.0001, block: 7 }, o);
  assert.equal(hi.pass, false); assert.deepEqual(hi.reasons, ["fee_multiplier_above_max"]); assert.equal(hi.block, 7);
  close(checkMultiplier({ multiplier: 10 }, o).est_open_fee_flop, estimateOpenFee(10, DEFAULT_FEE_MODEL), 1e-6);
});

test("checkFaucet is advisory by default and gating with --require-faucet; unreadable and skipped cases", () => {
  const adv = checkFaucet(snapFull, opts()); assert.equal(adv.pass, true); assert.equal(adv.healthy, false); assert.equal(adv.gating, false); assert.equal(adv.verdict, "queue_full");
  const req = checkFaucet(snapFull, opts(["--require-faucet"])); assert.equal(req.pass, false); assert.deepEqual(req.reasons, ["faucet_queue_full"]);
  const ok = checkFaucet(snapOpen, opts(["--require-faucet"])); assert.equal(ok.pass, true); assert.equal(ok.healthy, true); assert.equal(ok.async_claims, true); assert.equal(ok.origin_reached, true);
  assert.equal(checkFaucet({ limits: { error: "HTTP 500" } }, opts(["--require-faucet"])).reasons[0], "faucet_unreadable");
  assert.equal(checkFaucet(null, opts()).pass, true);
  const sk = checkFaucet(null, opts(["--skip-faucet"])); assert.equal(sk.skipped, true); assert.equal(sk.pass, true);
});

test("checkSessionDryRun: not run, failed exit, timeout, would-not-submit with blockers parsed, and ok", () => {
  assert.deepEqual(checkSessionDryRun(null).reasons, ["session_dry_run_not_run"]);
  assert.deepEqual(checkSessionDryRun({ exit: 1, summary: null, stderrTail: "boom" }).reasons, ["session_dry_run_failed"]);
  assert.deepEqual(checkSessionDryRun({ exit: null, summary: null, timedOut: true }).reasons, ["session_dry_run_timeout"]);
  const no = checkSessionDryRun({ exit: 0, summary: { wouldSubmit: false, decision: "dry-run complete, NOT submittable now: preflight_fee_multiplier_too_high, post_session_reserve_below_min (offer selection OK: antju)", checks: { offers: { validCount: 14, chosen: { name: "antju", minEscrowFlop: "0.48", blocksToExpiry: 200 } } } } });
  assert.equal(no.pass, false); assert.deepEqual(no.reasons, ["session_dry_run_would_not_submit"]); assert.deepEqual(no.runner_blockers, ["preflight_fee_multiplier_too_high", "post_session_reserve_below_min"]);
  assert.deepEqual(no.offer, { miner: "antju", min_escrow_flop: "0.48", blocks_to_expiry: 200 }); assert.equal(no.valid_offers, 14);
  const ok = checkSessionDryRun(goodRun); assert.equal(ok.pass, true); assert.equal(ok.would_submit, true); assert.deepEqual(ok.reasons, []);
  assert.ok(!JSON.stringify(checkSessionDryRun({ exit: 0, summary: { wouldSubmit: false, decision: "x " + BEARER } })).includes("rcpt_9f8e"));
});

const chain = (free, multiplier, block = 1000) => async () => ({ free: F(free), multiplier, block });

test("preArm GO: balance fits, multiplier at or below max, faucet open: exit 0, nothing submitted, no claim", async () => {
  let faucetCalls = 0, sessions = 0;
  const r = await preArm({ o: opts(), readChain: chain("1.5", 9.5), readFaucet: async () => { faucetCalls++; return snapOpen; }, runSession: async () => { sessions++; return goodRun; } });
  assert.equal(r.go, true); assert.equal(r.exit_code, EXIT.GO); assert.deepEqual(r.reasons, []); assert.equal(r.submitted, false); assert.equal(r.claim_sent, false);
  assert.equal(faucetCalls, 1); assert.equal(sessions, 0); assert.equal(r.finalized_block, 1000); assert.ok(!("session_dry_run" in r.checks));
  assert.deepEqual(Object.keys(r.checks), ["balance", "fee_multiplier", "faucet"]);
});

test("preArm NO-GO today: 0.391225 FLOP at 50x gives both reasons and exit 10", async () => {
  const r = await preArm({ o: opts(), readChain: chain("0.391225", 50.51), readFaucet: async () => snapOpen, runSession: async () => goodRun });
  assert.equal(r.go, false); assert.equal(r.exit_code, EXIT.NO_GO); assert.deepEqual(r.reasons, ["balance_below_required", "fee_multiplier_above_max"]);
  assert.equal(r.checks.balance.pass, false); assert.equal(r.checks.fee_multiplier.pass, false); assert.equal(r.submitted, false);
});

test("preArm: balance fits but multiplier too high, and the reverse, each give exactly one reason", async () => {
  const a = await preArm({ o: opts(), readChain: chain("2", 40), readFaucet: async () => snapOpen, runSession: async () => goodRun });
  assert.deepEqual(a.reasons, ["fee_multiplier_above_max"]); assert.equal(a.exit_code, 10);
  const b = await preArm({ o: opts(), readChain: chain("0.9", 3), readFaucet: async () => snapOpen, runSession: async () => goodRun });
  assert.deepEqual(b.reasons, ["balance_below_required"]); assert.equal(b.exit_code, 10);
});

test("preArm: a dead or full faucet is reported but does not block a funded wallet unless --require-faucet", async () => {
  const dead = async () => { throw new Error("ECONNRESET"); };
  const a = await preArm({ o: opts(), readChain: chain("1.5", 9), readFaucet: dead, runSession: async () => goodRun });
  assert.equal(a.go, true); assert.equal(a.checks.faucet.healthy, false); assert.equal(a.checks.faucet.verdict, "unreadable");
  const b = await preArm({ o: opts(["--require-faucet"]), readChain: chain("1.5", 9), readFaucet: async () => snapFull, runSession: async () => goodRun });
  assert.equal(b.go, false); assert.deepEqual(b.reasons, ["faucet_queue_full"]);
  const c = await preArm({ o: opts(["--skip-faucet"]), readChain: chain("1.5", 9), readFaucet: dead, runSession: async () => goodRun });
  assert.equal(c.go, true); assert.equal(c.checks.faucet.skipped, true);
});

test("preArm --session-dry-run: runner is skipped when a cheaper gate already fails, run when they pass, and its verdict gates", async () => {
  let n = 0; const runner = (res) => async () => { n++; return res; };
  const skipped = await preArm({ o: opts(["--session-dry-run", "--runner", "/r.mjs"]), readChain: chain("0.391225", 50), readFaucet: async () => snapOpen, runSession: runner(goodRun) });
  assert.equal(n, 0); assert.equal(skipped.checks.session_dry_run.skipped, true); assert.deepEqual(skipped.reasons, ["balance_below_required", "fee_multiplier_above_max"]);
  const go = await preArm({ o: opts(["--session-dry-run", "--runner", "/r.mjs"]), readChain: chain("1.5", 10), readFaucet: async () => snapOpen, runSession: runner(goodRun) });
  assert.equal(n, 1); assert.equal(go.go, true); assert.equal(go.checks.session_dry_run.offer.miner, "antju"); assert.equal(go.exit_code, 0);
  const no = await preArm({ o: opts(["--session-dry-run", "--runner", "/r.mjs"]), readChain: chain("1.5", 10), readFaucet: async () => snapOpen, runSession: runner({ exit: 0, summary: { wouldSubmit: false, decision: "dry-run complete, NOT submittable now: no_valid_independent_offer" } }) });
  assert.equal(n, 2); assert.equal(no.go, false); assert.deepEqual(no.reasons, ["session_dry_run_would_not_submit"]); assert.deepEqual(no.checks.session_dry_run.runner_blockers, ["no_valid_independent_offer"]);
});

test("preArm: an unreadable chain is an error (exit 2), never a go, and the error text is redacted", async () => {
  const r = await preArm({ o: opts(), readChain: async () => { throw new Error("rpc failed " + BEARER); }, readFaucet: async () => snapOpen, runSession: async () => goodRun });
  assert.equal(r.exit_code, EXIT.ERROR); assert.equal(r.go, false); assert.deepEqual(r.reasons, ["chain_unreadable"]); assert.ok(!JSON.stringify(r).includes("rcpt_9f8e")); assert.equal(r.submitted, false);
});

// A fake child process for runSessionDryRun.
const fakeSpawn = ({ stdout = "", stderr = "", code = 0, hang = false } = {}) => {
  const calls = [];
  const impl = (cmd, argv, opt) => {
    calls.push({ cmd, argv, opt });
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; setImmediate(() => child.emit("close", null)); };
    if (!hang) setImmediate(() => { if (stdout) child.stdout.emit("data", stdout); if (stderr) child.stderr.emit("data", stderr); child.emit("close", code); });
    return child;
  };
  impl.calls = calls; return impl;
};

test("runSessionDryRun always passes --dry-run first, strips FLOP_PW_V2, parses the summary JSON and redacts stderr", async () => {
  process.env.FLOP_PW_V2 = "hunter2-super-secret";
  try {
    const sp = fakeSpawn({ stdout: JSON.stringify({ wouldSubmit: true }), stderr: "warn " + BEARER });
    const r = await runSessionDryRun({ runner: "/r.mjs", args: ["--directory", "--escrow", "0.50"], spawnImpl: sp, execPath: "node" });
    assert.deepEqual(sp.calls[0].argv, ["/r.mjs", "--dry-run", "--directory", "--escrow", "0.50"]); assert.equal(sp.calls[0].cmd, "node");
    assert.equal(sp.calls[0].opt.env.FLOP_PW_V2, undefined); assert.deepEqual(sp.calls[0].opt.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(r.exit, 0); assert.equal(r.summary.wouldSubmit, true); assert.ok(!r.stderrTail.includes("rcpt_9f8e"));
    assert.equal((await runSessionDryRun({ runner: "/r.mjs", spawnImpl: fakeSpawn({ stdout: "log line\n" + JSON.stringify({ wouldSubmit: false }) }) })).summary.wouldSubmit, false);
    assert.equal((await runSessionDryRun({ runner: "/r.mjs", spawnImpl: fakeSpawn({ stdout: "not json", code: 3 }) })).summary, null);
  } finally { delete process.env.FLOP_PW_V2; }
});

test("runSessionDryRun refuses key and live flags and kills a hung runner on timeout", async () => {
  const sp = fakeSpawn();
  for (const bad of ["--keystore", "--password-env", "--signer", "--live", "--no-dry-run"]) assert.throws(() => runSessionDryRun({ runner: "/r.mjs", args: [bad], spawnImpl: sp }), /outside --dry-run/);
  assert.equal(sp.calls.length, 0);
  const hang = fakeSpawn({ hang: true });
  const r = await runSessionDryRun({ runner: "/r.mjs", timeoutSec: 0.05, spawnImpl: hang });
  assert.equal(r.timedOut, true); assert.equal(checkSessionDryRun(r).reasons[0], "session_dry_run_timeout");
});

test("makeChainReader reads finalized free balance and multiplier from the highest finalized head and rejects a stale node", async () => {
  const mkApi = (num, free, rawMult) => ({ rpc: { chain: { getFinalizedHead: async () => ({ toHex: () => "0xh" + num }), getHeader: async () => ({ number: { toNumber: () => num } }) } }, at: async () => ({ query: { system: { account: async (a) => { assert.equal(a, ADDR); return { data: { free: { toString: () => free } } }; } }, transactionPayment: { nextFeeMultiplier: async () => ({ toString: () => rawMult }) } } }) });
  const mkRpc = (api) => ({ endpoint: "wss://fake", call: async (fn) => fn(api) });
  const rpcs = [mkRpc(mkApi(100, "391225000000000000", "12500000000000000000")), mkRpc(mkApi(101, "391225000000000000", "12500000000000000000"))];
  const highest = async () => ({ best: { slot: 1, number: 101 }, numbers: [100, 101] });
  const r = await makeChainReader({ rpcs, highestFinalized: highest, address: ADDR })();
  assert.equal(r.block, 101); assert.equal(r.free, 391225000000000000n); assert.equal(r.multiplier, 12.5);
  const stale = [rpcs[0], mkRpc(mkApi(99, "1", "1000000000000000000"))];
  await assert.rejects(makeChainReader({ rpcs: stale, highestFinalized: async () => ({ best: { slot: 1, number: 101 } }), address: ADDR })(), /stale finalized head/);
});

test("CLI: --help documents exit codes and the read-only guarantee; bad arguments exit 2 with submitted:false", () => {
  const h = run(["--help"]); assert.equal(h.status, 0); assert.match(h.stdout, /exit codes: 0 go.*10 no-go.*2 error/); assert.match(h.stdout, /no claim POST/);
  assert.match(PREARM_USAGE, /--session-dry-run/);
  const a = run([]); assert.equal(a.status, 2); assert.match(a.stderr, /"submitted":false/); assert.match(a.stderr, /"claim_sent":false/);
  const b = run(["--address", ADDR, "--rpc", "ftp://x"]); assert.equal(b.status, 2);
  const c = run(["--address", ADDR, "--runner-arg", "--keystore"]); assert.equal(c.status, 2); assert.match(c.stderr, /refused runner argument/);
});
