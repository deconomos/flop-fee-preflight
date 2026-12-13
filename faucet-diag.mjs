#!/usr/bin/env node
// faucet-diag: read-only FLOP Testnet faucet status. One GET /limits, no claim, no key, no signing.
import { fetchFaucetLimits, FAUCET_URL } from "./faucet.mjs";
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) { console.log("usage: faucet-diag [--url " + FAUCET_URL + "] [--json]\nexit 0 accepting, 10 not accepting / queue full, 2 error"); process.exit(0); }
const json = argv.includes("--json");
const ui = argv.indexOf("--url");
try {
  const r = await fetchFaucetLimits(ui >= 0 ? { base: argv[ui + 1] } : {});
  if (json) console.log(JSON.stringify(r));
  else for (const [k, v] of Object.entries(r)) console.log(k.padEnd(30) + (typeof v === "object" ? JSON.stringify(v) : v));
  process.exitCode = r.accepting ? 0 : 10;
} catch (e) { console.error(JSON.stringify({ ok: false, error: String(e && e.message || e) })); process.exit(2); }
