#!/usr/bin/env node
// flop-fee-windows: read-only history of the FLOP Testnet fee multiplier. Never loads a key, never signs, never submits.
import { ApiPromise, WsProvider, HttpProvider } from "@polkadot/api";
import { FailoverRpc } from "./rpc.mjs";
import { USAGE, analyze, formatTime, parseWindowsArgs, sampleHistory, zoneLabel } from "./fee-windows.mjs";

const f = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

function render(rep) {
  const L = [];
  L.push(`fee multiplier, ${rep.from} to ${rep.to} (${rep.samples} samples)`);
  const m = rep.multiplier, o = rep.openFeeFlop;
  L.push(`  multiplier  min ${f(m.min)}x  p25 ${f(m.p25)}x  median ${f(m.median)}x  p75 ${f(m.p75)}x  max ${f(m.max)}x`);
  L.push(`  open fee    min ${f(o.min, 4)}  median ${f(o.median, 4)}  max ${f(o.max, 4)} FLOP`);
  L.push(`  <= ${rep.thresholds.cheap}x: ${rep.thresholds.cheapSamples}/${rep.samples}   <= ${rep.thresholds.ok}x: ${rep.thresholds.okSamples}/${rep.samples}`);
  L.push(`  lowest  ${f(rep.min.mult)}x at ${rep.min.at}`, `  highest ${f(rep.max.mult)}x at ${rep.max.at}`);
  const hrs = (list) => list.map((h) => `${String(h.hour).padStart(2, "0")}:00 (median ${f(h.median, 1)}x, n=${h.n})`).join(", ");
  L.push(`cheapest hours (${rep.tz}): ${hrs(rep.bestHours)}`, `priciest hours (${rep.tz}): ${hrs(rep.worstHours)}`);
  if (rep.sharpest.drop) L.push(`sharpest drop: ${f(rep.sharpest.drop.fromMult, 1)}x -> ${f(rep.sharpest.drop.toMult, 1)}x, ${rep.sharpest.drop.from} -> ${rep.sharpest.drop.to}`);
  if (rep.sharpest.rise) L.push(`sharpest rise: ${f(rep.sharpest.rise.fromMult, 1)}x -> ${f(rep.sharpest.rise.toMult, 1)}x, ${rep.sharpest.rise.from} -> ${rep.sharpest.rise.to}`);
  L.push(rep.cheapRuns.length ? `runs at <= ${rep.thresholds.cheap}x: ` + rep.cheapRuns.map((r) => `${r.start} -> ${r.end} (min ${f(r.minMult)}x)`).join("; ") : `no run at <= ${rep.thresholds.cheap}x in this range`);
  return L.join("\n");
}

async function main() {
  const o = parseWindowsArgs(process.argv.slice(2));
  if (o.help) { console.log(USAGE); return; }
  const rpc = new FailoverRpc({ ApiPromise, WsProvider, HttpProvider, endpoints: o.endpoints, label: "fee-windows", maxAttempts: 10, log: (m) => !o.json && console.error(m) });
  try {
    const run = await sampleHistory({ rpc, hours: o.hours, stepMinutes: o.stepMinutes });
    if (!run.samples.length) throw new Error("no readable samples (state pruned?)");
    const rep = analyze(run.samples, { tz: o.tz });
    const series = run.samples.filter((x) => !x.pruned).map((x) => ({ block: x.block, tsMs: x.tsMs, utc: new Date(x.tsMs).toISOString(), mult: x.mult }));
    const out = { ...rep, series, endpoint: rpc.endpoint, headBlock: run.headBlock, avgBlockMs: Math.round(run.blockMs), requested: { hours: o.hours, stepMinutes: o.stepMinutes }, pruned: run.prunedAtMs ? formatTime(run.prunedAtMs, o.tz) : null, rpc_stats: run.rpc, zone: zoneLabel(Date.now(), o.tz), submitted: false };
    console.log(o.json ? JSON.stringify(out) : render(rep));
  } finally {
    await rpc.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e), submitted: false }));
  process.exit(2);
});
