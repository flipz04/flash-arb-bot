# Uniswap V3 direct flash-swap experiment

The isolated executor takes the first swap output from a canonical Uniswap V3 pool. It swaps that output back while the first pool is still waiting for its input, repays the pool, and forwards the remaining WETH to the owner. The quoted swap outputs already account for both pool fees and price impact. This path pays no Aave premium. It checks the full first-leg input, both slippage bounds, the deadline, and the same profit guard used by the Aave scanner.

The read-only watcher supports this path with `ARBITRUM_UNI_V3_FLASH_SWAP=true`. Its direct mode requires a trusted, compatible executor address for an all-in Arbitrum estimate and an unsigned transaction simulation. The Hardhat runner can install the fixture locally. It verifies the quoter's factory and reconciles the `ArbitrageExecuted` event with the measured WETH balance change. Hardhat measures execution gas. The Arbitrum NodeInterface supplies the separate posting estimate at the pinned block. Both components are priced at that block's L2 base fee and counted once. This simulation has no inclusion payment.

## Prepare an Arbitrum One deployment

Set the RPC URL and the intended owner's public address. If the signing
account for deployment differs from the owner, set `DIRECT_EXECUTOR_DEPLOYER`
to its public address so the estimate uses the same sender. The script
uses the canonical Arbitrum One Aave V3 Pool Addresses Provider and Uniswap
V3 factory, validates the dependencies on-chain, and builds the
`UniV3FlashSwapExecutor` constructor from the compiled artifact.

```sh
npm ci
npm run compile
export ARBITRUM_RPC_URL='<Arbitrum One RPC URL>'
export DIRECT_EXECUTOR_OWNER='<owner wallet address>'
npm run deploy:direct
```

The default command simulates the constructor and reports the all-in ETH
estimate, with the L1 posting component shown separately for reference.
When authorized to deploy, load `PRIVATE_KEY` for a funded deployment
signer into the local process environment and run:

```sh
npm run deploy:direct -- --deploy
```

The deployer pays the one-time gas fee. The gas limit includes 20% headroom
and the maximum fee per gas is twice the estimated base fee. The script
checks that the signer can cover this cap. It waits for a successful
receipt and verifies the exact deployed runtime and on-chain owner,
Uniswap factory, Aave provider, and Aave pool before printing the executor
address. If verification or the RPC fails after submission, use the printed
transaction hash to check the receipt before retrying.

You can independently verify an existing executor using the same owner
and RPC configuration, without a key:

```sh
npm run deploy:direct -- --verify '<executor address>'
```

Use the verified address for the read-only watcher. Leave the deployment
signing key out of the watcher environment. To use a WebSocket, also set
`ARBITRUM_WS_URL` and `ARBITRUM_QUOTE_ON_WS=true` on an endpoint that
supports the quote state overrides.

```sh
export MAINNET_CONTRACT_ADDRESS='<verified direct executor address>'
env -u PRIVATE_KEY ARBITRUM_UNI_V3_FLASH_SWAP=true node scripts/event-triggered-scan.js --watch 60
```

## Reproduce the comparison

Set `ARBITRUM_RPC_URL` to an Arbitrum One archive RPC. Use a new name for each results file and leave `MAINNET_CONTRACT_ADDRESS` unset. The runner sends test transactions only to its in-process Hardhat fork.

```sh
route='WETH/USDC Uniswap V3 → PancakeSwap V3'
for direct in false true; do
  env -u MAINNET_CONTRACT_ADDRESS \
    ARBITRUM_REPLAY_UNI_V3_FLASH_SWAP="$direct" \
    ARBITRUM_REPLAY_BLOCK=529807937 ARBITRUM_REPLAY_MARKET=USDC \
    ARBITRUM_REPLAY_ROUTE="$route" MAINNET_TRADE_SIZES=0.005,0.01,0.025,0.05,0.25,1 \
    ARBITRUM_REPLAY_RESULTS_FILE="/tmp/flash-swap-529807937-$direct.json" \
    npm run simulate:fork
done

env -u MAINNET_CONTRACT_ADDRESS ARBITRUM_REPLAY_UNI_V3_FLASH_SWAP=true \
  ARBITRUM_REPLAY_BLOCK=529807938 \
  ARBITRUM_REPLAY_CAPTURE_FILE=/tmp/flash-swap-529807937-true.json \
  npm run simulate:fork
```

Each entry in the results file represents an alternative trade on the same source state. The runner restores its snapshot after each replay. Count source blocks, rather than trade sizes, when assessing the number of independent opportunities.

## Historical results

Each block used the same 24 quotes per funding method, with six sizes and four fee combinations. All quotes completed. Net below uses the receipt payout and estimated Arbitrum fees at the source block.

| Source block | Aave positive variants | Direct positive variants | Best direct net | Direct variants positive at next block close |
| --- | ---: | ---: | ---: | ---: |
| 529807652 | 0 | 1 | $0.00798 | 0 |
| 529807937 | 0 | 3 | $0.01586 | 0 |
| 529818341 | 0 | 1 | $0.00526 | 0 |
| 529730892 | 6 | 8 | $0.27279 | 0 |

All 13 exact next-block replays reverted on the profit guard. The modeled fee for those failed attempts ranged from $0.01442 to $0.02754. At block 529730892, the matched 0.05 WETH trade through the Uniswap 500 and PancakeSwap 100 pools used 455,772 execution gas directly and 584,512 with Aave. Estimated net increased from $0.11739 to $0.16034 for that trade.

## December 3 read-only observation

From 4:53:15 to 4:58:15 p.m. Central, the observer sampled WebSocket heads no more than once every 900 ms and quoted six sizes across Uniswap V3 500 and PancakeSwap V3 100 and 500. The same quotes apply to either funding method because the trade amount and both swaps are unchanged. The observer checked that each quote remained at the canonical RPC head after quoting.

Of 226 completed block evaluations, 215 passed freshness. Their 2,580 round-trip quotes produced zero positive margins after the swaps alone. The best was approximately −$0.00401 before gas or an Aave premium. Median decision latency on fresh blocks was 137 ms and p95 was 181 ms, measured from the observed head. A further 60 block evaluations failed at the RPC stage and were excluded from the quote counts. This was a sampled, five-minute observation.
