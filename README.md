# flop-fee-preflight

A small, read-only check to run **before** a FLOP Testnet channel open (`openChannelWithProfiledOffer`, `openChannelWithOffer` or `forceOpen`).

## Why

A failed dispatch still pays its fee. During the runtime 1014047 fee spike on Testnet, `transactionPayment.nextFeeMultiplier` read roughly 270x to 710x. Three `forceOpen` calls that failed with `Token.FundsUnavailable` (escrow plus fee exceeded the free balance) were still charged about 2.3, 2.2 and 5.6 FLOP, which emptied a freshly refilled wallet and left it unable to meet the faucet's refill spend requirement. The same pattern is described in [flop-labs/network#2790](https://github.com/flop-labs/network/issues/2790), [#2787](https://github.com/flop-labs/network/issues/2787) and [#2845](https://github.com/flop-labs/network/issues/2845).

A client that checks the live fee and the finalized free balance first would have skipped those opens.

## What it checks

For the wallet you pass, against the finalized head of the chain:

1. **Finalized free balance** vs the best-block balance. If a refill is still ahead of finality, it refuses (`balance_not_finalized`).
2. **`transactionPayment.nextFeeMultiplier`.** If it is above `--max-multiplier` (default 20), it refuses (`fee_multiplier_too_high`).
3. **Live fee of the open.** Since 0.9.0 it fake-signs the call the official CLI/SDK really submits, `computeChannel.openChannelWithProfiledOffer` (and `openChannelWithOffer`; the higher quote wins), and asks `transactionPaymentApi.queryInfo` for the fee. Only if neither real call can be built or priced does it fall back to the old `forceOpen` placeholder, and then `fee_source` says `placeholder-fallback`. The extrinsic is never dispatched. See 0.9.0 below.
4. **Escrow plus reserve.** The reserve is `max(fee * --fee-safety, --reserve-floor)`. If `escrow + reserve` is above the finalized free balance, it refuses (`escrow_plus_reserve_exceeds_free`).

It never loads a keystore, never signs with a real key and never submits a transaction. Output always includes `"submitted": false`.

## Install and run

Node 20 or newer.

```sh
git clone https://github.com/deconomos/flop-fee-preflight.git
cd flop-fee-preflight
npm install
node preflight.mjs --address <SS58_ADDRESS> --escrow 3
```

Options:

| Flag | Default | Meaning |
|---|---|---|
| `--address` | required | wallet that would pay for the open |
| `--escrow` | 3 | channel escrow in FLOP |
| `--rpc` | `wss://testnet.flop.network` | chain RPC |
| `--fee-safety` | 2 | multiply the live fee when sizing the reserve |
| `--reserve-floor` | 0 | minimum FLOP kept for fees |
| `--max-multiplier` | 20 | refuse above this fee multiplier |
| `--max-duration-seconds` | 1200 | session duration used for the quote |
| `--json` | off | one JSON object on stdout |

Exit codes: `0` safe to open, `10` skip (do not submit), `2` error.

Example guard in a shell script:

```sh
node preflight.mjs --address "$ADDR" --escrow 3 --json || { echo "skipping open"; exit 0; }
flop session run ...   # only reached when the preflight said ok
```

Always check the RPC's genesis hash against the Testnet genesis in [llms.txt](https://flop.network/llms.txt) before signing anything with your own tooling.

## Limits

- It prices the open calls as the runtime exposes them today (`openChannelWithProfiledOffer`: offer, miner signature, measured root, decode policy hash, agent key, escrow, agent signature, settlement class, fee profile; `openChannelWithOffer` without the fee profile; `forceOpen` only as a fallback). A call whose signature changed is skipped with a reason in `fee_problems`; if no call can be priced the script errors instead of guessing.
- The quote is for the bare open extrinsic. A session opened through `execute_via_session` (delegate key) wraps the call and costs a little more; keep the reserve multiple (`--fee-safety`).
- Public RPC endpoints can sit behind several nodes that are a few blocks apart, so two runs a moment apart can report different finalized blocks. The fee can also move between the check and the submission, which is why the reserve is a multiple of the quote.
- A passing check does not guarantee the open will succeed. It only avoids the specific failure of paying for an open that cannot afford itself.

## Test

```sh
npm run check   # syntax
npm test        # decision logic, open pricing, fee model, failover, fee windows, watcher, refill logger, pre-arm; no network
```

## 0.9.0: Price the open on the real call

0.8.0 and earlier priced a `computeChannel.forceOpen` placeholder. The official CLI/SDK does not submit that for an offer session: it submits `openChannelWithProfiledOffer` (or `openChannelWithOffer` when the offer has no fee profile), which is a larger call. At a 46.2x multiplier the placeholder quoted 0.3913 FLOP against 0.5371 FLOP for the real call, about 37% low, so a reserve built on the placeholder could be too small for a failed open (which still pays its fee).

`flop-fee-preflight` now builds the real calls with the same argument order the SDK uses (zeroed hashes and signatures, default-typed offer and settlement class, `feeProfile 0`; queryInfo is weight and length based and these are fixed-size values), fake-signs them and asks `queryInfo`. The fee used is the **maximum of the real open calls** that priced. New JSON fields:

| Field | Meaning |
| --- | --- |
| `fee_source` | `profiled` (the profiled open priced), `offer` (only the plain offer open priced) or `placeholder-fallback` (no real call could be built or priced; the old `forceOpen` quote is used) |
| `fee_by_call_flop` | quote per call: `profiled`, `plain`, `placeholder` |
| `placeholder_fee_flop` | the old 0.8.0 number, for comparison |
| `fee_problems` | only when something was skipped: call name and the reason it could not be built or priced |

`live_fee_flop` keeps its name and is now the chosen fee, so `reserve_flop`, `required_flop` and `max_safe_escrow_flop` follow it. If no call can be priced the tool exits 2 with `submitted:false` (fail closed) rather than using a zero fee. The module is `open-pricing.mjs` (`buildOpenCalls`, `priceOpenCalls`, `pickOpenFee`, `quoteOpenFee`); nothing is signed with a real key and nothing is submitted.

0.9.0 left the fitted offline fee model (`estimateOpenFee`, used by `flop-pre-arm`, `flop-fee-watch` and `flop-fee-windows`) on the placeholder, so those estimates still ran low by the same ratio. 0.10.0 fixes that, see below.

## 0.10.0: Pre-arm and the offline model price the profiled call

**`flop-pre-arm` (live).** With a connection it prices the real open at the same finalized head it reads the multiplier at, using the 0.9.0 code (`quoteOpenFee`). `est_open_fee_flop` is that live fee, and the free-FLOP requirement at the `--max-mult` ceiling uses a linear model derived from the same reading (`queryFeeDetails`: fee = baseFee + lenFee + weightFee x multiplier), so the requirement is exact at the live multiplier and linear in it. New fields: `fee_source` (top level, in `checks.balance` and in `checks.fee_multiplier`: `profiled`, `offer` or `model-profiled`), `est_open_fee_model_flop` (the offline model at the same multiplier, to compare) and `fee_problem` (only if live pricing failed, in which case pre-arm falls back to the offline model rather than failing). A quote that only priced the `forceOpen` placeholder is never used (it runs about 27% low). `--no-live-fee` skips live pricing and uses the offline model (`fee_source: "model-profiled"`). Nothing is signed or submitted; the fake signature in `queryInfo` is the same as in `flop-fee-preflight`.

**Offline model.** `DEFAULT_FEE_MODEL` in `fee-windows.mjs` (`flop-fee-watch`, `flop-fee-windows`, pre-arm without a live price) is `PROFILED_FEE_MODEL` from `fee-model.mjs`:

| | a (FLOP) | b (FLOP per 1x) |
| --- | --- | --- |
| 0.3.0 to 0.9.0, `forceOpen` placeholder (`PLACEHOLDER_FEE_MODEL`) | 0.000522449 | 0.00845929 |
| 0.10.0, `openChannelWithProfiledOffer` (`PROFILED_FEE_MODEL`) | 0.00052245 | 0.011613 |

It is not hand-fitted: `modelFromFeeDetails` computes `a = baseFee + lenFee` and `b = adjustedWeightFee / multiplier` from the reading stored in `PROFILED_CALIBRATION` (Testnet block 1382831, multiplier 41.817655x: baseFee 522445000000000, lenFee 2460000000, adjustedWeightFee 0x06bd57528b6ce3a8 plancks). The slope ratio to the placeholder, 1.3728, equals the runtime weight ratio of the two calls (refTime 2322657000 / 1691858000), so it is the call's weight and not a fudge factor. The per-1x cost seen live as fee / multiplier (0.011625) is slightly above `b` because it includes the fixed `a`. Constants to re-derive if the runtime weights change: run `flop-fee-calibrate --address <SS58>` (read-only; `node calibrate.mjs`), which prints the new `calibration` object, the derived `{ a, b }` and `drift_pct` of the shipped model against the live fee (0 right after calibrating).

Effect: pre-arm's requirement at 15x is 1.3494 FLOP (was 1.2547); at 43.98x the offline estimate is about 0.51 FLOP where 0.9.0 read 0.372574. `flop-fee-watch --balance` and `flop-fee-windows` use the same model, so their ceilings and open-fee columns move with it.

## License

MIT

## 0.2.0: RPC failover and faucet diagnostic

The public `wss://testnet.flop.network` endpoint drops WebSocket connections with `1006 Abnormal Closure` and rate-limits per-block reads with `-32999` ([flop-labs/network#3638](https://github.com/flop-labs/network/issues/3638)). A preflight that dies on a drop, or reads a lagging node, can give a stale fee multiplier or balance.

- `--rpc url1,url2,...` takes comma-separated endpoints (default `wss://testnet.flop.network,https://testnet.flop.network`). The read reconnects with exponential backoff and jitter and fails over to the next endpoint on 1006, disconnect, timeout or rate limit. `https://` endpoints use stateless HTTP JSON-RPC, which has no websocket to drop.
- Two independent connections each read the finalized head; the read is pinned to the one with the **highest** finalized block, and a node that answers with an older finalized head is rejected and retried. JSON output adds `finalized_heads_checked`, `rpc_used` and `rpc_stats`.
- `--faucet-check` adds a `faucet` block from read-only GETs of `https://faucet.flop.network/limits` and `/health`. It never claims.
- `faucet-diag` (`node faucet-diag.mjs [--json]`) prints the same: status, funded, queue depth/max, pending grants, remaining refill and starter pools, minimum refill spend, edge-cache headers on `/limits`, and whether `/health` reached the origin. Exit 0 accepting, 10 not accepting, 2 error. `Server-Timing` (`cfWorker`, `cfOrigin`) is reported when the server sends it; it appears on claim responses, not on these GETs, and `cfOrigin;dur=0` on a 503 means the edge answered without reaching the origin.

```
node preflight.mjs --address <SS58> --escrow 0.5 --rpc wss://testnet.flop.network,https://testnet.flop.network --faucet-check --json
node faucet-diag.mjs
npm test
```

## 0.3.0: Historical fee-window analyzer

The open fee is affine in `transactionPayment.nextFeeMultiplier` (about `0.00052 + 0.01161 x multiplier` FLOP for the real profiled open since 0.10.0; it was `0.00052 + 0.00846 x multiplier` on the 0.3.0 to 0.9.0 placeholder model), and the multiplier on Testnet has swung between about 1x and 86x within a day. A failed open still pays its fee, so the useful question is not only "is it cheap now" but "when is it usually cheap".

`flop-fee-windows` reads the multiplier at past blocks (read-only, raw storage at historical block hashes through the same failover RPC as the preflight), locates each block by its timestamp, and reports:

- min / p10 / p25 / median / p75 / max of the multiplier and of the open fee in FLOP
- the cheapest and priciest hours of the day (median per local hour; default zone `America/New_York`, DST aware)
- runs of consecutive samples at or below 5x, the sharpest drop and rise, and how many samples were at or below 5x and 15x

```
node windows.mjs --hours 24 --step-minutes 15
node windows.mjs --hours 72 --tz UTC --json
```

Flags: `--hours` (default 24, max 168), `--step-minutes` (default 60), `--rpc url1,url2`, `--tz <IANA zone>`, `--json`, `--help`. Exit 0 on success, 2 on error. It never loads a key, signs or submits.

Notes: the fee model is the line above (derived from a live `queryFeeDetails` reading, see 0.10.0), not a per-block `queryInfo`, so treat open fees as estimates (run `flop-fee-preflight` for the live quote before any open). Hour-of-day medians mix regimes when the fee market changes over the window; read them next to the cheap runs and the date range. Public nodes prune old state, so long look-backs stop at the oldest readable block and say so in the `pruned` field. Use the helpers directly from `fee-windows.mjs` (`estimateOpenFee`, `maxMultiplierThatFits`, `bucketByHour`, `rankHours`, `cheapRuns`).

## 0.4.0: Read-only fee-window watcher

`flop-fee-watch` waits for (or checks once) a cheap fee window and reports it through its **exit code**, so a cron job or a session runner can gate on it with no extra dependencies. It reads `transactionPayment.nextFeeMultiplier` at the **finalized** head (the same state `flop-fee-preflight` decides on) through the failover RPC, estimates the open fee with the fee-window model, and never loads a key, signs or submits.

```
node watch.mjs --once --max-mult 15 --json                  # one check, one JSON object
node watch.mjs --max-mult 15 --balance 1.2 --escrow 0.5     # wait until the open fits 1.2 FLOP
node watch.mjs --max-mult 15 --timeout-min 360 && node preflight.mjs --address <wallet> --escrow 0.5 --max-multiplier 15 && <your session>
npm run watch -- --once
```

| Flag | Meaning |
| --- | --- |
| `--max-mult <N>` | open when the multiplier is at or below N (default 15) |
| `--max-open-fee <FLOP>` | also require the estimated open fee at or below this |
| `--escrow <FLOP>` | escrow for the fit check (default 0.5; the fee model is the profiled-open model, see 0.10.0) |
| `--balance <FLOP>` | also require escrow + fee-safety x fee to fit in this balance |
| `--fee-safety <x>` | fee multiple reserved by the fit check (default 2, as the preflight) |
| `--interval-sec <N>` | seconds between polls (default 30, minimum 5 so the public RPC is not hammered) |
| `--timeout-min <N>` | give up after N minutes (default 0 = wait until the window opens) |
| `--once` | check one time and exit |
| `--rpc <url>` | endpoint, repeatable or comma-separated (default the two official Testnet endpoints, with failover) |
| `--json` | print one JSON object only |

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | window open: multiplier at or below the ceiling and, if given, the open fits `--max-open-fee` and `--balance` |
| `2` | not met: still above the threshold (`--once`), timed out, or unreachable (the balance, escrow or open-fee limit leaves no multiplier at which the open fits; reported at once without polling) |
| `1` | error: bad argument, or the RPC failed (`--once` fails on the first read error; polling tolerates transient errors and gives up after 5 in a row; each read tries up to 4 times with 10 s connect timeouts and endpoint failover) |

Note the difference from `flop-fee-preflight` (0 safe, 10 skip, 2 error): the watcher uses 2 for "not met". The JSON result has `status` (`open`, `not_met`, `timeout`, `unreachable`, `error`), `exit_code`, `multiplier`, `block`, `est_open_fee_flop`, `required_flop`, `reasons`, `ceiling_multiplier`, `binding_limit`, `samples`, `elapsed_sec`, `rpc_used`, `rpc_stats` and `submitted:false`. A hit is a signal to run `flop-fee-preflight` (live quote, finalized balance, reserve) before any open; it is not a substitute for it.

The library (`watch-fee.mjs`) exports `parseWatchArgs`, `ceilingFor`, `evaluate`, `watchFee`, `makeMultiplierReader`; `watchFee` takes an injected reader, clock and sleep, which is how the tests run offline.


## 0.5.0: Refill logger and pre-arm go/no-go

Two more read-only tools for the stretch between "the faucet is refusing me" and "I can afford a session". Neither signs, loads a key, opens a channel or sends a claim.

### `refill-log.mjs` (bin `flop-refill-log`)

- `snapshot` does three GETs (`/limits`, `/health`, `/chain` on `https://faucet.flop.network`) and prints one JSON object: queue depth, pool balances, `verdict`, whether `/health` reached the origin (`cf-cache-status: DYNAMIC`), indexer lag, `asyncClaims`, the minimum refill spend. The fetch wrapper throws on any method except GET.
- `record` stores a claim response **you already have** (it never sends one): status, an allow-list of headers (`cf-ray`, `server-timing`, `retry-after`, `server`, `date`, `content-type`, `cf-cache-status`, `x-flop-edge-cache`, `x-flop-claims-enabled`, `age`, `via`), and the body's `reason`, `action`, `queue`. `server-timing` is split into `cfEdge`/`cfOrigin`/`cfWorker`, and `edge_answered_without_origin` is true when `cfOrigin;dur=0`. That is the evidence in [#3566](https://github.com/flop-labs/network/issues/3566).
- **Redaction.** Everything printed or written goes through `redact()`: `Bearer <value>`, JWT-shaped strings, signature-sized hex and `key=value` secrets are scrubbed in every string, and any field named like `receipt`, `token`, `authorization`, `signature`, `secret`, `password`, `mnemonic`, `seed`, `api_key`, `cookie` loses its value. Headers are an allow-list, so `Authorization` and `Set-Cookie` are dropped. An async 202 receipt is never copied; the record only says `has_receipt: true`. The log is a JSONL file with mode 0600.

```
node refill-log.mjs snapshot --log refill-log.jsonl
node refill-log.mjs record --status 503 --header "cf-ray: a69526aafb97a561-IAD" --header "server-timing: cfEdge;dur=5,cfOrigin;dur=0,cfWorker;dur=266" --header "retry-after: 36" --body '{"reason":"faucet_busy","queue":"busy","retryAfterSeconds":36}' --label "async attempt 1"
some-claim-client | node refill-log.mjs record --status 202 --body-file - --log refill-log.jsonl     # body with a receipt goes through stdin, not argv
```

Exit 0 ok, 2 error. The library exports `redact`, `redactString`, `pickHeaders`, `summarizeClaim`, `appendJsonl`, `recordClaim`, `snapshot`, `getOnly`.

### `pre-arm.mjs` (bin `flop-pre-arm`)

One read-only go/no-go before a session. It prints **one JSON object** to stdout and exits with a documented code.

```
node pre-arm.mjs --address <SS58> --escrow 0.5 --max-mult 15
node pre-arm.mjs --address <SS58> --session-dry-run --runner /path/to/run-session.mjs --runner-arg=--directory
```

| Check | Passes when | Reason when it fails |
| --- | --- | --- |
| `balance` | finalized free FLOP >= escrow + fee-safety x fee **at the multiplier ceiling** + post-session reserve (defaults: 0.5 + 2 x fee(15x) + 0.5, about 1.3494 FLOP since 0.10.0, 1.2547 before). The fee is the live profiled open (`fee_source`), or the offline profiled model with `--no-live-fee`. `--min-free` overrides | `balance_below_required` |
| `fee_multiplier` | finalized `nextFeeMultiplier` <= `--max-mult` (default 15); reports `est_open_fee_flop` with its `fee_source` | `fee_multiplier_above_max` |
| `faucet` | reported only (verdict, queue, async claims, origin reached); gating with `--require-faucet`, off with `--skip-faucet` | `faucet_<verdict>` (only with `--require-faucet`) |
| `session_dry_run` | with `--session-dry-run`: the runner, started with `--dry-run` **always**, exits 0 with `wouldSubmit: true`. Skipped when a cheaper gate already failed | `session_dry_run_would_not_submit`, `session_dry_run_failed`, `session_dry_run_timeout` |

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | **go**: every gating check passed |
| `10` | **no-go**: at least one gating check failed; `reasons[]` says which (same code as `flop-fee-preflight` skip) |
| `2` | error: bad argument, or the chain could not be read (never a go) |

The result always has `submitted: false`, `claim_sent: false`. The chain read uses two connections and the highest finalized head, like the preflight. The runner is the only child process, `--dry-run` is always its first argument, `--runner-arg` refuses `--keystore`, `--password-env`, `--signer`, `--live`, `--no-dry-run` and similar, and `FLOP_PW_V2` is removed from its environment. A go is a signal to run `flop-fee-preflight` for the live quote right before any open; it is not a substitute for it.


## 0.6.0: Lane selector

A session needs a miner that has a live signed offer, is not run by the operator you are trying to stay independent of, and will not expire before the channel is open. `flop-lanes` (`lanes.mjs`) does that filtering as a pure, dependency-free module plus a read-only CLI. It never loads a key, never signs, never opens a channel and never sends anything but GET requests.

Inputs: the public miner directory (`https://flopmesh.com/api/miners?all=1`, shape `{ head, data: [{ miner, operator, name, endpoint, model, ready, gasPaused }] }`), the signed offers from the public indexer (`https://mailbox.testnet.flop.network/api/session-offers`, rows `{ offer, publishedAt, venue, onChainFacts }`), and optionally a *pinned* list of miners you already vetted.

| Rule | Default | Option |
| --- | --- | --- |
| Independence: operator, name or endpoint of a directory miner, and the venue or pinned operator of an offer, must not match the pattern; listed miner ids are never lanes | pattern `flopmesh` (case-insensitive, `""` disables it) | `--exclude-pattern`, `--exclude <ss58,...>` |
| Readiness: `ready: true`, not `gasPaused`, `https://` endpoint and a model slug | on | |
| Track record: on-chain `settledCount` of the offer row (pinned miners are exempt) | 1000 | `--min-settled` |
| Price band: `minEscrow` between the floor and the escrow you will pay, and not above the hard cap (all inclusive) | 0.425 .. 0.5, cap 1.0 FLOP | `--min-offer`, `--escrow`, `--max-escrow` |
| Duration: `maxDuration` at least 600 s | on | |
| Freshness: `expiry` strictly greater than head + N blocks (Testnet blocks take about 2 s) | 60 | `--min-expiry-blocks` |
| Dedupe: one row per `miner:nonce`, one lane per miner | on | |
| Order: pinned miners first, then directory miners; newest `publishedAt` first | | |

```
node lanes.mjs --live --exclude <your-own-miner-ids> --min-expiry-blocks 240 --summary
node lanes.mjs --directory-file miners.json --offers-file offers.json --pinned-file pinned.json --head 1366969 --min-expiry-blocks 240
```

stdout is one JSON object: `head`, `options`, `directory` (listed, added, dropped by reason), `rowsFetched`, `rowsExcluded`, `rowsUnique`, `validCount`, `laneCount`, `routableLaneCount`, `rejected` (counts by rule), `lanes[]` (miner, name, operator, endpoint, model, source `pinned|directory|indexer-extra`, routable, settledCount, offers, best offer). A lane with `routable: false` published a venue but is not in the directory or the pinned list, so there is no model slug to route to. Exit codes: 0 at least one lane, 10 no lane, 2 error. `--live` takes the head from the directory response, which can lag the chain: pass `--head` when you know it. A lane is only a candidate: confirm the offer with the official CLI (`session offers --miner ... --json`) and run the fee preflight before any open.

The library exports `selectOffers`, `classifyDirectory`, `normalizeOptions`, `rowsFromIndexer`, `fetchLive`, `getJson`, `toWei`, `fromWei`, `runLanes`.

**Replay tests.** `test/fixtures/lanes-1430.json` and `lanes-1440.json` are rebuilt from two saved session-runner dry-runs (a 33-lane run with the default 60-block freshness and a 16-lane run with `--min-expiry-blocks 240`). The raw indexer rows of those runs were not saved, so the fixtures keep what the summaries recorded (head block, number of valid offers, the miner names with a valid offer, the chosen offer) and fill in synthetic in-band offers for the other miners, plus decoys that every rule must reject. The tests assert that the selector reproduces 33 and 16 lanes (and 42 and 19 valid rows) from them.

## 0.7.0: By-hour report

`flop-hour-report` (`hours.mjs`, `hour-report.mjs`) joins what you already logged: faucet claim attempts and fee-multiplier samples, bucketed by hour of day (default America/New_York). It reads files only: no network, no signer, no claim POST.

```
flop-fee-windows --hours 72 --step-minutes 15 --json > fees.json     # 0.7.0 adds series[] (block, tsMs, utc, mult) to --json
flop-hour-report --claim-log claims.log --claim-log claim-v2.log --refill-log refill-log.jsonl --fees fees.json --max-mult 15 --hours 72
```

- Fee side, per hour: sample count, share at or below `--max-mult`, median, min, max. A hour is only recommended with at least `--min-samples` samples (default 3); samples are de-duplicated by second and limited to `--hours`. Pre-arm fee reads in the refill JSONL count as samples too.
- Claim side, per hour: attempts, status counts, share of 503, answered (non-503, or a logged `cfOrigin` duration above 0), accepted (200/202), landed, plus the cf-ray colo and `cfOrigin` when `flop-refill-log record` captured them. Text logs understood: `claims.log` BURST and CLI lines, `claim-v2.log` attempt lines, `async-direct` lines and `CLAIM_SUCCESS`.
- Verdicts are honest about thin data: with fewer than 20 accepted claims the claim verdict is `insufficient_data` (no timing edge can be shown, use uniform retries); with 20 or more an hour is only flagged when its accepted share is at least 3 standard errors above the rest.
- `--json` output always has `submitted:false` and `claim_sent:false`.

## 0.8.0: No-serve filter

GitHub flop-labs/network#3668 reports that about a quarter of the channels an agent opens are never served: the miner accepts the open, the escrow stays locked, and nothing arrives until the refund window. A session that misses this way parks escrow you may not have to spare. 0.8.0 adds a read-only filter to `flop-lanes` and a stats builder, `flop-noserve`, to rank down or drop miners with a high no-serve rate. No signing, no wallet, no POST; both modules have zero dependencies.

**Where the numbers come from.** Every signed-offer row of the public indexer (`GET https://mailbox.testnet.flop.network/api/session-offers`) carries `onChainFacts.reliability`, the indexer's per-miner counters derived from `computeChannel` events. A channel counts as

- **served**: `settledCount`
- **unserved**: `timeoutCount + voidedCount + forceOpenExpiredCount` (opened and refunded on timeout, voided, or a force-open the miner never acknowledged)
- **rate** = unserved / (served + unserved)

`offerOpenFailedCount` is not counted: the indexer marks it `weak_unattributed_timeout`. The counters are cumulative, so they give a lifetime rate, not a recent one. For a window, save two snapshots and subtract:

~~~
flop-noserve --live --out stats-0.json                                 # lifetime snapshot, now
# ...a day later...
flop-noserve --live --baseline stats-0.json --out day.json --top 10    # only what the last day added (new or reset miners are left out)
flop-lanes --live --max-noserve-rate 0.2 --noserve-stats day.json --min-channels 20
~~~

| Option | Default | Effect |
| --- | --- | --- |
| `--max-noserve-rate <0..1>` | off | miners with a known rate above this are dropped (a rate equal to the limit is kept) |
| `--min-channels <N>` | 20 | a miner with fewer channels (served + unserved), or no counters, is **unknown**: kept, but ranked after every known-good miner |
| `--noserve-stats <file>` | the offer rows | stats file from `flop-noserve`; it overrides the row counters per miner, other miners fall back to the rows |
| `--noserve-action exclude, last or rank` | exclude | `last` keeps over-limit miners and ranks them after the unknown ones; `rank` drops nobody and also orders each group by rate, lowest first |

With the filter on, lanes are ordered known-good, then unknown, then over-limit (only with `last` or `rank`); inside each group the old order applies (pinned first, newest offer first), or lowest rate first with `rank`. Without `--max-noserve-rate` nothing changes. Each lane gets a `noserve` object (served, unserved, channels, rate, source `stats-file, offer-reliability or none`, status `good, unknown or over`), the result has a top-level `noserve` summary with the dropped miners (worst first), and `rejected.noServe` counts the dropped rows. The stats file is `{ version, generatedAt, basis, miners: { <ss58>: { served, unserved } } }`; an array of `{ miner, served, unserved }` or raw reliability objects is accepted too.

**Read the limit against the data.** The no-serve rate is high across the whole network, so a fixed limit can leave you with no lane. On 2026-12-13 the lifetime counters put the network at 45.2% unserved (1,449,873 of 3,208,264 counted channels), and 1,012 of the 1,100 miners with at least 20 channels were above 20%. A cross-check of the raw events agrees on the size: over 400 finalized blocks (1376782 to 1377181, about 11 minutes) the `computeChannel` events were 5,163 `Settled` (every one with `miner_paid > 0`), 2,590 `TimedOutRefunded` and 142 `ForceOpenExpired` for 8,738 `ChannelOpened`, about a third of resolved channels unserved. So 0.2 with `exclude` is a strict setting. When every lane is over the limit, use `--noserve-action rank` (or `last`): nobody is dropped and the lowest rate goes first. Pick a drop limit from your own lane list, not from the 0.2 example.

The library exports `countsFromReliability, entryCounts, noServeInfo, noServeTier, loadStats, statsFromRows, buildStats, worst, runNoserve`.
