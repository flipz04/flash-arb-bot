# Arbitrum scanner engineering review

## Branch and work preservation

The original checkout was `/workspace/flash-arb-bot` on local `work` at
`ab20bcb`, which matched GitHub `main`. It had 11 modified files and three
untracked files, with nothing staged and no local-only commits. Its edits were
copied into a new worktree at `/workspace/overnight-optimization`. The original
checkout retains its edits.

| GitHub branch | Tip | Compared with original HEAD | Relevant content |
| --- | --- | --- | --- |
| `main` | `ab20bcb` | Same commit | Sepolia scanner, discovery workflow and fork workflow placeholder |
| `working-bot` | `09d3f17` | 8 unique commits, original HEAD has 2 | Runnable fork simulator, quote request limits and timeouts |
| `arbitrum-fork-simulation` | `a3a9675` | 30 unique commits, original HEAD has 15 | Separate simulator and discovery registry, configurable scanner |
| `dev/five-minute-fee-audit` | `a1b7cab` | 2 unique commits, original HEAD has 4 | Nitro L1/L2 diagnostics and separate L1 estimate |

`working-bot` was the base because its simulator and quote timeout work could
carry forward alongside the unpublished mainnet scanner. The preservation
commit combines both pricing implementations, retaining working-bot's quote
timeouts and fallback limit with V2 support and pinned-block Multicall.

## Fee and execution findings

- Nitro's total estimate includes the L1 posting component in L2 gas units.
  The scanner subtracts those units to isolate execution and uses the L2 base
  fee from the same response for both costs. The L1 base fee is diagnostic.
  Raw costs and explicitly buffered costs are available separately.
- On Arbitrum One block 529720933, a read-only WETH call returned 32,136 total
  units, of which 770 were L1-equivalent units. The L2 base fee was 20,102,000
  wei. The independent L1-only method produced 766 units for that payload.
  The scanner uses the integrated estimate for an existing executor. The
  fork simulator uses the standalone method for its local fixture and is
  therefore an approximation.
- The simulator previously multiplied its L1 estimate by a separate latest
  fee lookup and took the premium from the latest local block. It now uses
  the source block and matching base fee, and rejects nonlocal Hardhat runs.
  The fork workflow previously checked out working-bot regardless of which
  branch was selected. It now uses the selected ref.
- The scanner derives the gas-inclusive profit guard in borrowed token units
  and reprices the resulting calldata. A candidate requires a self-consistent
  fee estimate and guard. The exact payload is then used for the pinned-block
  simulation. This protects the successful trade's modeled surplus. Failed
  transactions could still incur gas if live submission is enabled someday.
- Both legs use router or quoter output after swap fees and price impact.
  Aave's live simple-loan premium is applied with half-up rounding. The
  executor separately enforces each leg's minimum output and a final
  borrowed-token profit floor. Current mainnet PlanGas routes borrow WETH,
  so ETH gas and WETH profit share units before the USD conversion.
- PancakeSwap V3 discovery was probing 0.30% in place of 0.25%. The pinned
  WETH/USDC probe returned a quote at fee 2500 and none at fee 3000. Price
  impact made the sampled 2500-tier quote much weaker than the 500 tier.

## Measured results

The public Arbitrum One RPC was queried with read-only calls. No wallet,
private keys, transactions, or paid service were used.

| Block | WETH size grid | Completed / attempted | Positive after premium | RPC requests |
| --- | --- | ---: | ---: | ---: |
| 529720933 | 0.05, 0.25, 1 | 354 / 378 | 0 | 27 |
| 529720933 | 0.01, 0.10, 0.50, 2 | 472 / 504 | 0 | 34 |
| 529720957 | 0.05, 0.25, 1 | 354 / 378 | 0 | 27 |

The least-negative route on both sampled blocks used Uniswap V3 → Camelot
Algebra for WETH/wstETH. On the default grid it lost about 0.00003002 WETH
after premium at 0.05 WETH, before gas. At the alternate grid's 0.01 WETH
size it lost about 0.00000597 WETH. There is no evidence in this sample of a
positive trade or a universally optimal size. The default grid is retained
and a bounded override is available through `MAINNET_TRADE_SIZES`.

At block 529721129, three interleaved runs apiece compared the default
market catalog at batch sizes 20 and 32. Each run returned an identical
digest of quote amounts and errors. The 32-call batch reduced the number of
RPC requests from 27 to 19 and the median runtime from 2.595 to 1.815 seconds.
This result is for the public endpoint at that block. Other providers can
lower the limit with `SCAN_QUOTE_BATCH_SIZE`.

## Validation and remaining work

The final local Hardhat suite passed 15 tests, including the contract's
repayment and minimum-profit path, quote batching, both USD thresholds, the
PancakeSwap tier, and L1 repricing when the profit guard alters calldata.
The fork safety check rejected a nonfork Hardhat invocation before entering
the simulation loop. Public NodeInterface, Aave, and DEX reads were checked.
The full six-minute fork and a mainnet executor simulation were outside this
validation. No compatible deployed mainnet executor address was available
in the checkout configuration for the scanner probes.

The seven active markets cover two-leg WETH round trips across four venue
integrations. Discovery covers six integrations and 47 candidate pairs,
but stops at pre-gas surplus. Neither short snapshot establishes a win rate.
Batches take seconds on the sampled RPC. Competition and state changes can
make a pinned-block result stale before the next decision. Fixed size grids
can miss opportunities between samples, and the fork's gross-first route
selection can omit a cheaper route with better net profit.

For the next stage, use an existing mainnet executor or a reproducible
read-only fork to replay more blocks. Log gas, simulated surplus, quote
age, stale or reverted candidates, and net opportunity frequency. Use that
evidence to decide whether to add more route types, prioritize pool updates,
or refine sizes around candidates that first clear a conservative floor.

## Receipt-backed scanner replay

Run against an Arbitrum One RPC that can serve historical state.

```sh
ARBITRUM_RPC_URL=<read-only-rpc> ARBITRUM_REPLAY_BLOCK=529734434 npm run simulate:fork
```

With a compatible `MAINNET_CONTRACT_ADDRESS`, the harness uses the executor
and impersonates its owner only on Hardhat. Otherwise it calls the existing
constructor without broadcasting and installs the returned runtime and
constructor storage through local Hardhat state overrides. Set
`ARBITRUM_REPLAY_MARKET=USDC` to replay the WETH/USDC market alone. The source
block hash must match the fork, and the scanner uses its default WETH route
catalog, trade sizes and $0.02 floor. A losing control uses scanner slippage
parameters with a zero floor so the actual Aave repayment guard decides it.

The harness records the locally mined receipt and, for a success, checks
the event's premium and profit against the scanner and the actual owner-token
balance delta. It prices measured EVM execution gas at the pinned Nitro L2
base fee and adds the standalone L1 posting charge, cross-checked against
ArbGasInfo at the same block. This is an estimate of mainnet fees for the
fork transaction. The receipt's execution gas and token balance delta are
fork measurements. Both candidate runs revert their local snapshots afterward.

On block 529734434, 354 of 378 candidates completed quoting and none
qualified. A real scanner control borrowing 0.05 WETH via Camelot Algebra
and Uniswap V3 on WETH/weETH reverted with `NOT_PROFITABLE`. Payout was zero,
execution used 556,330 gas, and the estimated L1 posting charge was
0.000007250143488 ETH. The estimated total fee was 0.000019065480028 ETH,
making estimated net −0.000019065480028 ETH. No successful mainnet-state
candidate or live profit was demonstrated.

## Event-driven experiment and PancakeSwap integration

Five-minute snapshots can miss abrupt pool dislocations. To test this, we
examined the 10,349 Swap events in the same hour at the Uniswap V3 500-tier
WETH/USDC pool `0xC6962004f452bE9203591991D15f6b388e09E8D0` and screened
the four blocks with the largest individual WETH swap. The research grid
included WETH sizes 0.005, 0.05, 0.25 and 1, and separate-fee pools with the
same router. The best quotes were:

| Block | Largest swap | Candidates above Aave premium | Best surplus after premium, before gas |
| --- | ---: | ---: | ---: |
| 529730646 | 85.20 WETH | 0 | −$0.00449 |
| 529730891 | 79.10 WETH | 22 | $8.35330 |
| 529730892 | 55.38 WETH | 9 | $0.14630 |
| 529730246 | 52.85 WETH | 3 | $0.00354 |

These are targeted samples rather than an estimate of general opportunity
frequency. The positive edge changed direction between consecutive blocks.
Separate read-only probes included stablecoin round trips, additional fee
tiers, different sizes and a small set of three-leg cycles. No strategy
was promoted from those probes alone.

The active catalog adds only PancakeSwap V3's 100 and 500 tiers for
WETH/USDC. The router and quoter returned matching factory and pool
deployer addresses on Arbitrum One. The catalog uses the existing V3
executor ABI and the existing $0.02 minimum. The research size grid did
not replace the production defaults.

On block 529730891, the active WETH/USDC scan completed 114 quotes,
identified 12 candidates above the Aave premium, and found 11 candidates
above its buffered gas and profit floor. The best candidate borrowed
1 WETH, swapped through PancakeSwap V3 500 then Uniswap V3 500, and cleared
its approximately 0.0027634174 WETH calldata floor on the isolated fork.
Receipt event and owner balance delta both reported 0.005526834784916589
WETH paid out after the 0.0005 WETH Aave premium. Measured execution gas was
623,111. Pinned Nitro returned 139,066 L1 gas-equivalent units.
Estimated total fees were 0.000019911111948 ETH, for 0.005506923672968589
ETH estimated net, or $8.32321 at the pinned mark. Scanner estimated net
using buffered fees was $8.30952. A losing control reverted with
`NOT_PROFITABLE`, paid out zero, and incurred an estimated $0.03074 fee.

The fork executor was installed by local state overrides after simulating
the existing constructor. No deployment transaction was sent. Receipts
prove local execution and payout under historical state. They do not
establish a reachable live inclusion slot or repeatable profit.

To reproduce the full WETH/USDC replay at this block:

```sh
ARBITRUM_RPC_URL=<archive-rpc> ARBITRUM_REPLAY_BLOCK=529730891 \
  ARBITRUM_REPLAY_MARKET=USDC npm run simulate:fork
```

For a narrower replay, set `ARBITRUM_REPLAY_ROUTE` to the exact scanner
route label. The scanner also splits aggregate calls on explicit gas
exhaustion. The previous failure aborted the broad scans even with
eight-request batches. The first two wide reruns at 32 completed 2,192 of
2,880 and 2,185 of 2,880 candidate quotes respectively, both with zero
positive pre-gas results. The third wide rerun hit a transport timeout.

The reverse route also succeeded on block 529730892. A 0.05 WETH loan
used Uniswap V3 500 then PancakeSwap V3 100 and paid out
0.000096795545827717 WETH after the 0.000025 WETH premium. It used
584,512 execution gas and an estimated 135,303 L1 gas-equivalent units.
The scanner's buffered estimate was $0.10385 net. Using measured gas,
the estimated fee was 0.00001913844122 ETH and estimated net was
0.000077657104607717 ETH, or $0.11737. A losing control in that state
reverted with zero payout and about $0.02996 in estimated fees.

Rechecking the original 12 evenly spaced snapshots with the expanded
WETH/USDC catalog completed 1,368 of 1,368 candidates. None cleared the
Aave premium. This reinforces the distinction between event-driven
research and sparse polling, but the four selected large-swap blocks
are too few to estimate capture rate or expected return.

## Event-triggered capture experiment

Run the two pinned historical regressions or a read-only watch:

```sh
ARBITRUM_RPC_URL=<archive-rpc> node scripts/event-triggered-scan.js
ARBITRUM_RPC_URL=<read-only-rpc> node scripts/event-triggered-scan.js --watch 60
```

The watcher polls for Swap logs from the Uniswap V3 WETH/USDC 500-tier pool.
It groups multiple swaps in a block and, under load, quotes the newest
event block in each poll range. It measures dropped older event blocks.
The focused job quotes 12 candidates in the two replay directions
instead of 114 across the entire WETH/USDC catalog. The narrower workload
can miss opportunities on other routes. Both scans keep the same three
trade sizes and the $0.02 net floor.

Historical regressions checked that quotes at both source blocks matched
the measured payout from their existing fork receipts. The script
prepared the same route and size, with the original two slippage limits
and a gas-inclusive floor. It priced source-calldata L1 posting with
Nitro and used the successful fork's execution gas with the scanner's
20% buffer. Delayed end-of-block quotes were compared against those
fixed guards. The failure cost is the estimated fee from the losing
control at the source block, used as a proxy for a delayed revert.

| Source block | Log read | Focused quote | Full market quote | Calldata and fee preparation | First sampled guard failure |
| --- | ---: | ---: | ---: | ---: | --- |
| 529730891 | 153 ms | 4,967 ms | 3,912 ms | 156 ms | +1 block |
| 529730892 | 156 ms | 1,292 ms | 6,225 ms | 542 ms | +1 block |

Both original payloads were modeled as reverts at every sampled delay
from +1 through +8 blocks. The first failing blocks share their source
block's one-second timestamp. These are end-of-block bounds and cannot
determine transaction ordering inside the following block. The focused
queries reduced the quote workload but did not consistently reduce
archival RPC wall time. The preparation measurement includes encoding
and a Nitro L1 quote with replay-calibrated L2 gas. It excludes signing,
a fresh full-transaction gas simulation, broadcast and inclusion.

The 60-second read-only watch quoted 17 event blocks, coalesced 10 older
event blocks, and recorded zero quote failures. No quoted candidate
cleared the Aave premium. Median head poll plus log fetch was 251 ms.
Median block timestamp age at detection was 1.782 s (1.210–3.212 s).
Median quote latency was 1.024 s (0.956–1.104 s). At the decision,
the observed head was 3–11 blocks beyond the trigger, with median 7.
Block timestamps have only one-second precision, and age includes provider
and clock effects. Preparation latency was measured historically because
the live sample yielded no candidate to prepare.

Using the source-state buffered net and the losing control cost, an
included attempt yields approximately +$8.31719 or −$0.03074 for the
first case, and +$0.11159 or −$0.02996 for the second. With success
probability p, net expectation is p times the success net minus (1 − p)
times the failed fee. The break-even probabilities are 0.37% and 21.17%.
The experiment does not measure a live success probability. Inclusion
at the next sampled block close would have lost about 3 cents per
attempt in both regressions. A stale candidate dropped before broadcast
costs zero transaction fees. The measured public-RPC polling path was
already several blocks behind before it could attempt submission.

## Fresh-head pipeline and December 4 launch assessment

Baseline `2eff33c` had two bottlenecks. It quoted the trigger block even
when its RPC had a newer head, and it serially fetched header, oracle,
Aave premium and both quote legs. The return leg still depends on the
exact first-leg amount. Premium, oracle, block header and first-leg
reads now overlap with bounded work, with both Chainlink reads pinned
to the source block. Event monitoring continues during a scan and
retains only the newest pending event. The runner quotes the current
head and requires the latest canonical hash to match before it reports
a modeled opportunity. A newer streamed head rejects the quote without
making an additional confirmation request.

Run focused read-only monitoring with a WebSocket that supports both
subscriptions and read RPC methods:

```sh
ARBITRUM_RPC_URL=<read-only-http-rpc> ARBITRUM_WS_URL=<read-only-wss-rpc> \
  ARBITRUM_QUOTE_ON_WS=true node scripts/event-triggered-scan.js --watch 60
```

Without a WebSocket, the runner polls HTTP. The watch records queue
time, contemporaneous heads, per-stage quote and RPC timing, coalesced
events, preparation timing when available, and freshness. Positions are
never signed or submitted. A disconnect switches to HTTP polling.
For deterministic regression output, use an archive RPC and omit
`--watch`. To regenerate the two fork receipts, use
`ARBITRUM_REPLAY_BLOCK=529730891` or `529730892` with
`ARBITRUM_REPLAY_MARKET=USDC npm run simulate:fork`. The isolated
fork installs the fixture with local state overrides.

### Measurements

Six interleaved pinned quote runs per version on the same HTTP path
returned identical profit and error digests on both blocks. Median
focused quote time fell from 2,788 ms to 881 ms. The archival path
required historical-state fallback and has substantial variance.

Short live samples used a Cloud bridge. They are different event
windows and are not controlled A/B samples of execution probability.

| Mode | Completed observations | Median quote | Median observation-to-decision | Median lag at decision |
| --- | ---: | ---: | ---: | ---: |
| Baseline HTTP poll | 8 | 1,039 ms | unavailable | 5.5 blocks from event quote |
| Overlapped HTTP poll | 9 | 652 ms | 989 ms | 4 blocks from refreshed quote |
| Shared PublicNode WebSocket | 11 | 150 ms | 362 ms | 1 block vs streamed head |
| Shared dRPC WebSocket | 8 | 110 ms | 335 ms | 1 block vs streamed head |

A separate PublicNode feed paired with the HTTP quote path yielded
11 behind-endpoint rejections. No observation in the final two
shared-WebSocket samples satisfied the streamed-head freshness guard
or cleared the Aave premium. PublicNode event-block age at observation
was about 1,009 ms median, and dRPC about 614 ms for events whose block
matched the quote block. These include coarse block timestamps and
provider delays. Median PublicNode queue wait was near zero, so the
main late-stage contributors were the two dependent quote waves and
the freshness RPC, rather than JavaScript route selection. The two
quote waves on the earlier PublicNode sample took about 83 and 72 ms
median. The final PublicNode sample still spent about 168 ms checking
the latest head; subsequent early rejection saves that request when a
streamed head has already advanced. Historical calldata/L1 preparation
took 539 ms and 161 ms for the two regression cases.

Both fork regressions reran to the same payouts and estimated net
results ($8.32321 and $0.11737). Both original payloads still failed
the modeled guard at the next block close. An optimistic scenario of
zero signing and submission time still misses whenever the decision is
already one block old. As an illustration only, adding 5 ms signing
and 50 ms submission to the 335 ms dRPC decision median gives 390 ms
after local observation, before inclusion. Those two additions are
assumptions. The inclusion model uses sampled block ends +1 through +8,
not a measured sequencing delay or a guarantee about ordering inside
a block.

A submitted stale attempt would have lost approximately 3 cents in both
calibrated failure cases. Under the tested launch guard, zero trades
would have been submitted and trading return in the sampled live windows
was $0 before any infrastructure overhead. No paid endpoint or real
funds were used. Live success probability and production infrastructure
cost are unmeasured, so no positive net per unit time has been established.

A separate longer-window hypothesis tested the four largest WETH
swaps at the Uniswap V3 100-tier WETH/wstETH pool from the same historical
hour. All 216 resulting candidate quotes completed across the four block
closes. None cleared Aave's premium. Wider route coverage remains unchanged.

Do not enable execution for December 4 on this evidence. The next useful
measurement is a synchronized preconfirmation/sequencer-state feed and
quote endpoint, using the same read-only runner to test whether they can
quote a positive edge while its state is still current. Track time to
quote, stale rejects, and survival at simulated inclusion; extend to
longer-lived spreads if short edges still close before confirmation.

## Affected-pool scanner and exact next-block validation

The monitored WETH/USDC pools now include Uniswap V3 500 and PancakeSwap
V3 100 and 500. The PancakeSwap factory resolved both addresses and both
pools reported the expected tokens and fees. Subscriptions accept both
Swap event formats. A Pancake-only event at the current quote block
selects its fee tier in both directions (six candidates rather than
twelve). A Uni event or a newer quote block scans the full focused market,
because later events can change another pool. The three existing sizes
stay in the search to preserve both validated sizes and the intermediate
size. Only the top pre-gas lead is prepared, with the two swap stages
remaining dependent and a single bounded quote worker. The pending slot
coalesces events and the freshness check rejects stale quotes without
signing anything.

Six additional interleaved comparisons per revision against `2eff33c`
at the two pinned replay blocks produced identical quote digests.
Median focused quote time was 2,532 ms before and 1,322 ms after, a 48%
reduction on that historical endpoint path. This does not estimate the
live round trip through a WebSocket.

### Exact receipt regressions

Both source-block replays again matched the original payouts and
estimated nets: $8.32321 and $0.11737. In addition, the exact original
calldata hashes were reconstructed and checked before executing the
payloads against the following block's historical state on isolated
forks. Both receipts reverted and paid the owner zero.

| Original block | Tested inclusion state | Actual fork result | Estimated failed fee |
| --- | --- | --- | ---: |
| 529730891 | End of 529730892 | Router: Too little received | $0.03130 |
| 529730892 | End of 529730893 | Executor: NOT_PROFITABLE | $0.02869 |

For reproduction, set `ARBITRUM_REPLAY_NEXT_BLOCK=true` and
`ARBITRUM_REPLAY_BLOCK=529730892` or `529730893` with an archive RPC and
run `npm run simulate:fork`. Leave the mainnet executor address unset to
use the same isolated runtime fixture. No deployment transaction is
needed. The standard regression replays use source blocks 529730891 and
529730892 and leave `ARBITRUM_REPLAY_NEXT_BLOCK` unset.

These delayed forks validate one specific inclusion state for each
candidate. They do not establish ordering inside the next block. Signing
and submission were not performed or measured. If nothing is sent,
execution fees are zero. Expected net for actually attempting a trade
would be success probability times successful net, minus failure
probability times failed fees, minus allocated infrastructure costs.
The observed data do not establish a live success probability or a
positive expected return under that formula.

### 305-second read-only observation

The shared PublicNode WebSocket run completed its configured observation
window and emitted its summary. It evaluated 214 quote snapshots containing
2,364 candidates with no per-route quote failures in those snapshots. At
the snapshot level, 336 triggers were rejected because the quote endpoint
trailed the notification and 22 scans had RPC errors. Of the 214 snapshots,
73 passed freshness. There were 63 in-flight supersessions, 18 coalesced
event blocks, and 1,468 duplicate notifications discarded. Thirty-four
snapshots required only six candidate quotes.

| Metric | Median | p95 |
| --- | ---: | ---: |
| Event age at notification, same-block quote subset | 798 ms | 1,218 ms |
| Queue wait | 0.01 ms | 228.19 ms |
| Initial head RPC | 42.22 ms | 69.38 ms |
| Focused quotes | 147.82 ms | 225.21 ms |
| Notification to decision | 254.65 ms | 469.51 ms |
| Decision lag, minimum known blocks | 1 | 1 |

Block timestamps have one-second granularity and only give approximate
event age. The decision-lag calculation is a lower bound from heads
observed by the runner. A later telemetry correction also includes the
latest pool event when reporting that head. The quote/event decision
logic already used it in the observation run.

The best completed quote was −$0.07573 after Aave and before gas.
No live sample warranted calldata preparation or an inclusion attempt.
The run finished with a shutdown error when ethers cancelled an
unsubscribe. The runner now closes the socket directly through its
provider owner after draining the active worker.

A separate 45-second endpoint probe found that a synchronized
numeric-block oracle read worked for 39/40 PublicNode and 37/39 dRPC
notifications, while some `latest` responses disagreed with the streamed
head on both. A single pinned oracle read does not prove the full quote
and preflight path is ready at that head. Testing a synchronized
preconfirmation-state endpoint is higher value than adding quote volume.

## Rebuild from `134045c`

The rebuild lives on `codex-arbitrage-rebuild`. The catalog still covers
five venue implementations and seven WETH markets, with 92 directed routes.
The default three loan sizes and $0.02 net floor are retained.

### Decision latency

Six interleaved comparisons per revision on blocks 529730891–529730893
used the same archive RPC path. Every quote, fee tier and post-premium
surplus matched. These measurements exclude transaction preparation.
Latency and RPC behavior vary by endpoint.

| Scope | Baseline median | Rebuild median | Quotes per pinned scan |
| --- | ---: | ---: | ---: |
| Full catalog, sequential vs two concurrent batches | 9,930 ms | 4,886 ms | 438 attempted, 414 completed |
| WETH/USDC focused routes, overlapping price and header reads | 800 ms | 669 ms | 12 completed |

The full-catalog runs used 21 `eth_call` requests per scan in both modes.
Parallelism reduced the time those requests spent waiting on the preceding
batch. The runtime also verifies the expected network at startup and avoids
repeated chain-ID lookups on the same HTTP endpoint.

In a paired 305-second PublicNode WebSocket run, beginning quotes at the
announced head removed a serial `latest` RPC. Each decision still required
the quoted hash and block number to match the endpoint's latest canonical
header and the freshest observed feed head. Both modes recorded a median
head lag of one block. The improvement was in zero-lag decisions.

| Watch revision | Completed frames | Fresh frames | Completed quotes | Decision median / p95 | RPC errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| `134045c` | 114 | 13 | 1,248 | 260 / 503 ms | 57 |
| Announced-head quotes | 128 | 47 | 1,380 | 230 / 445 ms | 55 |

The prior gate dropped four triggers with an endpoint head behind the
notification. In a separate 305-second run, the new between-leg guard
skipped 28 return-quote batches after a newer streamed head superseded
their first-leg quote. That run produced 51 fresh frames from 124 completed
frames.

The optional V3 single-call mode supplies read-only quoter bytecode through
an `eth_call` state override. It deduplicates the initial swaps and uses
each exact first-leg output as the second-leg input. Six pinned archive
comparisons on the regression blocks preserved every result and reduced
focused end-to-end quote time from 2,406 ms to 1,858 ms median. RPC support
and state availability vary. Keep the standard mode available for endpoints
that reject overrides.

A second paired 305-second PublicNode observation compared both quote paths
on the rebuilt watcher. The single-call path shifted median head lag from
one block to zero. Neither path produced a positive after-premium frame.

| Rebuild quote path | Completed frames | Fresh frames | Completed quotes | Decision median / p95 | RPC errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two dependent calls | 97 | 37 | 1,014 | 235 / 402 ms | 29 |
| Single read-only call | 116 | 67 | 1,236 | 193 / 364 ms | 28 |

The optional V3 spot screen applies a conservative bound only to the
verified WETH/USDC Uniswap 500 and PancakeSwap 100 and 500 pool combinations.
On 21 matched recent Arbitrum blocks it skipped 252 losing quotes and cut
the median single-call quote from 107 ms to 47 ms. Five other blocks
preserved all 11 positive pre-funding spreads and the retained quote
outputs. At blocks 529730891 and 529730892 it reproduced the same
Aave-adjusted quotes, modeled net, and guarded calldata as the unscreened
watcher. Two archive blocks required a retry after the endpoint returned
no quote.

In a 90-second paired read-only watch, 22 observations matched by event,
quote block, and pool scope. The screened mode cut their median decision
time from 148 ms to 114 ms and increased fresh decisions from 17 to 19.
Across the entire screened watch, 300 sizes were skipped and six were
quoted exactly. Neither mode produced a positive post-premium candidate
in this window.

The batched input mode combines the same pinned swaps with the Aave
premium, Chainlink ETH/USD price, and sequencer status. The final head
read remains separate. A paired WebSocket benchmark used the same 12
route and size combinations at each of 24 pinned blocks. The RPC
reported errors for the same five blocks in all three modes.

| Quote path | RPC calls per frame | Quote plus head read median / p95 | Screened sizes |
| --- | ---: | ---: | ---: |
| Exact single-call quotes | 7 | 164 / 259 ms | 0 |
| Spot screen with separate inputs | 7 | 91 / 113 ms | 228 |
| Spot screen with batched inputs | 3 | 90 / 107 ms | 228 |

There were no positive margins in the 19 completed recent blocks. At the
$0.01 net floor, the paired historical fork scans found the same nine
and three qualifying variants on blocks 529730891 and 529730892,
respectively. The best candidate on each block produced identical
guarded calldata, WETH balance changes, and fees in both modes. The
receipt-based net estimates were approximately $8.32322 and $0.11739.
These are source-state fork results.

### Execution economics

All mainnet candidates require a positive verified posting component before
gas qualification. Gas-inclusive profit guards are repriced on the exact
final calldata. A read-only exact simulation requires a compatible
Arbitrum One executor. The watcher identifies estimates that use the
historically calibrated L2 execution model and models failed-execution
cost separately.

The same-block fork receipts below matched the owner balance delta and
`ArbitrageExecuted` payout. DEX fees and price impact are reflected in the
quoted swaps, the payout is after Aave's 5 bps premium, and estimated fees
combine measured local EVM gas at the historical L2 base fee with an
independently verified L1 data posting estimate. Each row's next-block
receipt used the same calldata hash as its source-block run.

| Source block | Size WETH | Measured payout WETH | Estimated source fees | Estimated source net | Next-block close |
| --- | ---: | ---: | ---: | ---: | --- |
| 529730891 | 1 | 0.005526834784916589 | $0.03009 | $8.32321 | Router revert, $0.03130 estimated loss |
| 529730891 | 1.25 | 0.005803122835672267 | $0.03219 | $8.73870 | Router revert, $0.03395 estimated loss |
| 529730892 | 0.05 | 0.000096795545827717 | $0.02893 | $0.11737 | Profit-guard revert, $0.02869 estimated loss |
| 529730892 | 0.1 | 0.000111547469354142 | $0.02933 | $0.13927 | Profit-guard revert, $0.03164 estimated loss |

These are four sizes across two historical states. The exact delayed
replays cover the following block close. Transaction ordering within that
block, signing, and live inclusion remain unmeasured.

Twelve recent, approximately five-minute-spaced full-catalog blocks
529822870–529835839 produced 4,968 completed quotes and 288 quote failures.
Zero completed quotes were positive after Aave's premium. The best was
about -$0.04885 before L1/L2 gas. The 20 largest distinct selected
Uniswap WETH/USDC 500-tier swap blocks from a separate three-hour historical
log window produced 240 completed quotes and zero positive after-premium
round trips. The best of those was about -$0.00023 before gas. Block-close
screens leave intra-block opportunities unresolved.

Smaller sizes on three of those near-miss blocks produced 12 positive
post-premium quotes. The best was $0.01464 at a 0.025 WETH loan, and
its modeled net after L1/L2 fees was -$0.01022. All 12 modeled nets were
negative. Wider research probes also recorded intermittent archive RPC
failures, so the evidence covers completed quotes.

The current evidence favors measuring positive margin and exact next-state
survival before expanding routes or paying for faster infrastructure.
Additional loan sizes raised the two fork profits and failed the same
next-block survival test. Keep the size grid until new evidence changes
that conclusion.
