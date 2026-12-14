#!/usr/bin/env node
// flop-pre-arm: one read-only go/no-go before a FLOP Testnet session. It chains four checks and prints ONE JSON object:
//   1. balance fit      finalized free FLOP >= escrow + fee-safety x fee(at the multiplier ceiling) + post-session reserve
//   2. fee-multiplier   finalized transactionPayment.nextFeeMultiplier <= --max-mult (same state flop-fee-preflight decides on)
//   3. faucet health    GET /limits (+ /health, /chain) via refill-log; advisory unless --require-faucet
//   4. session dry-run  (optional, --session-dry-run) run the session runner with --dry-run ONLY and require wouldSubmit:true
// Open fee (0.10.0): with a live connection the fee is priced on the real openChannelWithProfiledOffer call (open-pricing.mjs, same as flop-fee-preflight)
// and every number is labelled with fee_source ("profiled", "offer"); the requirement at the ceiling uses a model derived from that same live reading.
// Without a live price (--no-live-fee, or the quote failed) it falls back to the offline model derived for the profiled call (fee-model.mjs) and says "model-profiled".
// It never loads a key, never signs, never submits, never sends a claim. The only child process is the runner, always with --dry-run.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DEFAULT_FEE_MODEL, estimateOpenFee } from "./fee-windows.mjs";
import { liveModel } from "./fee-model.mjs";
import { FEE_SOURCE, quoteOpenFee } from "./open-pricing.mjs";
import { formatFlop, multiplierToNumber, parseFlop } from "./lib.mjs";
import { parseEndpoints } from "./rpc.mjs";
import { appendJsonl, redact, redactString, snapshot } from "./refill-log.mjs";

export const EXIT = { GO: 0, ERROR: 2, NO_GO: 10 };
export const DEFAULTS = { escrow: "0.5", maxMult: 15, feeSafety: 2, minReserve: "0.5", sessionTimeoutSec: 900 };

export const PREARM_USAGE = `usage: flop-pre-arm --address <SS58> [options]

  --address <SS58>        wallet that would pay for the session (required, read-only balance lookup)
  --escrow <FLOP>         channel escrow (default 0.5)
  --max-mult <N>          fee-multiplier ceiling (default 15)
  --fee-safety <x>        fee multiple reserved for the open (default 2, as flop-fee-preflight)
  --min-reserve <FLOP>    free FLOP that must remain after the session (default 0.5, the runner's --min-reserve)
  --min-free <FLOP>       override: require at least this much free FLOP instead of the computed requirement
  --require-faucet        make a faucet that is not open/accepting a no-go (default: reported only, because after a refill lands the faucet no longer matters)
  --skip-faucet           do not read the faucet at all
  --no-live-fee           do not price the open live (queryInfo on a fake-signed call); use the offline model derived for the profiled call (fee_source "model-profiled")
  --session-dry-run       also run the session runner with --dry-run (never live) and require wouldSubmit:true
  --runner <path>         session runner script for --session-dry-run (default $FLOP_SESSION_RUNNER)
  --runner-arg <arg>      extra runner argument, repeatable (e.g. --runner-arg=--directory); --dry-run is always added, and key/live flags are refused
  --session-timeout-sec   kill the dry-run after N seconds (default 900)
  --rpc <urls>            comma-separated RPC endpoints (default wss://testnet.flop.network,https://testnet.flop.network)
  --log <path>            also append the result (redacted) to this JSONL file
  --help

stdout is one JSON object: { go, exit_code, reasons[], checks{ balance, fee_multiplier, faucet, session_dry_run }, submitted:false, ... }
exit codes: 0 go (every gating check passed), 10 no-go (see reasons), 2 error (bad argument or the chain could not be read)
Read-only: no keystore, no signing, no transaction, no claim POST.`;

// Flags that would make a runner sign or leave dry-run mode. They are refused even if passed through --runner-arg.
const FORBIDDEN_RUNNER_ARG = /^--(keystore|password|password-env|password-file|signer|suri|mnemonic|seed|live|no-dry-run|dry-run=false|test-fake-cli|mock-cli)\b/i;

const flopArg = (name, text) => { try { parseFlop(text); } catch { throw new Error("invalid FLOP amount for " + name + ": " + text); } return text; };
const posNum = (name, text) => { const v = Number(text); if (text === "" || !Number.isFinite(v) || v <= 0) throw new Error("invalid value for " + name + ": " + text); return v; };

export function parsePreArmArgs(argv, env = process.env) {
  const o = { address: null, ...DEFAULTS, minFree: null, requireFaucet: false, skipFaucet: false, liveFee: true, sessionDryRun: false, runner: env.FLOP_SESSION_RUNNER || null, runnerArgs: [], rpc: [], log: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--address") o.address = next();
    else if (a === "--escrow") o.escrow = flopArg(a, next());
    else if (a === "--max-mult") o.maxMult = posNum(a, next());
    else if (a === "--fee-safety") o.feeSafety = posNum(a, next());
    else if (a === "--min-reserve") o.minReserve = flopArg(a, next());
    else if (a === "--min-free") o.minFree = flopArg(a, next());
    else if (a === "--require-faucet") o.requireFaucet = true;
    else if (a === "--skip-faucet") o.skipFaucet = true;
    else if (a === "--no-live-fee") o.liveFee = false;
    else if (a === "--session-dry-run") o.sessionDryRun = true;
    else if (a === "--runner") o.runner = next();
    else if (a === "--runner-arg") { const v = next(); if (FORBIDDEN_RUNNER_ARG.test(v)) throw new Error("refused runner argument " + v.split("=")[0]); o.runnerArgs.push(v); }
    else if (a.startsWith("--runner-arg=")) { const v = a.slice("--runner-arg=".length); if (FORBIDDEN_RUNNER_ARG.test(v)) throw new Error("refused runner argument " + v.split("=")[0]); o.runnerArgs.push(v); }
    else if (a === "--session-timeout-sec") o.sessionTimeoutSec = posNum(a, next());
    else if (a === "--rpc") o.rpc.push(next());
    else if (a === "--log") o.log = next();
    else if (a === "--help" || a === "-h") return { help: true };
    else throw new Error("unknown argument " + a);
  }
  if (!o.address) throw new Error("--address is required");
  if (o.requireFaucet && o.skipFaucet) throw new Error("--require-faucet and --skip-faucet conflict");
  if (o.sessionDryRun && !o.runner) throw new Error("--session-dry-run needs --runner <path> (or $FLOP_SESSION_RUNNER)");
  o.endpoints = parseEndpoints(o.rpc.join(","));
  return o;
}

/** fee_source label when no live price is used: the offline model derived for the openChannelWithProfiledOffer call (fee-model.mjs). */
export const OFFLINE_SOURCE = "model-profiled";

const toPlanck = (flop) => BigInt(Math.round(flop * 1e9)) * 10n ** 9n;

/** Free FLOP needed for escrow + reserved open fee + post-session reserve, at a given multiplier. Pure, in plancks. */
export function requiredFree(o, multiplier, model = DEFAULT_FEE_MODEL) {
  if (o.minFree != null) return parseFlop(o.minFree);
  const fee = toPlanck(estimateOpenFee(multiplier, model));
  return parseFlop(o.escrow) + (fee * BigInt(Math.round(o.feeSafety * 1000))) / 1000n + parseFlop(o.minReserve);
}

/** Check 1. The requirement is taken at the multiplier CEILING, so a pass means the session can fit at any multiplier the gate accepts. */
export function checkBalance(freePlanck, reading, o) {
  const model = reading.feeModel || DEFAULT_FEE_MODEL;
  const atCeiling = requiredFree(o, o.maxMult, model);
  const now = requiredFree(o, reading.multiplier, model);
  const pass = freePlanck >= atCeiling;
  return { pass, fee_source: reading.feeModel ? reading.feeSource : OFFLINE_SOURCE, free_flop: formatFlop(freePlanck), required_at_ceiling_flop: formatFlop(atCeiling), required_now_flop: formatFlop(now), shortfall_flop: pass ? "0.000000" : formatFlop(atCeiling - freePlanck), escrow_flop: o.escrow, reasons: pass ? [] : ["balance_below_required"] };
}

/**
 * Check 2. est_open_fee_flop is the live profiled fee when the reading carries one (reading.openFee, plancks, with reading.feeSource), otherwise the offline model.
 * est_open_fee_model_flop always shows the offline model at the same multiplier so the two can be compared.
 */
export function checkMultiplier(reading, o, model = DEFAULT_FEE_MODEL) {
  const pass = reading.multiplier <= o.maxMult;
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  const modelFee = estimateOpenFee(reading.multiplier, model);
  const live = typeof reading.openFee === "bigint" && reading.openFee > 0n;
  const fee = live ? Number(reading.openFee) / 1e18 : modelFee;
  return { pass, multiplier: reading.multiplier, max_mult: o.maxMult, est_open_fee_flop: r6(fee), fee_source: live ? reading.feeSource : OFFLINE_SOURCE, est_open_fee_model_flop: r6(modelFee), ...(reading.feeProblem ? { fee_problem: reading.feeProblem } : {}), block: reading.block ?? null, reasons: pass ? [] : ["fee_multiplier_above_max"] };
}

/** Check 3. Gating only with --require-faucet. */
export function checkFaucet(snap, o) {
  if (o.skipFaucet) return { pass: true, gating: false, skipped: true, reasons: [] };
  const lim = snap && snap.limits; const bad = !lim || lim.error;
  const verdict = bad ? "unreadable" : lim.verdict;
  const healthy = !bad && lim.verdict === "open_accepting";
  const detail = { verdict, queue: bad ? null : lim.queue, pending_grants: bad ? null : lim.pending_grants, async_claims: snap && snap.chain && !snap.chain.error ? snap.chain.async_claims : null, origin_reached: snap && snap.health && !snap.health.error ? snap.health.origin_reached : null, minimum_refill_spend_flop: snap && snap.chain && !snap.chain.error ? snap.chain.minimum_refill_spend_flop : null };
  return { pass: o.requireFaucet ? healthy : true, healthy, gating: !!o.requireFaucet, ...detail, reasons: !healthy && o.requireFaucet ? ["faucet_" + verdict] : [] };
}

/** Check 4. Input: the runner's exit code and parsed summary JSON (or null). */
export function checkSessionDryRun(run) {
  if (!run) return { pass: false, ran: false, reasons: ["session_dry_run_not_run"] };
  const s = run.summary;
  if (run.timedOut) return { pass: false, ran: true, exit: run.exit, reasons: ["session_dry_run_timeout"] };
  if (run.exit !== 0 || !s) return { pass: false, ran: true, exit: run.exit, reasons: ["session_dry_run_failed"], stderr_tail: run.stderrTail || null };
  const ch = (s.checks && s.checks.offers && s.checks.offers.chosen) || null;
  const pass = s.wouldSubmit === true;
  const blockers = Array.isArray(s.blockers) ? s.blockers : typeof s.decision === "string" ? (s.decision.split("NOT submittable now:")[1] || "").replace(/\(.*$/, "").split(",").map((x) => x.trim()).filter(Boolean) : [];
  return { pass, ran: true, exit: run.exit, would_submit: !!s.wouldSubmit, decision: typeof s.decision === "string" ? redactString(s.decision).slice(0, 240) : null, runner_blockers: blockers, offer: ch ? { miner: ch.name || null, min_escrow_flop: ch.minEscrowFlop ?? null, blocks_to_expiry: ch.blocksToExpiry ?? null } : null, valid_offers: s.checks && s.checks.offers ? s.checks.offers.validCount ?? null : null, reasons: pass ? [] : ["session_dry_run_would_not_submit"] };
}

/** Spawn the runner with --dry-run ONLY. The runner is the only child process this tool ever starts. */
export function runSessionDryRun({ runner, args = [], timeoutSec = DEFAULTS.sessionTimeoutSec, spawnImpl = spawn, execPath = process.execPath }) {
  const argv = [runner, "--dry-run", ...args];
  if (!argv.includes("--dry-run") || args.some((a) => FORBIDDEN_RUNNER_ARG.test(a))) throw new Error("refusing to start the runner outside --dry-run");
  return new Promise((resolve) => {
    const child = spawnImpl(execPath, argv, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FLOP_PW_V2: undefined } });
    let out = "", err = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch { /* gone */ } }, timeoutSec * 1000);
    child.stdout.on("data", (d) => { out += d; if (out.length > 4_000_000) out = out.slice(-4_000_000); });
    child.stderr.on("data", (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ exit: 2, summary: null, timedOut, stderrTail: redactString(String(e.message)).slice(-300) }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      let summary = null;
      try { summary = JSON.parse(out); } catch { const i = out.indexOf("{"); if (i >= 0) { try { summary = JSON.parse(out.slice(i)); } catch { /* not json */ } } }
      resolve({ exit: code, summary, timedOut, stderrTail: redactString(err.slice(-300)) });
    });
  });
}

/**
 * Run the chain. Injected: readChain() -> { free (plancks bigint), multiplier, block }, readFaucet() -> snapshot, runSession() -> run result.
 * Chain read failure is an ERROR (exit 2): without a balance and multiplier there is no honest verdict.
 */
export async function preArm({ readChain, readFaucet, runSession, o, now = Date.now }) {
  const started = now();
  const out = { tool: "flop-pre-arm", at: new Date(started).toISOString(), address: o.address, escrow_flop: o.escrow, max_mult: o.max_mult ?? o.maxMult, submitted: false, claim_sent: false, go: false, exit_code: EXIT.NO_GO, reasons: [], checks: {} };
  let chain;
  try { chain = await readChain(); }
  catch (e) { out.exit_code = EXIT.ERROR; out.error = redactString(String((e && e.message) || e)).slice(0, 160); out.reasons = ["chain_unreadable"]; return out; }
  out.finalized_block = chain.block ?? null;
  out.fee_source = chain.openFee !== undefined && chain.feeSource ? chain.feeSource : OFFLINE_SOURCE;
  out.checks.balance = checkBalance(chain.free, chain, o);
  out.checks.fee_multiplier = checkMultiplier(chain, o);
  if (o.skipFaucet) out.checks.faucet = checkFaucet(null, o);
  else { let snap = null; try { snap = await readFaucet(); } catch { snap = null; } out.checks.faucet = checkFaucet(snap, o); }
  if (o.sessionDryRun) {
    // Skip the (slow) runner when a cheaper gate already says no: its verdict could not change the answer.
    const cheap = [out.checks.balance, out.checks.fee_multiplier, out.checks.faucet].every((c) => c.pass);
    if (!cheap) out.checks.session_dry_run = { pass: false, ran: false, skipped: true, reasons: ["skipped_earlier_gate_failed"], note: "run it by hand to inspect offers: it is read-only" };
    else out.checks.session_dry_run = checkSessionDryRun(await runSession());
  }
  for (const [name, c] of Object.entries(out.checks)) if (!c.pass && !(c.skipped && c.reasons[0] === "skipped_earlier_gate_failed")) out.reasons.push(...c.reasons);
  const gating = Object.values(out.checks).filter((c) => c.gating !== false);
  const fails = gating.filter((c) => !c.pass);
  out.go = fails.length === 0;
  out.exit_code = out.go ? EXIT.GO : EXIT.NO_GO;
  out.elapsed_ms = now() - started;
  return out;
}

/**
 * Live open fee at the same finalized head the multiplier was read at: the real openChannelWithProfiledOffer call, fake-signed and priced with queryInfo
 * (open-pricing.mjs, the code flop-fee-preflight uses). Never throws: on any failure it returns { feeProblem } and the caller uses the offline model.
 * Returns { openFee (plancks), feeSource, feeModel } where feeModel = { a, b, source } is derived from the same reading, so the requirement at the
 * ceiling follows the live call too. A placeholder-only quote is NOT used (it runs about 27% low): that case falls back to the offline model.
 */
export async function liveOpenFee({ api, at, head, header, address, nonce, escrow, raw, multiplier, quote = quoteOpenFee }) {
  try {
    let blockMs = 6000n;
    try { blockMs = BigInt(at.consts.babe.expectedBlockTime.toString()) || blockMs; } catch { /* default */ }
    const maxDurationBlocks = (1200n * 1000n + blockMs - 1n) / blockMs;
    const q = await quote({ api, at, address, head, header, nonce, escrow, maxDurationBlocks });
    if (q.feeSource === FEE_SOURCE.FALLBACK) return { feeProblem: "only the forceOpen placeholder priced (" + Object.keys(q.problems || {}).join(",") + "); using the offline profiled model" };
    if (!(multiplier > 0)) return { feeProblem: "multiplier is 0, cannot derive a slope; using the offline profiled model" };
    const feeModel = q.feeDetails ? liveModel(q.feeDetails, raw)
      : { a: DEFAULT_FEE_MODEL.a, b: (Number(q.fee) / 1e18 - DEFAULT_FEE_MODEL.a) / multiplier, source: "live-scaled" };
    return { openFee: q.fee, feeSource: q.feeSource, feeModel };
  } catch (e) { return { feeProblem: redactString(String((e && e.message) || e)).slice(0, 120) }; }
}

/** Reader on FailoverRpc: finalized free balance (highest of 2 finalized heads) and nextFeeMultiplier at that head. Read-only. */
export function makeChainReader({ rpcs, highestFinalized, address, liveFee = true, escrow = parseFlop(DEFAULTS.escrow), quote = quoteOpenFee }) {
  return async () => {
    const probe = await highestFinalized(rpcs);
    const winner = rpcs[probe.best.slot];
    return winner.call(async (api) => {
      const hash = await api.rpc.chain.getFinalizedHead();
      const header = await api.rpc.chain.getHeader(hash);
      if (header.number.toNumber() < probe.best.number) throw new Error("stale finalized head " + header.number.toNumber() + " < " + probe.best.number + " (lagging node)");
      const at = await api.at(hash);
      const account = await at.query.system.account(address);
      const raw = BigInt((await at.query.transactionPayment.nextFeeMultiplier()).toString());
      const reading = { block: header.number.toNumber(), free: BigInt(account.data.free.toString()), multiplier: multiplierToNumber(raw) };
      if (liveFee) Object.assign(reading, await liveOpenFee({ api, at, head: hash, header, address, nonce: account.nonce, escrow, raw, multiplier: reading.multiplier, quote }));
      return reading;
    }, "pre-arm chain read");
  };
}

async function main(argv = process.argv.slice(2)) {
  const o = parsePreArmArgs(argv);
  if (o.help) { console.log(PREARM_USAGE); return EXIT.GO; }
  const { ApiPromise, WsProvider, HttpProvider } = await import("@polkadot/api");
  const { FailoverRpc, highestFinalized } = await import("./rpc.mjs");
  const mk = (i) => new FailoverRpc({ ApiPromise, WsProvider, HttpProvider, endpoints: o.endpoints, startIndex: i, label: "pre-arm" + i, maxAttempts: 4, connectTimeoutMs: 10000 });
  const rpcs = [mk(0), mk(1)];
  try {
    if (o.liveFee) { const { cryptoWaitReady } = await import("@polkadot/util-crypto"); await cryptoWaitReady(); }
    const res = await preArm({
      o,
      readChain: makeChainReader({ rpcs, highestFinalized, address: o.address, liveFee: o.liveFee, escrow: parseFlop(o.escrow) }),
      readFaucet: () => snapshot(),
      runSession: () => runSessionDryRun({ runner: o.runner, args: o.runnerArgs, timeoutSec: o.sessionTimeoutSec }),
    });
    res.rpc_used = rpcs[0].endpoint;
    const safe = redact(res);
    if (o.log) appendJsonl(o.log, { kind: "pre_arm", ...safe });
    console.log(JSON.stringify(safe));
    return res.exit_code;
  } finally {
    await Promise.all(rpcs.map((r) => r.close()));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => { process.exitCode = c; }, (e) => {
    console.error(JSON.stringify({ ok: false, go: false, error: redactString(String((e && e.message) || e)).slice(0, 160), submitted: false, claim_sent: false }));
    process.exitCode = EXIT.ERROR;
  });
}
