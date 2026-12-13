// Read-only refill diagnostics and a redacting claim-response logger for FLOP Testnet. No signer, no keystore, no claim POST.
//  - snapshot(): GET /limits, /health and /chain from the faucet (GET only; the fetch wrapper throws on any other method).
//  - recordClaim(): store a claim response you already have (status, a whitelist of headers, the body's error code) to a JSONL log.
// Everything written goes through redact(): Bearer values, receipt / token / signature / secret fields and JWT-looking or signature-sized
// strings never reach disk. Headers are an allow-list, so an unlisted header (Authorization, Set-Cookie, ...) is dropped, not masked.
import fs from "node:fs";
import path from "node:path";
import { FAUCET_URL, parseServerTiming, summarizeLimits } from "./faucet.mjs";

export const REDACTED = "[REDACTED]";
export const SENSITIVE_KEY = /(bearer|receipt|token|authori[sz]ation|signature|secret|password|passwd|mnemonic|seed|private|suri|api[-_ ]?key|cookie|credential|session[-_ ]?key|^sig$)/i;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const SIG_HEX = /0x[0-9a-fA-F]{128,}/g;
const KV_SECRET = /\b(receipt|token|secret|password|mnemonic|seed|signature)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Redact one string: Bearer values, JWTs, signature-sized hex and key=value secrets. */
export function redactString(s) {
  return String(s).replace(BEARER, "Bearer " + REDACTED).replace(JWT, REDACTED).replace(SIG_HEX, REDACTED).replace(KV_SECRET, (_m, k, sep) => k + sep + REDACTED);
}

/** Deep-redact any JSON-like value: sensitive keys lose their value, strings are scrubbed. Never mutates the input. */
export function redact(value, depth = 0) {
  if (depth > 8) return REDACTED;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) && v != null && v !== "" && typeof v !== "boolean" && typeof v !== "number" ? REDACTED : redact(v, depth + 1);
    return out;
  }
  return value;
}

// Headers worth keeping for edge-vs-origin diagnosis. Anything else is dropped.
export const HEADER_ALLOW = ["cf-ray", "server", "server-timing", "retry-after", "date", "content-type", "cf-cache-status", "x-flop-edge-cache", "x-flop-claims-enabled", "age", "via"];
export function pickHeaders(headers) {
  const get = headers && typeof headers.get === "function" ? (k) => headers.get(k) : (k) => { const h = headers || {}; const hit = Object.keys(h).find((x) => x.toLowerCase() === k); return hit ? h[hit] : null; };
  const out = {};
  for (const k of HEADER_ALLOW) { const v = get(k); if (v != null && v !== "") out[k] = redactString(String(v)).slice(0, 200); }
  return out;
}

const errCode = (b) => (b && typeof b === "object" ? b.reason ?? b.code ?? b.error_code ?? (b.error && typeof b.error === "object" ? b.error.code : undefined) ?? null : null);

/**
 * Reduce a claim response to a loggable record. Input: { status, headers (Headers or plain object), body (string or object), at }.
 * Keeps: status, selected headers, cf-ray, server-timing split, retry-after, the body's reason/action/queue and a redacted, truncated message.
 * The receipt itself is never copied: only has_receipt:true.
 */
export function summarizeClaim({ status, headers, body, at = Date.now(), label = null } = {}) {
  let parsed = body;
  if (typeof body === "string") { try { parsed = JSON.parse(body); } catch { parsed = null; } }
  const h = pickHeaders(headers);
  const timing = parseServerTiming(h["server-timing"]);
  const ra = h["retry-after"] != null ? Number(h["retry-after"]) : parsed && parsed.retryAfterSeconds != null ? Number(parsed.retryAfterSeconds) : null;
  const msg = parsed && typeof parsed === "object" ? (typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : null) : typeof body === "string" ? body : null;
  const hasReceipt = !!(parsed && typeof parsed === "object" && Object.keys(parsed).some((k) => /receipt|token/i.test(k) && parsed[k]));
  return {
    kind: "claim_response",
    at: new Date(at).toISOString(),
    label,
    status: Number(status),
    ok: Number(status) >= 200 && Number(status) < 300,
    reason: errCode(parsed),
    action: parsed && typeof parsed === "object" ? parsed.action ?? null : null,
    queue: parsed && typeof parsed === "object" ? parsed.queue ?? null : null,
    retry_after_s: Number.isFinite(ra) ? ra : null,
    cf_ray: h["cf-ray"] || null,
    server_timing: timing,
    edge_answered_without_origin: timing.cfOrigin === 0,
    has_receipt: hasReceipt,
    message: msg ? redactString(msg).slice(0, 200) : null,
    headers: h,
  };
}

/** Append one redacted record as a JSON line (file mode 0600, directory created). Returns the record actually written. */
export function appendJsonl(file, record, fsImpl = fs) {
  const safe = redact(record);
  fsImpl.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fsImpl.appendFileSync(file, JSON.stringify(safe) + "\n", { mode: 0o600 });
  return safe;
}

export function recordClaim({ file, response, label, now = Date.now, fsImpl = fs }) {
  return appendJsonl(file, summarizeClaim({ ...response, at: response.at ?? now(), label }), fsImpl);
}

/** A fetch that can only GET. Used by snapshot so a snapshot can never claim. */
export function getOnly(fetchImpl = fetch) {
  return (url, init = {}) => {
    const m = String(init.method || "GET").toUpperCase();
    if (m !== "GET") throw new Error("refill-log is read-only: refusing " + m + " " + url);
    return fetchImpl(url, init);
  };
}

const lagOf = (h) => h && h.dependencies && h.dependencies.indexer && h.dependencies.indexer.details ? h.dependencies.indexer.details.lagBlocks ?? null : null;

/** Snapshot /limits, /health and /chain (read-only). Never throws for one failed endpoint: that endpoint gets { error }. */
export async function snapshot({ base = FAUCET_URL, fetchImpl = fetch, now = Date.now, timeoutMs = 20000 } = {}) {
  const get = getOnly(fetchImpl); const root = base.replace(/\/$/, "");
  const one = async (p, attempt = 0) => {
    const t = now();
    try {
      const res = await get(root + p, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      let body = null; try { body = await res.json(); } catch { /* not json */ }
      return { http_status: res.status, ms: now() - t, headers: pickHeaders(res.headers), body };
    } catch (e) { if (attempt < 1) return one(p, attempt + 1); return { error: redactString(String((e && e.message) || e)).slice(0, 100), ms: now() - t }; }
  };
  const [lim, hea, cha] = await Promise.all([one("/limits"), one("/health"), one("/chain")]);
  const rec = { kind: "snapshot", at: new Date(now()).toISOString(), limits: null, health: null, chain: null };
  if (lim.body) rec.limits = { http_status: lim.http_status, ms: lim.ms, headers: lim.headers, ...(({ note, health, ...rest }) => rest)(summarizeLimits(lim.body, lim.headers["server-timing"] || "", { limitsCache: { cf_cache_status: lim.headers["cf-cache-status"] || null, x_flop_edge_cache: lim.headers["x-flop-edge-cache"] || null, cf_ray: lim.headers["cf-ray"] || null } })) };
  else rec.limits = { error: lim.error || "HTTP " + lim.http_status, http_status: lim.http_status ?? null };
  if (hea.body) rec.health = { http_status: hea.http_status, ms: hea.ms, ready: hea.body.ready ?? null, live: hea.body.live ?? null, signing_held: hea.body.dependencies && hea.body.dependencies.signing ? hea.body.dependencies.signing.held ?? null : hea.body.signing ? hea.body.signing.held ?? null : null, indexer_lag_blocks: lagOf(hea.body), ip_exempt: hea.body.dependencies && hea.body.dependencies.ip_classification && hea.body.dependencies.ip_classification.details ? hea.body.dependencies.ip_classification.details.exempt ?? null : null, cf_cache_status: hea.headers["cf-cache-status"] || null, origin_reached: hea.http_status === 200 && hea.headers["cf-cache-status"] === "DYNAMIC", image_version: hea.body.image ? hea.body.image.version ?? null : null };
  else rec.health = { error: hea.error || "HTTP " + hea.http_status, http_status: hea.http_status ?? null };
  if (cha.body) { const a = cha.body.agentClaims || {}; rec.chain = { http_status: cha.http_status, ms: cha.ms, network: cha.body.network ?? null, async_claims: cha.body.asyncClaims ?? null, claim_path: a.path ?? null, minimum_refill_spend_flop: a.minimumRefillSpendFlop ?? null, refill_spend_multiplier: a.refillSpendMultiplier ?? null, refill_flop: a.refillFlop ?? null, starter_flop: a.starterFlop ?? null }; }
  else rec.chain = { error: cha.error || "HTTP " + cha.http_status, http_status: cha.http_status ?? null };
  rec.read_only = true;
  return redact(rec);
}

export const REFILL_USAGE = `usage: node refill-log.mjs <command> [options]

commands
  snapshot                       GET /limits, /health, /chain (read-only) and print one JSON object; with --log also append it
  record --status <N> [options]  log a claim response you already have (this tool never sends a claim)
        --header "name: value"   a response header (repeatable); only cf-ray, server-timing, retry-after, date, server, content-type,
                                 cf-cache-status, x-flop-edge-cache, x-flop-claims-enabled, age, via are kept, the rest are dropped
        --body <json>            response body as JSON text, or
        --body-file <path|->     read the body from a file or stdin (use this for bodies that may hold a receipt)
        --label <text>           free-text tag, e.g. "async attempt 3"

options
  --log <path>                   JSONL file (default $FLOP_REFILL_LOG; record falls back to ./refill-log.jsonl; created with mode 0600)
  --base <url>                   faucet base URL for snapshot (default https://faucet.flop.network)
  --help                         show this text

Redaction: Bearer / receipt / token / signature / secret fields are replaced with [REDACTED] before anything is printed or written.
exit codes: 0 ok, 2 error (bad argument or every snapshot endpoint failed)`;

/** Parse CLI argv. Pure, throws on bad input. */
export function parseRefillArgs(argv) {
  const o = { cmd: null, log: process.env.FLOP_REFILL_LOG || null, base: FAUCET_URL, headers: [], status: null, body: null, bodyFile: null, label: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--log") o.log = next();
    else if (a === "--base") o.base = next();
    else if (a === "--status") { o.status = Number(next()); if (!Number.isInteger(o.status) || o.status < 100 || o.status > 599) throw new Error("invalid --status"); }
    else if (a === "--header") o.headers.push(next());
    else if (a === "--body") o.body = next();
    else if (a === "--body-file") o.bodyFile = next();
    else if (a === "--label") o.label = next();
    else if (!a.startsWith("--") && !o.cmd) o.cmd = a;
    else throw new Error("unknown argument " + a);
  }
  if (!o.help) {
    if (o.cmd !== "snapshot" && o.cmd !== "record") throw new Error("command must be snapshot or record");
    if (o.cmd === "record" && o.status == null) throw new Error("record needs --status");
    if (o.body != null && o.bodyFile != null) throw new Error("use --body or --body-file, not both");
  }
  return o;
}

export function headersFromLines(lines) {
  const out = {};
  for (const line of lines) { const i = line.indexOf(":"); if (i < 1) throw new Error("bad --header (want 'name: value')"); out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
  return out;
}

async function readStdin() { const chunks = []; for await (const c of process.stdin) chunks.push(c); return Buffer.concat(chunks).toString("utf8"); }

export async function main(argv = process.argv.slice(2), io = { log: console.log, err: console.error }) {
  const o = parseRefillArgs(argv);
  if (o.help) { io.log(REFILL_USAGE); return 0; }
  if (o.cmd === "snapshot") {
    const rec = await snapshot({ base: o.base });
    const allFailed = [rec.limits, rec.health, rec.chain].every((x) => x && x.error);
    if (o.log) appendJsonl(o.log, rec);
    io.log(JSON.stringify(rec));
    return allFailed ? 2 : 0;
  }
  let body = o.body;
  if (o.bodyFile != null) body = o.bodyFile === "-" ? await readStdin() : fs.readFileSync(o.bodyFile, "utf8");
  const rec = recordClaim({ file: o.log || "refill-log.jsonl", response: { status: o.status, headers: headersFromLines(o.headers), body }, label: o.label });
  io.log(JSON.stringify(rec));
  return 0;
}

import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(JSON.stringify({ ok: false, error: redactString(String((e && e.message) || e)), submitted: false })); process.exitCode = 2; });
}
