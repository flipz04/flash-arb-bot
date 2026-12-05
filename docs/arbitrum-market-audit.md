# Arbitrum One accounting and market audit

## Scope and fee accounting

The starting revision is `38d7f54034048afa88fe89e69ce2836e14079eb6` on
`codex-arbitrage-rebuild`. The previous capture finished before this audit
with 27,414 fresh quotes and zero positive after the live Aave premium.
The Sepolia deployment and its configurable test floor were outside this
Arbitrum One qualification change.

For WETH loans, qualify only when the final quote minus principal, the
pinned Aave premium, and the complete Arbitrum fee leaves positive wei.
Both venue fees and price impact are already reflected in swap outputs.
Aave's percentage math rounds half up. Oracle reads use the quote block,
validate the round and heartbeat, and check the sequencer status and
one-hour recovery interval. The regular read-only path has no inclusion
payment. Estimated per-transaction P/L retains a decimal string and WETH
qualification uses integer wei, including a one-wei net.

NodeInterface `gasEstimateComponents` reports all-in gas units. The fee
is `gasEstimate * baseFee`. L1 units are a breakdown of that result.
Re-estimate the actual guarded bytes when their profit guard changes.
The WETH payout guard is the estimated fee plus one wei. The matcher
requires the canonical head and rejects old headers even if the endpoint
continues serving the same hash. With no verified executor, the watcher
can emit a modeled lead with the fixture calldata. This result still
requires fee and execution verification on the fork.

The isolated Hardhat receipts measure EVM execution only. The replay
adds a separate, verified posting estimate to that local execution
cost exactly once. A revert has zero payout and a negative estimated
net equal to its fees. Replay alternatives at different states are
individual counterfactuals. Realized live P/L and failed-attempt costs
for these read-only runs were zero.

Sources

- [Arbitrum gas estimation](https://docs.arbitrum.io/arbitrum-essentials/how-to-estimate-gas)
- [Aave V3 flash loans](https://aave.com/docs/aave-v3/guides/flash-loans)
- [Chainlink sequencer status and recovery](https://docs.chain.link/data-feeds/l2-sequencer-feeds)

## Exact routable inventory

All routes borrow WETH at `0x82af49447d8a07e3bd95bd0d56f35241523fbab1`
(18 decimals), buy one token below, and swap back to WETH on a different
venue. The default loan sizes are 0.05, 0.25, and 1 WETH. The focused watcher
covers only WETH/USDC on Uniswap V3 fee 500 and PancakeSwap V3 fees 100/500.

| WETH pair token | Token address | Decimals | Active Uniswap V3 fee units |
| --- | --- | ---: | --- |
| USDC | `0xaf88d065e77c8cc2239327c5edb3a432268e5831` | 6 | 500, 3000 |
| USD₮0 | `0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9` | 6 | 500, 3000 |
| ARB | `0x912ce59144191c1204e64559fe8253a0e49e6548` | 18 | 500, 3000 |
| WBTC | `0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f` | 8 | 500, 3000 |
| wstETH | `0x5979d7b546e38e414f7e9822514be443a4800529` | 18 | 100, 500 |
| weETH | `0x35751007a407ca6feffe80b3cb397736d2cf4dbe` | 18 | 100, 500 |
| LINK | `0xf97f4df75117a78c1a5a0dbb814af92458539fb4` | 18 | 500, 3000 |

| Venue | Router | Quote target | Fee model and scope |
| --- | --- | --- | --- |
| Uniswap V2 | `0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24` | Same router | Constant-product V2 with 30 bps swap fee. Seven markets. |
| SushiSwap V2 | `0x1b02da8cb0d097eb8d57a175b88c7d8b47997506` | Same router | Constant-product V2 with 30 bps swap fee. Six markets. |
| Uniswap V3 | `0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45` | `0x61ffe014ba17989e743c5f6cb21bf9697530b21e` | Concentrated liquidity, fixed per-pool fees. Seven markets. |
| PancakeSwap V3 | `0x32226588378236fd0c7c4053999f88ac0e5cac77` | `0xb048bbc1ee6b733fffcfb9e9cef7375518e25997` | Concentrated liquidity, fixed per-pool fees. WETH/USDC at 1 and 5 bps. |
| Camelot AMMv3 | `0x1f721e2e82f6676fce4ea07a5958cf098d339e18` | `0x0fc73040b26e9bc8514fa028d998e73a254fa76e` | Algebra V1.9, directional/dynamic volatility fees. Seven markets. |

At block 529889987, router bytecode exposed the corresponding swap ABI and
router/quoter factory reads matched the queried factories. Pool factory reads
returned all configured pools except Sushi WETH/weETH. Its factory returned
address zero again at 529891161. Removing that market-venue leg yields 86
directed routes and 414 fee-tier/size jobs. Recorded Camelot AMMv3 quoter
fees ranged from 50 to 2,898 units of 1e-6. The captured quote outputs,
including the effective dynamic fee at that state, drive P/L.

Sources

- [Uniswap V2 deployments](https://developers.uniswap.org/docs/protocols/v2/deployments)
- [Uniswap V3 Arbitrum deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-arbitrum-deployments)
- [Sushi V2 Core](https://github.com/sushiswap/v2-core)
- [PancakeSwap V3 deployments](https://developer.pancakeswap.finance/contracts/v3/addresses)
- [Camelot Arbitrum One deployments](https://docs.camelot.exchange/contracts/arbitrum/one-mainnet/)
- [Camelot AMMv3](https://docs.camelot.exchange/protocol/amm-v3/)

## Candidate additions

The block-529889987 probe completed 233 of 243 first-leg quotes and
2,000 of 2,136 chained round trips. None returned positive after the
5 bps Aave premium. The wider audit took 42 s for the first stage and
69 s for chained returns over the public RPC path, including a split
after an RPC execution timeout. Those durations characterize this research
matrix. Each narrow addition's extra job count below is a workload
projection. The swap-only quoter gas counts exclude Aave and executor
overhead. The negative after-premium margins make that additional gas
irrelevant to qualification in this snapshot.

| Priority | Potential first market | Evidence at existing loan sizes | Integration |
| --- | --- | --- | --- |
| 1 | PancakeSwap V3 WETH/WBTC fee 100 | 192 WETH pool balance, 534 swaps over 4,800 blocks, 3/3 first-leg quotes. Fee plus price impact grew from 1.28 to 5.61 bps across the size grid. Swap quote gas ranged from 121k to 155k. Best screened route about −$0.075 after Aave. | Existing ABI. A single tier would add 30 full-catalog jobs. |
| 2 | Uniswap V3 WETH/weETH fee 3000 | 10.18 WETH pool balance, zero swaps in the same interval, 3/3 quotes. Fee plus impact ranged from 30.12 to 32.50 bps. Swap quote gas around 96k–99k. Best side about −$0.068 after Aave. | Existing ABI. One tier would add 12 jobs. |
| 3 | Camelot AMMv2 WETH/wstETH | 18.66 WETH pool balance, one observed swap, 3/3 quotes. Best screened route about −$0.231 after Aave. This pool probe measured the effective output without inferring a generic fixed fee or impact from a reserve ratio. | Custom stables and directional fees. The router's referrer-aware swap requires an executor adapter. About 30 jobs for one market. |
| 4 | Uniswap V4 no-hook WETH/USDC | The no-hook sweep found 21 pools with active liquidity among 56 common ETH/WETH keys. Four were wrapped-WETH keys and yielded nine successful chained quotes. The wrapped USDC 500-tier pool quoted 3/3, with 12.03 bps fee plus impact and about 43k swap quote gas at 0.05 WETH. Best wrapped round trip about −$0.236 after Aave. | Requires pool keys, a V4 execution adapter and hook policy. About 42 jobs for one USDC key. |
| 5 | Camelot AMMv4 base WETH/WBTC | 0.64 WETH pool balance and no matching swaps in the sample. Three sizes quoted with a reported 5 bps fee, but fee plus impact ranged from 44.69 to 6,901.63 bps. Best route about −$0.359 after Aave. | Integral router and quoter use a deployer parameter. Custom deployers and plugins were outside the base-pool probe. About 30 jobs for one market. |

WETH balances indicate inventory, while active tick liquidity and executable
quotes determine depth. Native-ETH V4 pools additionally require wrapping
support. The V4 probes were read-only, and none of the additions justified an
executor or watcher change. The broad discovery tool has its own quote-only
list and should not be treated as an execution catalog.

Sources

- [Camelot AMMv2](https://docs.camelot.exchange/protocol/amm-v2/)
- [Camelot AMMv2 directional fees](https://docs.camelot.exchange/protocol/amm-v2/dynamic-directional-fees/)
- [Camelot AMMv4](https://docs.camelot.exchange/protocol/amm-v4/)
- [Algebra Integral pool keys and custom deployers](https://docs.algebra.finance/algebra-integral-documentation/algebra-integral-technical-reference/integration-process/interaction-with-pools/getting-data-from-pools)
- [Uniswap V4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments)

## Before and after

Three pinned full-catalog scans at 529889987, 529730893, and 529891161
attempted 438 quotes on the baseline and 414 after pruning the absent
Sushi pair. Each run returned the same 414 successful quotes, with
identical amounts and Aave premiums. Individual quote failures fell
from 24 to zero per block. No completed candidate was positive after
Aave on those blocks. The median full scan fell from 5.42 s to 2.85 s.
At the slower archived block, the median comparison concealed a
19.10 s baseline versus 19.53 s on the updated code.

Both live read-only watchers ran simultaneously for 305 seconds. The
baseline connection fell back to polling. Overall fresh quote counts
were 132 before and 690 after, so transport availability makes that
comparison unsuitable for attributing a speed improvement to the code.
The 30 matched WebSocket trigger/pool groups had 13 fresh decisions
before and 12 after. Their median decision latency was 199 ms before
and 213 ms after, with median head lag one block in both. The measured
p95 was 420 ms before and 590 ms after. Neither observed fresh
post-Aave-positive or fee-qualified opportunities. The runs completed
900 and 1,308 individual quotes with zero individual quote failures.
There were zero and one whole-snapshot RPC failures, respectively.
This comparison exercised the new sequencer read. A subsequent smoke
run exercised the final wall-clock freshness guard.

Two known historical cases were prepared with the new fee-plus-one-wei
guard and replayed with identical calldata at their source and successor.
These are historical regression fixtures and independent counterfactuals.

| Quote block | Size | Source payout | Source estimated fees | Source net USD | Next-state net USD |
| --- | ---: | ---: | ---: | ---: | ---: |
| 529730891 | 1 WETH | 0.005526834784916589 WETH | 0.00001988415198 ETH | +8.32325148 | −0.03125575, swap guard reverted |
| 529730892 | 0.05 WETH | 0.000096795545827717 WETH | 0.000019120122088 ETH | +0.11739929 | −0.02866531, profit guard reverted |

Both source payouts matched the executor event and owner's token balance
change. The replay uses the following block's end state.
The main bottleneck remains positive margin that lasts into an executable
state. The next measurable gap is the lifetime of WETH/WBTC discrepancies
in the active PancakeSwap 100 pool versus existing WBTC venues, with the
same loan sizes and all-in exact-calldata fees. A targeted read-only
experiment can establish whether that pool deserves a production route.
