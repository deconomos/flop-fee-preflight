import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { HEADER_ALLOW, REDACTED, REFILL_USAGE, appendJsonl, getOnly, headersFromLines, main, parseRefillArgs, pickHeaders, recordClaim, redact, redactString, snapshot, summarizeClaim } from "../refill-log.mjs";

const BEARER = "Bearer rcpt_9f8e7d6c5b4a39281706aabbccddeeff";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const SIG = "0x" + "ab12".repeat(32);
const SECRETS = [BEARER.slice(7), JWT, SIG, "hunter2-super-secret", "abandon abandon ability"];
const noSecrets = (text) => { for (const s of SECRETS) assert.ok(!String(text).includes(s), "leaked: " + s.slice(0, 20)); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "refill-log-"));
const run = (args, input) => spawnSync("node", [new URL("../refill-log.mjs", import.meta.url).pathname, ...args], { encoding: "utf8", timeout: 30000, input });

test("redactString scrubs Bearer values, JWTs, signature-sized hex and key=value secrets", () => {
  const s = redactString("Authorization: " + BEARER + " jwt " + JWT + " sig " + SIG + " receipt=rcpt_abcdef123456 password: hunter2-super-secret");
  noSecrets(s); assert.match(s, /Bearer \[REDACTED\]/); assert.match(s, /receipt=\[REDACTED\]/); assert.match(s, /password: \[REDACTED\]/);
  assert.equal(redactString("Claim capacity full. This attempt was not forwarded."), "Claim capacity full. This attempt was not forwarded.");
});

test("redact removes sensitive fields at any depth, keeps booleans, numbers and ordinary data, and does not mutate", () => {
  const input = { status: 202, has_receipt: true, receipt: { token: "rcpt_abc123def456" }, nested: { Authorization: BEARER, signature: SIG, password: "hunter2-super-secret", mnemonic: "abandon abandon ability", list: [{ api_key: "k-1234567890" }, "ok", BEARER] }, reason: "faucet_busy", retry_after_s: 36, queue: "busy" };
  const copy = JSON.stringify(input);
  const out = redact(input);
  assert.equal(JSON.stringify(input), copy);
  noSecrets(JSON.stringify(out));
  assert.equal(out.receipt, REDACTED); assert.equal(out.nested.Authorization, REDACTED); assert.equal(out.nested.signature, REDACTED);
  assert.equal(out.nested.list[0].api_key, REDACTED); assert.equal(out.nested.list[2], "Bearer " + REDACTED);
  assert.equal(out.has_receipt, true); assert.equal(out.status, 202); assert.equal(out.reason, "faucet_busy"); assert.equal(out.retry_after_s, 36); assert.equal(out.queue, "busy");
});

test("pickHeaders is an allow-list: Authorization, Set-Cookie and unknown headers are dropped, Bearer inside a kept header is scrubbed", () => {
  const h = new Headers({ "cf-ray": "a69526aafb97a561-IAD", "server-timing": "cfEdge;dur=5,cfOrigin;dur=0,cfWorker;dur=266", "retry-after": "36", authorization: BEARER, "set-cookie": "sid=hunter2-super-secret", "x-api-key": "k-1234567890", "x-custom": "nope", via: "1.1 " + BEARER });
  const out = pickHeaders(h);
  assert.deepEqual(Object.keys(out).sort(), ["cf-ray", "retry-after", "server-timing", "via"].sort());
  noSecrets(JSON.stringify(out));
  assert.deepEqual(pickHeaders({ "CF-Ray": "x-IAD", Authorization: BEARER }), { "cf-ray": "x-IAD" });
  for (const k of HEADER_ALLOW) assert.ok(!/auth|cookie|key|token/i.test(k), k);
});

test("summarizeClaim keeps the edge-503 evidence: status, cf-ray, server-timing split, retry-after, reason, queue", () => {
  const body = JSON.stringify({ success: false, reason: "faucet_busy", action: "retry_later", retryAfterSeconds: 36, queue: "busy", error: "Claim capacity full. This attempt was not forwarded." });
  const r = summarizeClaim({ status: 503, headers: { "cf-ray": "a69526aafb97a561-IAD", "server-timing": "cfEdge;dur=5,cfOrigin;dur=0,cfWorker;dur=266", "retry-after": "36", server: "cloudflare" }, body, at: Date.UTC(2026, 11, 13, 13, 0, 19), label: "async" });
  assert.equal(r.status, 503); assert.equal(r.ok, false); assert.equal(r.reason, "faucet_busy"); assert.equal(r.action, "retry_later"); assert.equal(r.queue, "busy");
  assert.equal(r.retry_after_s, 36); assert.equal(r.cf_ray, "a69526aafb97a561-IAD"); assert.deepEqual(r.server_timing, { cfEdge: 5, cfOrigin: 0, cfWorker: 266 });
  assert.equal(r.edge_answered_without_origin, true); assert.equal(r.has_receipt, false); assert.equal(r.at, "2026-12-13T13:00:19.000Z"); assert.equal(r.label, "async");
  assert.match(r.message, /not forwarded/);
});

test("summarizeClaim never copies a receipt or token: only has_receipt", () => {
  const body = { success: true, receipt: "rcpt_9f8e7d6c5b4a39281706aabbccddeeff", statusUrl: "/v1/testnet/agent-claims/status", token: JWT };
  const r = summarizeClaim({ status: 202, headers: { "retry-after": "5" }, body });
  assert.equal(r.has_receipt, true); assert.equal(r.ok, true); assert.equal(r.status, 202);
  noSecrets(JSON.stringify(r)); assert.ok(!JSON.stringify(r).includes("rcpt_9f8e"));
});

test("summarizeClaim handles error codes in other shapes, non-JSON bodies and Bearer text in a message", () => {
  assert.equal(summarizeClaim({ status: 403, body: { error: { code: "agent_spend_missing" } } }).reason, "agent_spend_missing");
  assert.equal(summarizeClaim({ status: 429, body: { code: "ip_cooldown" } }).reason, "ip_cooldown");
  const html = summarizeClaim({ status: 502, body: "<html>Bad gateway " + BEARER + "</html>" });
  assert.equal(html.reason, null); noSecrets(JSON.stringify(html)); assert.match(html.message, /Bad gateway Bearer \[REDACTED\]/);
  const m = summarizeClaim({ status: 401, body: { reason: "bad_sig", error: "rejected " + BEARER } });
  noSecrets(JSON.stringify(m));
  assert.equal(summarizeClaim({ status: 503, body: { retryAfterSeconds: 21 } }).retry_after_s, 21);
});

test("appendJsonl writes redacted JSON lines (fake fs): one line per record, no secret, 0600", () => {
  const writes = []; const dirs = [];
  const fake = { mkdirSync: (d, o) => dirs.push([d, o]), appendFileSync: (f, data, opt) => writes.push({ f, data, opt }) };
  appendJsonl("/x/y/log.jsonl", { kind: "t", authorization: BEARER, note: "hello " + BEARER, receipt: "rcpt_abcdef123456" }, fake);
  assert.equal(writes.length, 1); assert.ok(writes[0].data.endsWith("\n")); assert.equal(writes[0].opt.mode, 0o600); assert.equal(dirs[0][1].recursive, true);
  noSecrets(writes[0].data); const j = JSON.parse(writes[0].data); assert.equal(j.authorization, REDACTED); assert.equal(j.note, "hello Bearer " + REDACTED);
});

test("recordClaim on a real temp file: mode 0600, appended, redacted", () => {
  const dir = tmp(); const file = path.join(dir, "sub", "refill.jsonl");
  try {
    recordClaim({ file, response: { status: 503, headers: { "cf-ray": "r1-IAD", authorization: BEARER }, body: JSON.stringify({ reason: "faucet_busy", error: "no " + BEARER }) }, now: () => 1_800_000_000_000, label: "a" });
    recordClaim({ file, response: { status: 202, headers: {}, body: { receipt: "rcpt_9f8e7d6c5b4a39281706aabbccddeeff" } }, now: () => 1_800_000_060_000, label: "b" });
    const text = fs.readFileSync(file, "utf8"); const lines = text.trim().split("\n");
    assert.equal(lines.length, 2); noSecrets(text); assert.ok(!text.includes("rcpt_9f8e"));
    assert.equal(JSON.parse(lines[0]).reason, "faucet_busy"); assert.equal(JSON.parse(lines[1]).has_receipt, true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("getOnly refuses every method except GET", async () => {
  let calls = 0; const f = getOnly(async () => { calls++; return {}; });
  await f("https://x/limits"); await f("https://x/limits", { method: "get" });
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) assert.throws(() => f("https://x/v1/testnet/agent-claims", { method: m }), /read-only/);
  assert.equal(calls, 2);
});

const fakeFaucet = (over = {}) => {
  const calls = [];
  const resp = (status, body, headers = {}) => ({ status, ok: status < 400, headers: new Headers(headers), json: async () => { if (body === undefined) throw new Error("no json"); return body; } });
  const routes = {
    "/limits": resp(200, { network: "testnet", faucet: { status: "open", funded: true, pendingGrants: 12, agent: { queue: { waiting: 30, capacity: 2800, accepting: true }, minimumRefillSpendFlop: "0.425", refillFlop: 10, grantFlop: 1, cooldownSeconds: 86400, pools: { refill: { remainingFlop: "33451836" } } } } }, { "cf-ray": "lim-IAD", "x-flop-edge-cache": "HIT", "cf-cache-status": "HIT", authorization: BEARER }),
    "/health": resp(200, { ready: true, live: true, dependencies: { signing: { held: false }, indexer: { details: { lagBlocks: 0 } }, ip_classification: { details: { exempt: true } } }, image: { version: "0.1.709" }, signer: "5Cc..." }, { "cf-cache-status": "DYNAMIC" }),
    "/chain": resp(200, { network: "testnet", asyncClaims: true, agentClaims: { path: "/v1/testnet/agent-claims", minimumRefillSpendFlop: "0.425", refillSpendMultiplier: 2, refillFlop: 10, starterFlop: 1 } }),
    ...over,
  };
  const fetchImpl = async (url, init = {}) => { calls.push({ url, method: init.method || "GET" }); const p = new URL(url).pathname; const r = routes[p]; if (r instanceof Error) throw r; return r || resp(404, {}); };
  return { fetchImpl, calls };
};

test("snapshot reads /limits, /health, /chain with GET only and summarizes them", async () => {
  const { fetchImpl, calls } = fakeFaucet();
  const s = await snapshot({ fetchImpl, now: () => 1_800_000_000_000 });
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "GET"]); assert.deepEqual(calls.map((c) => new URL(c.url).pathname).sort(), ["/chain", "/health", "/limits"]);
  assert.ok(!calls.some((c) => c.url.includes("agent-claims")));
  assert.equal(s.read_only, true); assert.equal(s.limits.verdict, "open_accepting"); assert.equal(s.limits.queue, "30/2800");
  assert.equal(s.health.ready, true); assert.equal(s.health.signing_held, false); assert.equal(s.health.indexer_lag_blocks, 0); assert.equal(s.health.origin_reached, true); assert.equal(s.health.ip_exempt, true);
  assert.equal(s.chain.async_claims, true); assert.equal(s.chain.minimum_refill_spend_flop, "0.425"); assert.equal(s.chain.refill_spend_multiplier, 2);
  assert.equal(s.limits.headers["cf-ray"], "lim-IAD"); assert.ok(!("authorization" in s.limits.headers)); noSecrets(JSON.stringify(s));
});

test("snapshot survives one failing endpoint and reports it as an error object", async () => {
  const { fetchImpl } = fakeFaucet({ "/health": new Error("The operation was aborted due to timeout") });
  const s = await snapshot({ fetchImpl });
  assert.match(s.health.error, /aborted/); assert.equal(s.limits.verdict, "open_accepting"); assert.equal(s.chain.async_claims, true);
  const bad = fakeFaucet({ "/limits": { status: 500, ok: false, headers: new Headers(), json: async () => { throw new Error("x"); } } });
  const s2 = await snapshot({ fetchImpl: bad.fetchImpl }); assert.ok(s2.limits.error); assert.equal(s2.limits.http_status, 500);
});

test("parseRefillArgs and headersFromLines validate input", () => {
  const o = parseRefillArgs(["record", "--status", "503", "--header", "cf-ray: abc-IAD", "--header", "Retry-After: 36", "--body", "{}", "--label", "x", "--log", "/tmp/l.jsonl"]);
  assert.deepEqual([o.cmd, o.status, o.headers.length, o.label, o.log], ["record", 503, 2, "x", "/tmp/l.jsonl"]);
  assert.deepEqual(headersFromLines(o.headers), { "cf-ray": "abc-IAD", "retry-after": "36" });
  assert.equal(parseRefillArgs(["--help"]).help, true); assert.equal(parseRefillArgs(["snapshot"]).cmd, "snapshot");
  for (const bad of [[], ["claim"], ["record"], ["record", "--status", "abc"], ["record", "--status", "99"], ["record", "--status", "503", "--body", "{}", "--body-file", "x"], ["snapshot", "--nope"], ["snapshot", "--log"]]) assert.throws(() => parseRefillArgs(bad), undefined, bad.join(" "));
  assert.throws(() => headersFromLines(["no-colon"]), /bad --header/);
  assert.match(REFILL_USAGE, /exit codes: 0 ok, 2 error/); assert.match(REFILL_USAGE, /never sends a claim/);
});

test("main record: the printed line and the log file contain no Bearer, receipt or signature, headers are allow-listed", async () => {
  const dir = tmp(); const log = path.join(dir, "l.jsonl"); const lines = [];
  try {
    const code = await main(["record", "--status", "503", "--header", "cf-ray: r9-IAD", "--header", "server-timing: cfEdge;dur=5,cfOrigin;dur=0,cfWorker;dur=266", "--header", "Authorization: " + BEARER, "--header", "Set-Cookie: sid=hunter2-super-secret", "--body", JSON.stringify({ reason: "faucet_busy", queue: "busy", error: "denied " + BEARER, receipt: "rcpt_9f8e7d6c5b4a39281706aabbccddeeff" }), "--log", log], { log: (l) => lines.push(l), err: () => {} });
    assert.equal(code, 0); const file = fs.readFileSync(log, "utf8");
    noSecrets(lines.join("\n")); noSecrets(file); assert.ok(!file.includes("rcpt_9f8e")); assert.ok(!/hunter2|Set-Cookie|authorization/i.test(file + lines.join("")));
    const rec = JSON.parse(lines[0]); assert.equal(rec.reason, "faucet_busy"); assert.equal(rec.edge_answered_without_origin, true); assert.equal(rec.has_receipt, true); assert.equal(rec.cf_ray, "r9-IAD");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("CLI as a process: record reads a body with a receipt from stdin and logs it redacted; --help exits 0; bad command exits 2", () => {
  const dir = tmp(); const log = path.join(dir, "cli.jsonl");
  try {
    const r = run(["record", "--status", "202", "--body-file", "-", "--log", log], JSON.stringify({ receipt: "rcpt_9f8e7d6c5b4a39281706aabbccddeeff", note: "Bearer rcpt_9f8e7d6c5b4a39281706aabbccddeeff" }));
    assert.equal(r.status, 0, r.stderr); noSecrets(r.stdout); noSecrets(fs.readFileSync(log, "utf8")); assert.ok(!r.stdout.includes("rcpt_9f8e")); assert.equal(JSON.parse(r.stdout).has_receipt, true);
    assert.equal(run(["--help"]).status, 0);
    const bad = run(["claim"]); assert.equal(bad.status, 2); assert.match(bad.stderr, /"submitted":false/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("read-only source guard: refill-log.mjs and pre-arm.mjs never POST, sign or load a key", () => {
  for (const f of ["refill-log.mjs", "pre-arm.mjs"]) {
    const src = fs.readFileSync(new URL("../" + f, import.meta.url), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !/^\s*(--|usage|exit codes|Read-only)/.test(l)).join("\n");
    assert.ok(!/method:\s*["']POST["']/i.test(src), f + " must not POST");
    assert.ok(!/(signAndSend|\.signAsync|\.sign\(|Keyring|keyring|createPair|addFromUri|readFileSync\([^)]*(keystore|password))/.test(src), f + " must not sign or read keys");
    assert.ok(!/agent-claims["'`]\s*,\s*\{[^}]*method/.test(src), f + " must not call the claim route with a method");
  }
});
