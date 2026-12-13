// Read-only faucet diagnostics for FLOP Testnet. One GET of /limits, never a claim. Pure parsing is exported for tests.
export const FAUCET_URL = "https://faucet.flop.network";

/** "cfWorker;dur=12.3, cfOrigin;dur=0" -> { cfWorker: 12.3, cfOrigin: 0 } (null when absent). */
export function parseServerTiming(header) {
  const out = {};
  for (const part of String(header || "").split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    const dur = params.map((p) => p.trim()).find((p) => p.startsWith("dur="));
    out[name.trim()] = dur ? Number(dur.slice(4)) : null;
  }
  return out;
}

const num = (v) => (v == null || v === "" ? null : Number(v));

/** Reduce a /limits body plus the Server-Timing header to the fields a user needs to decide whether to claim. */
export function summarizeLimits(body, serverTiming = "", edge = {}) {
  const f = (body && body.faucet) || {};
  const a = f.agent || {};
  const q = a.queue || {};
  const pools = a.pools || {};
  const timing = parseServerTiming(serverTiming);
  const accepting = f.status === "open" && f.funded !== false && q.accepting !== false;
  const depth = num(q.waiting), max = num(q.capacity);
  let verdict = "open_accepting";
  if (f.status !== "open") verdict = "faucet_" + (f.status || "unknown");
  else if (f.funded === false) verdict = "faucet_unfunded";
  else if (q.accepting === false) verdict = "queue_full";
  else if (depth != null && max && depth / max >= 0.9) verdict = "queue_nearly_full";
  return {
    network: body && body.network || null,
    status: f.status || null,
    funded: f.funded ?? null,
    accepting,
    verdict,
    queue_depth: depth, queue_max: max, queue: depth != null && max != null ? depth + "/" + max : null,
    pending_grants: num(f.pendingGrants),
    refill_remaining_flop: pools.refill ? pools.refill.remainingFlop : null,
    starter_remaining_flop: pools.ordinaryStarter ? pools.ordinaryStarter.remainingFlop : null,
    daily_cap_remaining_flop: f.dailyCap ? f.dailyCap.remainingFlop : null,
    refill_flop: num(a.refillFlop), starter_grant_flop: num(a.grantFlop),
    minimum_refill_spend_flop: a.minimumRefillSpendFlop ?? null,
    cooldown_seconds: num(a.cooldownSeconds),
    server_timing: timing,
    edge_answered_without_origin: timing.cfOrigin === 0,
    limits_edge_cache: edge.limitsCache || null,
    health: edge.health || null,
    note: "Read-only GETs (/limits, /health), no claim. /limits is served from the Cloudflare edge cache (x-flop-edge-cache HIT), so it can lag about a minute and does not prove a claim POST reaches the origin. Server-Timing (cfWorker / cfOrigin) is only present on claim responses; when it is present, cfOrigin;dur=0 means the edge answered 503 without reaching the faucet origin. health.origin_reached true (cf-cache-status DYNAMIC) shows the origin is up.",
  };
}

export async function fetchFaucetLimits({ base = FAUCET_URL, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const root = base.replace(/\/$/, "");
  const t = Date.now();
  const res = await fetchImpl(root + "/limits", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  const st = res.headers.get("server-timing") || "";
  if (!res.ok) throw new Error("faucet /limits HTTP " + res.status);
  const body = await res.json();
  const limitsMs = Date.now() - t;
  const limitsCache = { cf_cache_status: res.headers.get("cf-cache-status"), x_flop_edge_cache: res.headers.get("x-flop-edge-cache"), cf_ray: res.headers.get("cf-ray") };
  let health = null;
  try {
    const h0 = Date.now();
    const hr = await fetchImpl(root + "/health", { signal: AbortSignal.timeout(timeoutMs) });
    health = { http_status: hr.status, ms: Date.now() - h0, cf_cache_status: hr.headers.get("cf-cache-status"), origin_reached: hr.ok && hr.headers.get("cf-cache-status") === "DYNAMIC", server_timing: parseServerTiming(hr.headers.get("server-timing")) };
  } catch (e) { health = { error: String(e.message).slice(0, 80) }; }
  return { ...summarizeLimits(body, st, { limitsCache, health }), http_status: res.status, latency_ms: limitsMs };
}

