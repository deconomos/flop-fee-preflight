// Multi-endpoint RPC failover for FLOP Testnet clients. No I/O of its own beyond the injected polkadot classes.
// Why: the public wss://testnet.flop.network endpoint drops connections with 1006 Abnormal Closure (flop-labs/network#3638) and
// rate-limits per-block reads (-32999). A read that needs one connection for longer than the gap between drops must reconnect,
// fail over to the next endpoint and run again. Reads here are idempotent, so retrying the whole closure is safe. Never use this
// wrapper to submit extrinsics: a dropped submit has an unknown outcome and must be reconciled from finalized state.
// The only official public Testnet RPC (flop.network/llms.txt): wss://testnet.flop.network, HTTP JSON-RPC at https://testnet.flop.network.
// The HTTP form is a stateless fallback (no websocket, so no 1006); it cannot subscribe, but every read here is a plain request.
export const OFFICIAL_RPC = ["wss://testnet.flop.network", "https://testnet.flop.network"];

export function parseEndpoints(text, fallback = OFFICIAL_RPC) {
  if (text == null || String(text).trim() === "") return [...fallback];
  const out = [];
  for (const raw of String(text).split(",")) {
    const u = raw.trim();
    if (!u) continue;
    if (!/^(wss?|https?):\/\/[^\s/]+(\/\S*)?$/.test(u)) throw new Error("invalid RPC endpoint (need ws(s):// or http(s)://): " + u);
    if (!out.includes(u)) out.push(u);
  }
  if (!out.length) throw new Error("no RPC endpoints given");
  return out;
}

const TRANSIENT = /1006|abnormal|disconnect|not connected|connection (closed|lost|reset)|-32999|rate.?limit|timed out|timeout|econnreset|econnrefused|socket hang up|stale finalized|\b50[234]\b|unknown block|header not found|state already discarded|too many/i;
const RATE = /-32999|rate.?limit|too many/i;
export const isTransient = (e) => TRANSIENT.test(String((e && e.message) || e));
export const isRateLimit = (e) => RATE.test(String((e && e.message) || e));
/** Exponential backoff with +-20% jitter: 500, 1000, 2000 ... capped. */
export function backoffMs(attempt, base = 500, cap = 15000, rnd = Math.random) {
  const raw = Math.min(cap, base * 2 ** attempt);
  return Math.round(raw * (0.8 + 0.4 * rnd()));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + " timed out after " + ms + "ms")), ms); })]).finally(() => clearTimeout(t));
};

export class FailoverRpc {
  constructor({ ApiPromise, WsProvider, HttpProvider = null, endpoints = OFFICIAL_RPC, startIndex = 0, connectTimeoutMs = 20000, callTimeoutMs = 45000, maxAttempts = 8, backoffBaseMs = 500, label = "rpc", log = () => {} }) {
    this.ApiPromise = ApiPromise; this.WsProvider = WsProvider; this.HttpProvider = HttpProvider; this.endpoints = endpoints; this.idx = startIndex % endpoints.length;
    this.connectTimeoutMs = connectTimeoutMs; this.callTimeoutMs = callTimeoutMs; this.maxAttempts = maxAttempts; this.backoffBaseMs = backoffBaseMs;
    this.label = label; this.log = log; this.gen = 0; this._api = null; this._prov = null; this._connecting = null; this._stale = false;
    this.stats = { connects: 0, drops: 0, retries: 0, failovers: 0, rateLimited: 0, lastErrors: [] };
  }
  get endpoint() { return this.endpoints[this.idx]; }
  _note(e) { const m = String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 110); this.stats.lastErrors.push(m); if (this.stats.lastErrors.length > 5) this.stats.lastErrors.shift(); }
  async _open() {
    let lastErr;
    for (let k = 0; k < this.endpoints.length; k++) {
      const ep = this.endpoints[this.idx]; let prov;
      try {
        const isHttp = /^https?:/.test(ep);
        if (isHttp && !this.HttpProvider) throw new Error("no HttpProvider injected for " + ep);
        prov = isHttp ? new this.HttpProvider(ep) : new this.WsProvider(ep, false);
        const api = await withTimeout((async () => { if (!isHttp) await prov.connect(); return this.ApiPromise.create({ provider: prov, noInitWarn: true }); })(), this.connectTimeoutMs, "connect " + ep);
        const gen = ++this.gen; this._stale = false;
        if (!isHttp) prov.on("disconnected", () => { if (this.gen === gen) { this._stale = true; this.stats.drops++; this.log(this.label + ": disconnected from " + ep); } });
        this._api = api; this._prov = prov; this.stats.connects++; return api;
      } catch (e) {
        lastErr = e; this._note(e); try { prov && prov.disconnect(); } catch { /* ignore */ }
        if (this.endpoints.length > 1) { this.idx = (this.idx + 1) % this.endpoints.length; this.stats.failovers++; this.log(this.label + ": failover to " + this.endpoint); }
      }
    }
    throw lastErr;
  }
  async api() {
    if (this._api && !this._stale && this._api.isConnected) return this._api;
    if (!this._connecting) this._connecting = this._open().finally(() => { this._connecting = null; });
    return this._connecting;
  }
  async _drop(gen) {
    if (gen !== this.gen || !this._api) return;
    const old = this._api; this._api = null; this._stale = true; this.gen++;
    if (this.endpoints.length > 1) { this.idx = (this.idx + 1) % this.endpoints.length; this.stats.failovers++; }
    withTimeout(old.disconnect(), 5000, "disconnect").catch(() => {});
  }
  /** Run fn(api) with reconnect, backoff and failover on 1006 / disconnect / timeout / rate limit. fn must be idempotent. */
  async call(fn, what = "rpc call") {
    let lastErr;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      let api;
      try { api = await this.api(); } catch (e) { lastErr = e; this._note(e); this.stats.retries++; await sleep(backoffMs(attempt, this.backoffBaseMs)); continue; }
      const gen = this.gen;
      try { return await withTimeout(Promise.resolve().then(() => fn(api)), this.callTimeoutMs, what); }
      catch (e) {
        lastErr = e;
        if (!isTransient(e)) throw e;
        this._note(e); this.stats.retries++;
        if (isRateLimit(e)) { this.stats.rateLimited++; await sleep(1500 * (attempt + 1)); }
        else { await this._drop(gen); await sleep(backoffMs(attempt, this.backoffBaseMs)); }
      }
    }
    throw new Error(what + " failed after " + this.maxAttempts + " attempts: " + String((lastErr && lastErr.message) || lastErr).slice(0, 160));
  }
  async close() { const a = this._api; this._api = null; this._stale = true; this.gen++; if (a) await withTimeout(a.disconnect(), 5000, "disconnect").catch(() => {}); }
}

/** Highest finalized head across n independent connections (public RPC nodes are load balanced and can lag each other). */
export async function highestFinalized(rpcs) {
  const reads = await Promise.all(rpcs.map((r, i) => r.call(async (api) => {
    const hash = await api.rpc.chain.getFinalizedHead();
    const num = (await api.rpc.chain.getHeader(hash)).number.toNumber();
    return { slot: i, hash: hash.toHex(), number: num, endpoint: r.endpoint };
  }, "finalized head")));
  const best = reads.reduce((a, b) => (b.number > a.number ? b : a));
  return { reads, best, numbers: reads.map((r) => r.number) };
}

