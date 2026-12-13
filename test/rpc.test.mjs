import test from "node:test";
import assert from "node:assert/strict";
import { FailoverRpc, parseEndpoints, isTransient, isRateLimit, backoffMs, highestFinalized, OFFICIAL_RPC } from "../rpc.mjs";

test("parseEndpoints: defaults, comma lists, dedupe, validation", () => {
  assert.deepEqual(parseEndpoints(undefined), OFFICIAL_RPC);
  assert.deepEqual(parseEndpoints("wss://a.example, wss://b.example,wss://a.example"), ["wss://a.example", "wss://b.example"]);
  assert.deepEqual(parseEndpoints("https://x.example/rpc"), ["https://x.example/rpc"]);
  assert.throws(() => parseEndpoints("ftp://nope"));
  assert.throws(() => parseEndpoints("wss://ok.example,notaurl"));
});

test("isTransient / isRateLimit classify the real failure texts", () => {
  for (const m of ["1006:: Abnormal Closure", "WebSocket is not connected", "Disconnected from wss://x", "-32999: rate limit", "preflight read timed out after 45000ms", "stale finalized head 5 < 6 (lagging node)"]) assert.equal(isTransient(new Error(m)), true, m);
  assert.equal(isTransient(new Error("Invalid SS58 address")), false);
  assert.equal(isRateLimit(new Error("-32999: Rate limit exceeded")), true);
  assert.equal(isRateLimit(new Error("1006")), false);
});

test("backoffMs grows exponentially, is capped and jittered within +-20%", () => {
  const mid = () => 0.5;
  assert.equal(backoffMs(0, 500, 15000, mid), 500);
  assert.equal(backoffMs(3, 500, 15000, mid), 4000);
  assert.equal(backoffMs(10, 500, 15000, mid), 15000);
  assert.equal(backoffMs(2, 500, 15000, () => 0), 1600);
  assert.equal(backoffMs(2, 500, 15000, () => 1), 2400);
});

// Fake polkadot classes: a provider per endpoint; behaviour scripted per endpoint.
function fakes(script) {
  const log = [];
  class WsProvider { constructor(url) { this.url = url; this.h = {}; } async connect() { log.push("connect " + this.url); if (script[this.url] && script[this.url].connectFails > 0) { script[this.url].connectFails--; throw new Error("1006:: Abnormal Closure"); } } on(ev, fn) { this.h[ev] = fn; } disconnect() { log.push("disc " + this.url); } }
  class HttpProvider { constructor(url) { this.url = url; } on() {} disconnect() {} }
  class ApiPromise { static async create({ provider }) { const a = new ApiPromise(); a.provider = provider; a.isConnected = true; a.rpc = {}; a.disconnect = async () => {}; return a; } }
  return { ApiPromise, WsProvider, HttpProvider, log };
}
const mk = (f, endpoints, extra = {}) => new FailoverRpc({ ApiPromise: f.ApiPromise, WsProvider: f.WsProvider, HttpProvider: f.HttpProvider, endpoints, backoffBaseMs: 1, callTimeoutMs: 500, connectTimeoutMs: 500, ...extra });

test("call reconnects and succeeds after a 1006 mid-read (single endpoint)", async () => {
  const f = fakes({}); const r = mk(f, ["wss://a.example"]); let n = 0;
  const v = await r.call(async () => { if (++n < 3) throw new Error("1006:: Abnormal Closure"); return 42; }, "read");
  assert.equal(v, 42); assert.equal(n, 3); assert.equal(r.stats.retries, 2); assert.equal(r.stats.connects, 3);
});

test("connect failure on the first endpoint fails over to the next", async () => {
  const f = fakes({ "wss://a.example": { connectFails: 99 } }); const r = mk(f, ["wss://a.example", "wss://b.example"]);
  const used = await r.call(async (api) => api.provider.url, "read");
  assert.equal(used, "wss://b.example"); assert.ok(r.stats.failovers >= 1);
});

test("a drop on one endpoint rotates to the next on retry; http endpoint works as fallback", async () => {
  const f = fakes({}); const r = mk(f, ["wss://a.example", "https://b.example"]); let n = 0; const seen = [];
  const v = await r.call(async (api) => { seen.push(api.provider.url); if (++n === 1) throw new Error("WebSocket is not connected"); return "ok"; }, "read");
  assert.equal(v, "ok"); assert.deepEqual(seen, ["wss://a.example", "https://b.example"]);
});

test("rate limit (-32999) retries without dropping the connection", async () => {
  const f = fakes({}); const r = mk(f, ["wss://a.example"]); let n = 0;
  const v = await r.call(async () => { if (++n < 2) throw new Error("-32999: rate limit"); return 7; }, "read");
  assert.equal(v, 7); assert.equal(r.stats.connects, 1); assert.equal(r.stats.rateLimited, 1);
});

test("non-transient errors are thrown immediately; persistent transient errors give up after maxAttempts", async () => {
  const f = fakes({}); const r = mk(f, ["wss://a.example"], { maxAttempts: 3 });
  await assert.rejects(r.call(async () => { throw new Error("Invalid SS58 address"); }, "read"), /Invalid SS58/);
  let n = 0;
  await assert.rejects(r.call(async () => { n++; throw new Error("1006:: Abnormal Closure"); }, "read"), /failed after 3 attempts/);
  assert.equal(n, 3);
});

test("a hung call is cut by the call timeout and retried on a fresh connection", async () => {
  const f = fakes({}); const r = mk(f, ["wss://a.example"], { callTimeoutMs: 50 }); let n = 0;
  const v = await r.call(async () => { if (++n === 1) await new Promise(() => {}); return "done"; }, "read");
  assert.equal(v, "done"); assert.equal(r.stats.connects, 2);
});

test("highestFinalized picks the highest head across connections", async () => {
  const f = fakes({}); const heads = [100, 103];
  const rpcs = [0, 1].map((i) => mk(f, ["wss://a.example"], { startIndex: 0 }));
  rpcs.forEach((r, i) => { const orig = r.api.bind(r); r.api = async () => { const a = await orig(); a.rpc = { chain: { getFinalizedHead: async () => ({ toHex: () => "0x" + i }), getHeader: async () => ({ number: { toNumber: () => heads[i] } }) } }; return a; }; });
  const h = await highestFinalized(rpcs);
  assert.deepEqual(h.numbers, [100, 103]); assert.equal(h.best.slot, 1);
});
