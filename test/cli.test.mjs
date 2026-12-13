import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
const run = (f, args) => spawnSync("node", [new URL("../" + f, import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 20000 });

test("preflight --help documents --rpc failover and --faucet-check, exit 0", () => {
  const r = run("preflight.mjs", ["--help"]); assert.equal(r.status, 0);
  assert.match(r.stdout, /comma-separated RPC endpoints/); assert.match(r.stdout, /--faucet-check/);
});
test("preflight without --address exits 2 and never submits", () => {
  const r = run("preflight.mjs", []); assert.equal(r.status, 2); assert.match(r.stderr, /"submitted":false/);
});
test("preflight rejects a malformed --rpc before connecting", () => {
  const r = run("preflight.mjs", ["--address", "5FLTYLwnrzvxvFTWH1upZqFenk2Gztoz9Qif6AMrLCmiFN3s", "--rpc", "ftp://x"]); assert.equal(r.status, 2); assert.match(r.stderr, /invalid RPC endpoint/);
});
test("faucet-diag --help exits 0", () => { const r = run("faucet-diag.mjs", ["--help"]); assert.equal(r.status, 0); assert.match(r.stdout, /usage: faucet-diag/); });
