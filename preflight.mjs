#!/usr/bin/env node
// flop-fee-preflight: read-only check to run BEFORE any channel open (openChannelWithProfiledOffer / openChannelWithOffer / forceOpen).
// It never loads a keystore, never signs with a real key and never submits a transaction.
import { ApiPromise, WsProvider, HttpProvider } from "@polkadot/api";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { decide, formatFlop, multiplierToNumber, parseFlop } from "./lib.mjs";
import { FailoverRpc, OFFICIAL_RPC, highestFinalized, parseEndpoints } from "./rpc.mjs";
import { fetchFaucetLimits } from "./faucet.mjs";
import { quoteOpenFee } from "./open-pricing.mjs";

const USAGE = `usage: flop-fee-preflight --address <SS58> [options]

  --address <SS58>        wallet that would pay for the open (required)
  --escrow <FLOP>         channel escrow you plan to lock (default 3)
  --rpc <urls>            comma-separated RPC endpoints, tried in order with reconnect + failover on 1006 / timeout /
                          rate limit (default wss://testnet.flop.network,https://testnet.flop.network)
  --faucet-check          also GET https://faucet.flop.network/limits (read-only) and add a "faucet" block
  --fee-safety <x>        multiply the live fee by x for the reserve (default 2)
  --reserve-floor <FLOP>  never reserve less than this for fees (default 0)
  --max-multiplier <x>    skip when nextFeeMultiplier is above x (default 20)
  --max-duration-seconds  session duration used for the forceOpen placeholder fallback (default 1200)
  --json                  print one JSON object only

exit codes: 0 safe to open, 10 skip (do not submit), 2 error`;

function parseArgs(argv) {
  const o = { escrow: "3", rpc: OFFICIAL_RPC.join(","), faucetCheck: false, feeSafety: 2, reserveFloor: "0", maxMultiplier: 20, maxDuration: 1200, json: false, address: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--address") o.address = next();
    else if (a === "--escrow") o.escrow = next();
    else if (a === "--rpc") o.rpc = next();
    else if (a === "--faucet-check") o.faucetCheck = true;
    else if (a === "--fee-safety") o.feeSafety = Number(next());
    else if (a === "--reserve-floor") o.reserveFloor = next();
    else if (a === "--max-multiplier") o.maxMultiplier = Number(next());
    else if (a === "--max-duration-seconds") o.maxDuration = Number(next());
    else if (a === "--json") o.json = true;
    else if (a === "--help" || a === "-h") { console.log(USAGE); process.exit(0); }
    else throw new Error(`unknown argument ${a}`);
  }
  if (!o.address) throw new Error("--address is required");
  o.endpoints = parseEndpoints(o.rpc);
  for (const k of ["feeSafety", "maxMultiplier", "maxDuration"]) {
    if (!Number.isFinite(o[k]) || o[k] <= 0) throw new Error(`invalid value for ${k}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const escrow = parseFlop(o.escrow);
  const reserveFloor = parseFlop(o.reserveFloor);
  await cryptoWaitReady();
  // Two independent connections: the public RPC is load balanced and nodes lag each other, so take the highest finalized head.
  const mk = (i) => new FailoverRpc({ ApiPromise, WsProvider, HttpProvider, endpoints: o.endpoints, startIndex: i, label: "rpc" + i });
  const rpcs = [mk(0), mk(1)];
  try {
    const probe = await highestFinalized(rpcs);
    const winner = rpcs[probe.best.slot];
    const minHead = probe.best.number;
    const read = await winner.call(async (api) => {
    const head = await api.rpc.chain.getFinalizedHead();
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    if (header.number.toNumber() < minHead) throw new Error("stale finalized head " + header.number.toNumber() + " < " + minHead + " (lagging node)");
    const account = await at.query.system.account(o.address);
    const bestAccount = await api.query.system.account(o.address);
    const finalizedFree = BigInt(account.data.free.toString());
    const bestFree = BigInt(bestAccount.data.free.toString());
    const multiplierRaw = BigInt((await at.query.transactionPayment.nextFeeMultiplier()).toString());

    // The open is priced on the call the official CLI/SDK really submits (openChannelWithProfiledOffer, plus openChannelWithOffer; max wins)
    // via queryInfo on a fake-signed extrinsic. The old forceOpen placeholder quoted ~37% low at 46x and is now only a fallback. Never dispatched.
    const blockMs = BigInt(at.consts.babe.expectedBlockTime.toString());
    const maxDurationBlocks = (BigInt(o.maxDuration) * 1000n + blockMs - 1n) / blockMs;
    const quote = await quoteOpenFee({ api, at, address: o.address, head, header, nonce: account.nonce, escrow, maxDurationBlocks });
    return { header, finalizedFree, bestFree, multiplierRaw, fee: quote.fee, quote };
    }, "preflight read");
    const { header, finalizedFree, bestFree, multiplierRaw, fee, quote } = read;
    const verdict = decide({
      finalizedFree, bestFree, escrow, fee,
      multiplier: multiplierToNumber(multiplierRaw),
      feeSafety: o.feeSafety, reserveFloor, maxMultiplier: o.maxMultiplier,
    });
    const out = {
      finalized_block: header.number.toString(),
      finalized_heads_checked: probe.numbers,
      rpc_used: winner.endpoint,
      rpc_stats: { reconnects: rpcs.reduce((n, r) => n + Math.max(0, r.stats.connects - 1), 0), retries: rpcs.reduce((n, r) => n + r.stats.retries, 0), failovers: rpcs.reduce((n, r) => n + r.stats.failovers, 0) },
      finalized_free_flop: formatFlop(finalizedFree),
      best_free_flop: formatFlop(bestFree),
      next_fee_multiplier: multiplierToNumber(multiplierRaw),
      live_fee_flop: formatFlop(fee),
      fee_source: quote.feeSource,
      fee_by_call_flop: Object.fromEntries(Object.entries(quote.byCall).map(([k, v]) => [k, formatFlop(v)])),
      placeholder_fee_flop: quote.placeholderFee === null ? null : formatFlop(quote.placeholderFee),
      ...(Object.keys(quote.problems).length ? { fee_problems: quote.problems } : {}),
      escrow_flop: formatFlop(escrow),
      reserve_flop: formatFlop(verdict.reserve),
      required_flop: formatFlop(verdict.required),
      max_safe_escrow_flop: formatFlop(verdict.maxSafeEscrow),
      ok: verdict.ok,
      skip: verdict.skip,
      submitted: false,
    };
    if (o.faucetCheck) { try { out.faucet = await fetchFaucetLimits(); } catch (e) { out.faucet = { error: String(e.message).slice(0, 100) }; } }
    if (o.json) console.log(JSON.stringify(out));
    else {
      for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(22)} ${typeof v === "object" ? JSON.stringify(v) : v}`);
      console.log(verdict.ok ? "\nOK to open." : `\nSKIP: ${verdict.skip}. Do not submit the open.`);
    }
    process.exitCode = verdict.ok ? 0 : 10;
  } finally {
    await Promise.all(rpcs.map((r) => r.close()));
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: String(e && e.message || e), submitted: false }));
  process.exit(2);
});

