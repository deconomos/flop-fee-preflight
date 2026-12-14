#!/usr/bin/env node
// flop-fee-calibrate: read-only re-derivation of the offline open-fee model (fee-model.mjs PROFILED_CALIBRATION / DEFAULT_FEE_MODEL). New in 0.10.0.
// Prices the real openChannelWithProfiledOffer call at the finalized head (fake-signed queryInfo + queryFeeDetails, as flop-fee-preflight does) and prints
// the reading to paste into PROFILED_CALIBRATION, the model derived from it, and how far the shipped model is from it at the live multiplier.
// It never loads a key, never signs with a real key, never submits and never sends a claim.
import { pathToFileURL } from "node:url";
import { DEFAULT_FEE_MODEL, estimateOpenFee } from "./fee-windows.mjs";
import { liveModel } from "./fee-model.mjs";
import { OFFICIAL_RPC, parseEndpoints } from "./rpc.mjs";
import { multiplierToNumber } from "./lib.mjs";
import { quoteOpenFee } from "./open-pricing.mjs";

export const CALIBRATE_USAGE = `usage: flop-fee-calibrate --address <SS58> [--rpc <urls>] [--escrow <plancks, default 500000000000000000>]

Read-only. Prints one JSON object: the live queryFeeDetails split of the openChannelWithProfiledOffer fee, the model { a, b } derived from it,
the shipped DEFAULT_FEE_MODEL, and the drift between the shipped model and the live fee at the current multiplier.
exit codes: 0 ok, 2 error`;

/** Pure: turn a quote (from quoteOpenFee) and the raw multiplier into the calibration report. Throws when the quote has no fee split. */
export function calibrationReport({ block, multiplierRaw, quote, shipped = DEFAULT_FEE_MODEL }) {
  if (!quote || !quote.feeDetails) throw new Error("no queryFeeDetails split for the chosen call (cannot calibrate)");
  const derived = liveModel(quote.feeDetails, multiplierRaw);
  const m = multiplierToNumber(multiplierRaw);
  const live = Number(quote.fee) / 1e18, modelFee = estimateOpenFee(m, shipped);
  const pct = (x, y) => Math.round(((x - y) / y) * 1e5) / 1e3;
  return {
    block, multiplier: m, fee_source: quote.feeSource, call: quote.feeDetails.call,
    calibration: { block, multiplierRaw: String(multiplierRaw), baseFee: String(quote.feeDetails.baseFee), lenFee: String(quote.feeDetails.lenFee), adjustedWeightFee: "0x" + quote.feeDetails.adjustedWeightFee.toString(16) },
    derived_model: { a: derived.a, b: derived.b }, shipped_model: { a: shipped.a, b: shipped.b },
    live_fee_flop: live, shipped_model_fee_flop: modelFee, drift_pct: pct(modelFee, live), b_drift_pct: pct(shipped.b, derived.b), submitted: false,
  };
}

function parseArgs(argv) {
  const o = { address: null, rpc: OFFICIAL_RPC.join(","), escrow: 500000000000000000n, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--address") o.address = next(); else if (a === "--rpc") o.rpc = next();
    else if (a === "--escrow") o.escrow = BigInt(next()); else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error("unknown argument " + a);
  }
  if (!o.help && !o.address) throw new Error("--address is required");
  o.endpoints = parseEndpoints(o.rpc);
  return o;
}

async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.help) { console.log(CALIBRATE_USAGE); return 0; }
  const { ApiPromise, WsProvider, HttpProvider } = await import("@polkadot/api");
  const { cryptoWaitReady } = await import("@polkadot/util-crypto");
  const { FailoverRpc, highestFinalized } = await import("./rpc.mjs");
  await cryptoWaitReady();
  const mk = (i) => new FailoverRpc({ ApiPromise, WsProvider, HttpProvider, endpoints: o.endpoints, startIndex: i, label: "calibrate" + i });
  const rpcs = [mk(0), mk(1)];
  try {
    const probe = await highestFinalized(rpcs);
    const winner = rpcs[probe.best.slot];
    const out = await winner.call(async (api) => {
      const head = await api.rpc.chain.getFinalizedHead();
      const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
      if (header.number.toNumber() < probe.best.number) throw new Error("stale finalized head (lagging node)");
      const account = await at.query.system.account(o.address);
      const multiplierRaw = BigInt((await at.query.transactionPayment.nextFeeMultiplier()).toString());
      const quote = await quoteOpenFee({ api, at, address: o.address, head, header, nonce: account.nonce, escrow: o.escrow, maxDurationBlocks: 200n });
      return calibrationReport({ block: header.number.toNumber(), multiplierRaw, quote });
    }, "calibrate read");
    console.log(JSON.stringify(out));
    return 0;
  } finally { await Promise.all(rpcs.map((r) => r.close())); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 160), submitted: false })); process.exitCode = 2; });
}
