# flop-fee-preflight

A small, read-only check to run **before** a FLOP Testnet `computeChannel.forceOpen`.

## Why

A failed dispatch still pays its fee. During the runtime 1014047 fee spike on Testnet, `transactionPayment.nextFeeMultiplier` read roughly 270x to 710x. Three `forceOpen` calls that failed with `Token.FundsUnavailable` (escrow plus fee exceeded the free balance) were still charged about 2.3, 2.2 and 5.6 FLOP, which emptied a freshly refilled wallet and left it unable to meet the faucet's refill spend requirement. The same pattern is described in [flop-labs/network#2790](https://github.com/flop-labs/network/issues/2790), [#2787](https://github.com/flop-labs/network/issues/2787) and [#2845](https://github.com/flop-labs/network/issues/2845).

A client that checks the live fee and the finalized free balance first would have skipped those opens.

## What it checks

For the wallet you pass, against the finalized head of the chain:

1. **Finalized free balance** vs the best-block balance. If a refill is still ahead of finality, it refuses (`balance_not_finalized`).
2. **`transactionPayment.nextFeeMultiplier`.** If it is above `--max-multiplier` (default 20), it refuses (`fee_multiplier_too_high`).
3. **Live fee of the open.** It builds a `computeChannel.forceOpen` extrinsic with placeholder hashes, fake-signs it, and asks `transactionPaymentApi.queryInfo` for the fee. `queryInfo` is weight and length based, so the placeholder identity prices the same call a real open would be. The extrinsic is never dispatched.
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

- It prices `forceOpen` as the runtime exposes it today (miner, model hash, measured root, decode policy hash, precision, channel id, params, escrow, nonce). If that call's signature changes, the script fails with an error instead of guessing.
- Public RPC endpoints can sit behind several nodes that are a few blocks apart, so two runs a moment apart can report different finalized blocks. The fee can also move between the check and the submission, which is why the reserve is a multiple of the quote.
- A passing check does not guarantee the open will succeed. It only avoids the specific failure of paying for an open that cannot afford itself.

## Test

```sh
npm run check   # syntax
npm test        # decision logic, no network
```

## License

MIT
