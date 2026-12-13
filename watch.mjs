#!/usr/bin/env node
// flop-fee-watch: read-only cheap-window watcher. Never loads a key, never signs, never submits.
// exit 0 = window open and the open fits, 2 = threshold not met / timed out / unreachable, 1 = error.
import { ApiPromise, WsProvider, HttpProvider } from "@polkadot/api";
import { FailoverRpc } from "./rpc.mjs";
import { EXIT, WATCH_USAGE, makeMultiplierReader, parseWatchArgs, watchFee } from "./watch-fee.mjs";

const stamp = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false }) + " ET";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const o = parseWatchArgs(process.argv.slice(2));
  if (o.help) { console.log(WATCH_USAGE); return EXIT.OPEN; }
  const rpc = new FailoverRpc({ ApiPromise, WsProvider, HttpProvider, endpoints: o.endpoints, label: "fee-watch", maxAttempts: 4, connectTimeoutMs: 10000, log: (m) => !o.json && console.error(m) });
  const onSample = (s) => {
    if (o.json) return;
    if (s.error) console.log("read error " + s.consecutive + ": " + s.error);
    else console.log(stamp(s.atMs) + "  block " + s.block + "  " + s.multiplier.toFixed(2) + "x  est open fee " + s.fee.toFixed(4) + " FLOP  " + (s.ok ? "WINDOW OPEN" : "waiting (" + s.reasons.join(", ") + ")"));
  };
  try {
    const res = await watchFee({ readMultiplier: makeMultiplierReader(rpc), sleep, o, onSample });
    const out = { ...res, rpc_used: rpc.endpoint, rpc_stats: { reconnects: Math.max(0, rpc.stats.connects - 1), retries: rpc.stats.retries, failovers: rpc.stats.failovers } };
    if (o.json) console.log(JSON.stringify(out));
    else console.log(res.status === "open" ? "OPEN: multiplier " + res.multiplier + "x is at or below the ceiling. Run flop-fee-preflight next, then open." : "exit " + res.exit_code + ": " + res.status + (res.error ? " (" + res.error + ")" : "") + (res.reasons && res.reasons.length ? " [" + res.reasons.join(", ") + "]" : ""));
    return res.exit_code;
  } finally {
    await rpc.close();
  }
}

main().then((code) => { process.exitCode = code; }, (e) => {
  console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e), submitted: false }));
  process.exitCode = EXIT.ERROR;
});
