# Changelog

## 0.10.0
- `flop-pre-arm` prices the open live: with a connection it uses the real `openChannelWithProfiledOffer` fee (open-pricing.mjs, the same code as `flop-fee-preflight`) for `est_open_fee_flop`, and for the balance requirement at the ceiling it uses a model derived from that same reading. Every number is labelled `fee_source` (`profiled`, `offer`, or `model-profiled` when no live price was used) in the top-level result and in the `balance` and `fee_multiplier` checks. At 43.98x the 0.9.0 pre-arm read 0.372574 FLOP against about 0.50 real.
- Offline model rebuilt for the profiled call. `DEFAULT_FEE_MODEL` (fee-windows.mjs; used by `flop-fee-watch`, `flop-fee-windows` and pre-arm's offline path) is now derived in the new `fee-model.mjs` from one live `queryFeeDetails` reading (`PROFILED_CALIBRATION`, Testnet block 1382831): a = baseFee + lenFee = 0.00052245 FLOP, b = adjustedWeightFee / multiplier = 0.011613 FLOP per 1x (was 0.00845929, fitted on the `forceOpen` placeholder, 27% low). The old model stays exported as `PLACEHOLDER_FEE_MODEL`.
- Effect on thresholds: the pre-arm free-FLOP requirement at the default 15x ceiling is now 1.3494 FLOP (was 1.2547): 0.5 escrow + 2 x 0.1747 fee + 0.5 reserve. `flop-fee-watch --balance` ceilings drop by the same ratio (the 0.391225 FLOP wallet fits an open only at about 16.4x, not 22.5x). `flop-fee-windows` open-fee columns read about 37% higher.
- New `flop-fee-calibrate` (`calibrate.mjs`, read-only): prices the real call at the finalized head, prints the `queryFeeDetails` split to paste into `PROFILED_CALIBRATION`, the model derived from it and the drift of the shipped model (0 at calibration).
- `open-pricing.mjs`: `priceOpenCalls` also asks `queryFeeDetails` (best effort), `quoteOpenFee` returns `feeDetails` (the chosen call's base, length and weight fee, only when they add up to the fee exactly). The fee itself is unchanged, so `flop-fee-preflight` output is unchanged.
- New optional flag `flop-pre-arm --no-live-fee` (offline model only). All existing flags, defaults, exit codes and JSON fields are unchanged; new JSON fields are `fee_source`, `est_open_fee_model_flop` and (only if live pricing failed) `fee_problem`.
- Tests: 166 existing plus 16 new (`test/feemodel.test.mjs`). Five existing assertions that hard-coded the placeholder model's numbers were updated (pre-arm requirement 1.2547 to 1.3494 and the 1.3 FLOP pass case; fee quotes and ceiling in windows.test.mjs; one watch.test.mjs scenario that would otherwise poll forever), and the old numbers are asserted against `PLACEHOLDER_FEE_MODEL`.

## 0.9.0
- Open fee is priced on the real `computeChannel.openChannelWithProfiledOffer` call (and `openChannelWithOffer`, max wins) via fake-signed `queryInfo`, with the argument order the official SDK uses. The `forceOpen` placeholder quoted about 37% low at 46x (0.3913 vs 0.5371 FLOP).
- Falls back to the placeholder only if no real call can be built or priced; output says `fee_source: "placeholder-fallback"` and lists `fee_problems`.
- New JSON fields: `fee_source`, `fee_by_call_flop`, `placeholder_fee_flop`, `fee_problems` (only when something was skipped). `live_fee_flop` is now the chosen (real-call) fee.
- New module `open-pricing.mjs` and `test/openpricing.test.mjs` (14 tests). Still read-only: no signer, no submit.

## 0.8.0
No-serve lane filter (`flop-noserve`, `flop-lanes --max-noserve-rate`).

## 0.7.0
Offline by-hour report (`flop-hour-report`).

## 0.6.0
Lane selector (`flop-lanes`).

## 0.5.0
Refill logger (`flop-refill-log`) and pre-arm go/no-go (`flop-pre-arm`).

## 0.4.0
Read-only fee-window watcher (`flop-fee-watch`).

## 0.3.0
Historical fee-window analyzer (`flop-fee-windows`).

## 0.2.0
RPC failover and faucet diagnostic.
