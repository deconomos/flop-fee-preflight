# Changelog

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
