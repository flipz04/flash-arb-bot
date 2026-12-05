const { performance } = require("node:perf_hooks");
const { setTimeout: sleep } = require("node:timers/promises");
const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI } = require("../bot/abis");
const { buildMainnetRoutes, UNISWAP_V3 } = require("../bot/mainnet-routes");
const { buildParams } = require("../bot/executor");
const {
  scanPairs, scanTradeSize, getEthUsdPrice, checkMainnetExecutor, MAINNET_MIN_PROFIT_USD, minimumWethNetWei,
} = require("../bot/scanner");
const { priceGas, MAX_GAS_GUARD_ESTIMATES } = require("../bot/arbitrum-gas");
const { matchesHead, recentMainnetHeader, SupersededQuote } = require("../bot/freshness");
const { createRoundTripQuotes } = require("./round-trip-quotes");

const POOL = "0xC6962004f452bE9203591991D15f6b388e09E8D0";
const SWAP = ethers.id("Swap(address,address,int256,int256,uint160,uint128,int24)");
const PANCAKE_SWAP = ethers.id("Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)");
const PANCAKE_POOLS = new Map([
  ["0x7fcdc35463e3770c2fb992716cd070b63540b947", 100],
  ["0xd9e2a1a61b6e61b275cec326465d417e52c1b95c", 500],
]);
const WATCH_POOLS = [POOL, ...PANCAKE_POOLS.keys()];
const NODE = "0x00000000000000000000000000000000000000C8";
const FIXTURE = "0x000000000000000000000000000000000000a4b1";
const SENDER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const executorAbi = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);
const nodeAbi = ["function gasEstimateL1Component(address,bool,bytes) view returns (uint64 gasEstimateForL1,uint256 baseFee,uint256 l1BaseFeeEstimate)"];
const CONFIG = { chainId: 42161n, slippageBps: 50n, minProfitBufferBps: 0n, minProfitUsd: MAINNET_MIN_PROFIT_USD };
const CASES = [
  { block: 529730891, buy: "PancakeSwap V3", fee: 500, size: "1", payout: 5526834784916589n,
    executionGas: 623111n, failedFee: 20337403380000n },
  { block: 529730892, buy: "Uniswap V3", fee: 100, size: "0.05", payout: 96795545827717n,
    executionGas: 584512n, failedFee: 19822975868000n },
];
const MODELED_FAILED_L2_GAS = 642511n;

function focusedRoutes(uniV3FlashSwap = false) {
  return buildMainnetRoutes()
    .filter(({ intermediateToken, legOut, legBack }) =>
      intermediateToken.symbol === "USDC" &&
      (!uniV3FlashSwap || legOut.router === UNISWAP_V3.router) &&
      [legOut.name, legBack.name].includes("PancakeSwap V3") &&
      [legOut.name, legBack.name].includes("Uniswap V3"))
    .map(({ legOut, legBack, ...pair }) => ({
      ...pair,
      legOut: legOut.name === "Uniswap V3" ? { ...legOut, v3FeeTiers: [500] } : legOut,
      legBack: legBack.name === "Uniswap V3" ? { ...legBack, v3FeeTiers: [500] } : legBack,
    }));
}

function affectedRoutes(pairs, addresses) {
  const pools = new Set(addresses.map((address) => address.toLowerCase()));
  if (pools.has(POOL.toLowerCase())) return pairs;
  const fees = new Set([...pools].map((address) => PANCAKE_POOLS.get(address)).filter(Boolean));
  if (!fees.size) return [];
  const affectedLeg = (leg) => leg.name === "PancakeSwap V3"
    ? { ...leg, v3FeeTiers: leg.v3FeeTiers.filter((fee) => fees.has(fee)) }
    : leg;
  return pairs.map((pair) => ({
    ...pair, legOut: affectedLeg(pair.legOut), legBack: affectedLeg(pair.legBack),
  })).filter((pair) => pair.legOut.v3FeeTiers.length && pair.legBack.v3FeeTiers.length);
}

function evaluateDelay(candidate, params, feeWei, failedFeeWei, price) {
  if (!candidate || candidate.error) return { status: "unavailable", netUsd: null };
  const passes = candidate.intermediateOut >= params.leg1.minAmountOut &&
    candidate.finalOut >= params.leg2.minAmountOut && candidate.grossProfit >= params.minProfit;
  const netWei = passes ? candidate.grossProfit - feeWei : -failedFeeWei;
  const netUsd = Number(ethers.formatEther(netWei)) * price;
  return { status: passes ? "passes-guards" : "estimated-revert", netUsd, qualifies: passes && netWei > 0n };
}

function key(candidate) {
  return [candidate.pair.label, candidate.tradeSizeHuman, candidate.legOutFee, candidate.legBackFee].join("/");
}

async function quoteBlock(provider, number, pairs, {
  isQuoteCurrent, quoteRoundTrips, batchInputs = false, uniV3FlashSwap = false,
} = {}) {
  const start = performance.now();
  const timings = {};
  const headerPromise = provider.getBlock(number).then((header) => {
    timings.headerMs = performance.now() - start;
    if (!header) throw new Error(`Block ${number} unavailable.`);
    return header;
  });
  const timestamp = headerPromise.then((header) => header.timestamp);
  const pricePromise = !batchInputs && getEthUsdPrice(provider, 42161n, number, timestamp).then((price) => {
    timings.priceMs = performance.now() - start;
    return price;
  });
  const [header, separatePrice, rows] = await Promise.all([
    headerPromise, pricePromise,
    scanPairs({ provider, pairs, config: { ...CONFIG, uniV3FlashSwap }, ethUsdPrice: pricePromise || undefined,
      quoteBlockNumber: number, quoteBlockTimestamp: timestamp, timings,
      isQuoteCurrent, quoteRoundTrips, batchQuoteInputs: batchInputs }),
  ]);
  const price = batchInputs ? rows[0]?.ethUsdPrice : separatePrice;
  return { header, price, rows, timings, quoteMs: performance.now() - start };
}

async function prepare(provider, candidate, header, executionGas, price) {
  const start = performance.now();
  const minimumNet = minimumWethNetWei(price);
  let params = buildParams(candidate, { ...CONFIG, transactionDeadline: header.timestamp + 300 });
  const node = new ethers.Contract(NODE, nodeAbi, provider);
  for (let attempt = 0; attempt < MAX_GAS_GUARD_ESTIMATES; attempt++) {
    const data = executorAbi.encodeFunctionData("startArbitrage", [
      candidate.pair.borrowedToken.address, candidate.amountIn, params,
    ]);
    const fee = await node.gasEstimateL1Component(FIXTURE, false, data, {
      from: SENDER, blockTag: header.number,
    });
    if (fee.gasEstimateForL1 <= 0n || fee.l1BaseFeeEstimate <= 0n) {
      throw new Error("Pinned Arbitrum One posting estimate unavailable.");
    }
    const costs = priceGas({
      l2GasUnits: executionGas, l1GasUnits: fee.gasEstimateForL1, baseFee: fee.baseFee, bufferBps: 10000n,
    });
    const required = costs.gasCostWei + minimumNet;
    const netWei = candidate.grossProfit - costs.gasCostWei;
    if (params.minProfit >= required || netWei < minimumNet) {
      const failedFeeWei = priceGas({
        l2GasUnits: MODELED_FAILED_L2_GAS, l1GasUnits: fee.gasEstimateForL1, baseFee: fee.baseFee, bufferBps: 10000n,
      }).gasCostWei;
      return {
        params, costs, feeWei: costs.gasCostWei, netWei, failedFeeWei,
        qualifies: netWei >= minimumNet && candidate.grossProfit >= params.minProfit,
        forkPayload: { to: FIXTURE, from: SENDER, data },
        prepMs: performance.now() - start,
      };
    }
    params = { ...params, minProfit: required };
  }
  throw new Error("Gas-inclusive floor did not converge.");
}

async function prepareExact(provider, candidate, header, price, contractAddress) {
  const uniV3FlashSwap = candidate.entryPoint === "startUniV3FlashSwap";
  const row = await scanTradeSize({
    provider, pair: candidate.pair, tradeSizeHuman: candidate.tradeSizeHuman, amountIn: candidate.amountIn,
    config: { ...CONFIG, contractAddress, uniV3FlashSwap, transactionDeadline: header.timestamp + 300 },
    ethUsdPrice: price, flashLoanPremiumBps: candidate.flashLoanPremiumBps, quoteBlockNumber: header.number,
    quote: (leg) => leg === candidate.pair.legOut ? candidate.intermediateOut : candidate.finalOut,
  });
  if (row.error || !row.gasCosts) throw new Error(row.error ?? "Exact execution fees are unavailable.");
  return {
    params: row.params, costs: row.gasCosts, transaction: row.transaction, qualifies: row.isOpportunity,
    netWei: row.netProfitWei,
    failedFeeWei: uniV3FlashSwap ? null : priceGas({
      l2GasUnits: MODELED_FAILED_L2_GAS, l1GasUnits: row.gasCosts.l1GasUnits,
      baseFee: row.gasCosts.baseFee, bufferBps: 10000n,
    }).gasCostWei,
  };
}

async function rankCandidatesByNet(rows, priceCandidate, isCurrent, minimumNet = 0n) {
  const contenders = rows.filter((row) => !row.error && row.grossProfit > minimumNet)
    .sort((a, b) => a.grossProfit > b.grossProfit ? -1 : a.grossProfit < b.grossProfit ? 1 : 0);
  let best = null;
  let attempted = 0;
  const errors = [];
  // This focused watcher borrows WETH for every route. After-premium
  // surplus is an exact upper bound on that route's net WETH.
  for (const candidate of contenders) {
    if (!isCurrent() || (best?.prepared.qualifies && candidate.grossProfit <= best.prepared.netWei)) break;
    attempted++;
    try {
      const prepared = await priceCandidate(candidate);
      if (!best || (prepared.qualifies && !best.prepared.qualifies) ||
        (prepared.qualifies === best.prepared.qualifies && prepared.netWei > best.prepared.netWei)) {
        best = { candidate, prepared };
      }
    } catch (error) {
      errors.push(error.shortMessage ?? error.message);
    }
  }
  return { best, attempted, contenders: contenders.length, errors };
}

function emit(type, payload) {
  console.log(JSON.stringify({ type, ...payload }, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

function eventFilter(fromBlock, toBlock) {
  return { address: POOL, topics: [SWAP], fromBlock, toBlock };
}

async function historical(provider, pairs) {
  for (const sample of CASES) {
    const eventStart = performance.now();
    const logs = await provider.getLogs(eventFilter(sample.block, sample.block));
    const eventMs = performance.now() - eventStart;
    if (!logs.length) throw new Error(`Historical swap trigger missing at ${sample.block}.`);
    const initial = await quoteBlock(provider, sample.block, pairs);
    const fullMarket = await quoteBlock(provider, sample.block, buildMainnetRoutes()
      .filter(({ intermediateToken }) => intermediateToken.symbol === "USDC"));
    const candidate = initial.rows.find((row) => !row.error && row.pair.legOut.name === sample.buy &&
      row.tradeSizeHuman === sample.size && (sample.buy === "PancakeSwap V3" ? row.legOutFee : row.legBackFee) === sample.fee);
    if (!candidate || candidate.grossProfit !== sample.payout) {
      throw new Error(`Historical replay payout regression at ${sample.block}.`);
    }
    const prepared = await prepare(provider, candidate, initial.header, sample.executionGas, initial.price);
    const delay = [];
    for (let offset = 0; offset <= 8; offset++) {
      const frame = offset === 0 ? initial : await quoteBlock(provider, sample.block + offset, pairs);
      delay.push({
        offset, timestampDeltaSeconds: frame.header.timestamp - initial.header.timestamp,
        ...evaluateDelay(frame.rows.find((row) => key(row) === key(candidate)),
          prepared.params, prepared.feeWei, sample.failedFee, initial.price),
      });
    }
    emit("historical", {
      block: sample.block, swapLogs: logs.length, eventMs, focusedQuotes: initial.rows.length,
      focusedQuoteMs: initial.quoteMs, fullQuotes: fullMarket.rows.length, fullQuoteMs: fullMarket.quoteMs,
      preparationMs: prepared.prepMs, bufferedFeesWei: prepared.feeWei,
      failedFeeWei: sample.failedFee, ethUsdPrice: initial.price, delay,
    });
  }
}

async function watch(provider, pairs, seconds, feed, {
  quoteOnFeed, useLatestGate, contractAddress, roundTripArtifact, spotScreen, batchInputs, uniV3FlashSwap, signer,
}) {
  const stop = performance.now() + seconds * 1000;
  let cursor = await provider.getBlockNumber();
  let newestEvent = cursor;
  let newestPools = new Set();
  let newestEventHash;
  let feedHead = 0;
  let pending;
  let worker;
  let coalesced = 0;
  let duplicates = 0;
  let supersededInFlight = 0;
  let skippedReturnQuotes = 0;
  const quoteOptions = { spotScreen, batchInputs, uniV3FlashSwap };
  const roundTripQuotes = roundTripArtifact && createRoundTripQuotes(provider, roundTripArtifact, quoteOptions);
  const feedRoundTripQuotes = roundTripArtifact && feed && quoteOnFeed &&
    createRoundTripQuotes(feed, roundTripArtifact, quoteOptions);

  let submissionAttempted = false;

  async function decide(event) {
    const decisionStart = performance.now();
    // The event selects the market. Quote the current head, not the older
    // event block, and fail closed when the head changes during preparation.
    const quoteProvider = quoteOnFeed && event.feed === "websocket" ? feed : provider;
    let number = Math.max(event.block, feedHead);
    let headRpcMs = null;
    if (useLatestGate) {
      const headStart = performance.now();
      const head = await quoteProvider.getBlock("latest");
      headRpcMs = performance.now() - headStart;
      if (!head || head.number < event.block) {
        emit("endpoint-behind", { block: event.block, quoteHead: head?.number ?? null, headRpcMs });
        return;
      }
      number = head.number;
    }
    const selected = number === event.block ? affectedRoutes(pairs, event.addresses) : pairs;
    const isCurrent = () => number >= Math.max(feedHead, newestEvent);
    let result;
    try {
      result = await quoteBlock(quoteProvider, number, selected, {
        isQuoteCurrent: useLatestGate ? undefined : isCurrent,
        quoteRoundTrips: quoteProvider === feed ? feedRoundTripQuotes : roundTripQuotes,
        batchInputs, uniV3FlashSwap,
      });
    } catch (error) {
      if (!(error instanceof SupersededQuote)) throw error;
      skippedReturnQuotes++;
      emit("stale-work-dropped", {
        block: event.block, quoteBlock: number, decisionHead: Math.max(feedHead, newestEvent),
        decisionMs: performance.now() - event.observed,
      });
      return;
    }
    const bestPreGasUsd = result.rows[0]?.grossProfitUsd ?? null;
    const eventMatches = number !== event.block || !event.hash || event.hash === result.header.hash;
    const freshnessStart = performance.now();
    const superseded = !isCurrent();
    if (superseded) supersededInFlight++;
    const preflightHead = superseded || !eventMatches ? null : await quoteProvider.getBlock("latest");
    let freshnessRpcMs = preflightHead ? performance.now() - freshnessStart : 0;
    const preparationStart = performance.now();
    const minimumNet = minimumWethNetWei(result.price);
    // A direct quote needs a deployed compatible target for an all-in Nitro estimate.
    const selection = (!uniV3FlashSwap || contractAddress) &&
      recentMainnetHeader(result.header) && result.rows.some((row) => row.grossProfit > minimumNet) &&
      matchesHead(result.header, preflightHead, Math.max(feedHead, newestEvent))
      ? await rankCandidatesByNet(result.rows, (candidate) =>
        contractAddress
          ? prepareExact(quoteProvider, candidate, result.header, result.price, contractAddress)
          : prepare(quoteProvider, candidate, result.header, 623111n, result.price), isCurrent, minimumNet)
      : null;
    const { candidate, prepared } = selection?.best ?? {};
    const preparationMs = selection ? performance.now() - preparationStart : null;
    const recheckStart = performance.now();
    let finalHead = selection ? await quoteProvider.getBlock("latest") : preflightHead;
    if (selection) freshnessRpcMs += performance.now() - recheckStart;
    let executorSimulation = null;
    if (prepared?.transaction && prepared.qualifies &&
      matchesHead(result.header, finalHead, Math.max(feedHead, newestEvent))) {
      const simulationStart = performance.now();
      try {
        await quoteProvider.call({ ...prepared.transaction, blockTag: result.header.number });
        executorSimulation = { passed: true, ms: performance.now() - simulationStart };
      } catch (error) {
        executorSimulation = { passed: false, ms: performance.now() - simulationStart,
          error: error.shortMessage ?? error.message };
      }
      const finalCheckStart = performance.now();
      finalHead = await quoteProvider.getBlock("latest");
      freshnessRpcMs += performance.now() - finalCheckStart;
    }
    const fresh = matchesHead(result.header, finalHead, Math.max(feedHead, newestEvent)) &&
      recentMainnetHeader(result.header);
    if (signer && fresh && executorSimulation?.passed && !submissionAttempted) {
      const { transaction, costs, params } = prepared;
      const maximumFee = costs.gasEstimate * costs.baseFee;
      if (transaction.from !== signer.address ||
          prepared.netWei < minimumNet || params.minProfit < maximumFee + minimumNet) {
        throw new Error("Signer or bounded profit guard check failed.");
      }
      const [nonce, confirmedNonce, head] = await Promise.all([
        provider.getTransactionCount(signer.address, "pending"),
        provider.getTransactionCount(signer.address, "latest"), provider.getBlock("latest"),
      ]);
      if (nonce === confirmedNonce && matchesHead(result.header, head, Math.max(feedHead, newestEvent)) &&
          recentMainnetHeader(result.header)) {
        // A fee rise may delay inclusion. Use no tip and cap the entire
        // transaction fee at the amount already protected by minProfit.
        const raw = await signer.signTransaction({
          ...transaction, chainId: 42161n, type: 2, nonce, value: 0n,
          gasLimit: costs.gasEstimate, maxFeePerGas: costs.baseFee, maxPriorityFeePerGas: 0n,
        });
        const sendHead = await provider.getBlock("latest");
        if (matchesHead(result.header, sendHead, Math.max(feedHead, newestEvent)) &&
            recentMainnetHeader(result.header)) {
          // Stop after the first attempt, including an ambiguous RPC response.
          submissionAttempted = true;
          const hash = ethers.keccak256(raw);
          emit("submission-attempt", { hash, block: result.header.number, maximumFee });
          try {
            await provider.broadcastTransaction(raw);
          } catch {
            emit("submission-unconfirmed", { hash });
          }
        }
      }
    }
    const spotPruned = result.rows.filter((row) => row.spotPruned).length;
    const positiveAfterFunding = result.rows.filter((row) => row.grossProfit > 0n).length;
    emit("live-observation", {
      funding: uniV3FlashSwap ? "uniswap-v3-callback" : "aave",
      quoteOnly: uniV3FlashSwap && !contractAddress,
      block: event.block, quoteBlock: result.header.number,
      decisionHead: Math.max(finalHead?.number ?? 0, feedHead, newestEvent) || null,
      rpcDecisionHead: finalHead?.number ?? null,
      observedFeedHead: feedHead || null,
      eventBlocksSkipped: event.skipped, feed: event.feed, pollAndLogsMs: event.pollAndLogsMs,
      eventTimestampAgeMs: event.block === result.header.number ? event.wallMs - result.header.timestamp * 1000 : null,
      quoteTimestampAgeAtDecisionMs: Date.now() - result.header.timestamp * 1000,
      queueMs: decisionStart - event.observed,
      headRpcMs, quoteMs: result.quoteMs, quoteStagesMs: result.timings, eventMatches,
      preparationMs, freshnessRpcMs,
      decisionMs: performance.now() - event.observed,
      fresh, superseded, quoteCount: result.rows.length - spotPruned, spotPruned, affectedPools: event.addresses,
      signingMs: null, submissionMs: null, inclusionMs: null,
      quoteFailures: result.rows.filter((row) => row.error).length,
      positiveAfterFunding,
      positiveAfterAave: uniV3FlashSwap ? undefined : positiveAfterFunding,
      bestPreGasUsd,
      feeCandidatesAttempted: selection?.attempted ?? 0,
      feeCandidatesEligible: selection?.contenders ?? 0,
      feeErrors: selection?.errors ?? [],
      executorSimulation,
      executionReady: fresh && executorSimulation?.passed === true,
      economics: fresh && prepared
        ? {
          feeSource: contractAddress ? "node-interface" : "l1-node-interface+l2-model",
          route: key(candidate), slippageBps: CONFIG.slippageBps, premium: candidate.premium,
          afterSwaps: candidate.finalOut, afterFunding: candidate.grossProfit,
          afterAave: uniV3FlashSwap ? undefined : candidate.grossProfit, netWei: prepared.netWei,
          ethUsdPrice: result.price, l1CostWei: prepared.costs.l1DataCostWei, l2CostWei: prepared.costs.l2ExecutionCostWei,
          netPnlUsd: ethers.formatUnits(prepared.netWei * ethers.parseUnits(result.price.toFixed(12), 12), 30),
          inclusionPaymentWei: 0n,
          profitable: Boolean(prepared.qualifies && executorSimulation?.passed),
          modeledLead: Boolean(prepared.qualifies && prepared.forkPayload),
          quoteHash: result.header.hash,
          transaction: prepared.qualifies ? prepared.transaction : undefined,
          forkPayload: prepared.qualifies ? prepared.forkPayload : undefined,
          premiumBps: candidate.flashLoanPremiumBps,
          modeledFailedFeeWei: prepared.failedFeeWei,
          breakEvenSuccessProbability: prepared.qualifies && prepared.failedFeeWei !== null
            ? Number(prepared.failedFeeWei) / Number(prepared.failedFeeWei + prepared.netWei)
            : null,
        }
        : null,
    });
  }

  function work() {
    if (worker || !pending || performance.now() >= stop) return;
    const event = pending;
    pending = null;
    worker = decide(event).catch((error) => {
      emit("live-error", { block: event.block, error: signer ? "Live decision failed." : error.shortMessage ?? error.message });
    }).finally(() => {
      worker = null;
      work();
    });
  }

  function enqueue(logs, type, pollAndLogsMs = null) {
    if (performance.now() >= stop) return;
    const relevant = logs.filter((log) => !log.removed && log.blockNumber >= newestEvent &&
      WATCH_POOLS.some((pool) => pool.toLowerCase() === log.address.toLowerCase()));
    if (!relevant.length) return;
    const block = Math.max(...relevant.map((log) => log.blockNumber));
    const addresses = relevant.filter((log) => log.blockNumber === block).map((log) => log.address.toLowerCase());
    const hash = relevant.find((log) => log.blockNumber === block)?.blockHash;
    if (block > newestEvent || hash !== newestEventHash) newestPools = new Set();
    if (addresses.every((address) => newestPools.has(address))) {
      duplicates++;
      return;
    }
    addresses.forEach((address) => newestPools.add(address));
    newestEvent = block;
    newestEventHash = hash;
    const older = new Set(relevant.filter((log) => log.blockNumber < block).map((log) => log.blockNumber)).size;
    const replaced = pending && pending.block < block ? 1 : 0;
    const skipped = older + replaced + (pending?.skipped ?? 0);
    coalesced += older + replaced;
    pending = { block, hash, addresses: [...newestPools], skipped, feed: type, pollAndLogsMs,
      observed: performance.now(), wallMs: Date.now() };
    work();
  }

  const filter = { address: WATCH_POOLS, topics: [[SWAP, PANCAKE_SWAP]] };
  const onSwap = (log) => enqueue([log], "websocket");
  const onHead = (number) => { feedHead = Math.max(feedHead, number); };
  let usingFeed = Boolean(feed);
  if (usingFeed) await Promise.all([feed.on(filter, onSwap), feed.on("block", onHead)]);
  try {
    while (performance.now() < stop) {
      await sleep(350);
      if (usingFeed && feed.websocket.readyState === 1) continue;
      if (usingFeed) {
        emit("feed-fallback", { from: "websocket", to: "poll" });
        usingFeed = false;
        cursor = newestEvent;
      }
      const start = performance.now();
      try {
        const head = await provider.getBlockNumber();
        if (head <= cursor) continue;
        const high = Math.min(head, cursor + 32);
        const logs = await provider.getLogs({ ...filter, fromBlock: cursor + 1, toBlock: high });
        cursor = high;
        enqueue(logs, "poll", performance.now() - start);
      } catch (error) {
        emit("live-error", { error: error.shortMessage ?? error.message });
      }
    }
  } finally {
    // main owns the socket. Closing it releases the subscriptions together,
    // without racing ethers' fire-and-forget unsubscribe requests.
    await worker;
    emit("watch-summary", {
      coalesced, duplicates, supersededInFlight, skippedReturnQuotes,
      pendingDiscarded: Boolean(pending), useLatestGate, minNetProfitUsd: MAINNET_MIN_PROFIT_USD,
      submissionAttempted, realizedPnlUsd: signer ? null : "0", realizedFailedFeesUsd: signer ? null : "0", singleCallQuotes: Boolean(roundTripArtifact), spotScreen, batchInputs,
      funding: uniV3FlashSwap ? "uniswap-v3-callback" : "aave", quoteOnly: uniV3FlashSwap && !contractAddress,
    });
  }
}

async function main() {
  if (!process.env.ARBITRUM_RPC_URL) throw new Error("ARBITRUM_RPC_URL is required.");
  const request = new ethers.FetchRequest(process.env.ARBITRUM_RPC_URL);
  request.timeout = 8000;
  const provider = new ethers.JsonRpcProvider(request, undefined, { cacheTimeout: -1, staticNetwork: true });
  let feed;
  try {
    if ((await provider.getNetwork()).chainId !== 42161n) throw new Error("Expected Arbitrum One.");
    if (process.argv[2] === "--watch") {
      const seconds = Number(process.argv[3] ?? 30);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error("Watch duration must be 1–3600 seconds.");
      if (process.env.ARBITRUM_WS_URL) {
        feed = new ethers.WebSocketProvider(process.env.ARBITRUM_WS_URL, undefined, { cacheTimeout: -1 });
        let timer;
        try {
          const network = await Promise.race([
            feed.getNetwork(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("WebSocket startup timed out.")), 4000);
            }),
          ]);
          if (network.chainId !== 42161n) throw new Error("WebSocket endpoint is not Arbitrum One.");
        } catch (error) {
          emit("feed-fallback", { from: "websocket", to: "poll", error: error.message });
          await feed.destroy();
          feed = null;
        } finally {
          clearTimeout(timer);
        }
      }
      const uniV3FlashSwap = process.env.ARBITRUM_UNI_V3_FLASH_SWAP === "true";
      const live = process.env.ARBITRUM_LIVE_SUBMISSION === "true";
      const contractAddress = process.env.MAINNET_CONTRACT_ADDRESS;
      if (contractAddress) await checkMainnetExecutor(provider, contractAddress, { uniV3FlashSwap });
      let signer;
      if (live) {
        if (!uniV3FlashSwap || !contractAddress || !process.env.PRIVATE_KEY) {
          throw new Error("Live submission requires direct funding, a verified executor and PRIVATE_KEY.");
        }
        signer = new ethers.Wallet(process.env.PRIVATE_KEY);
        const executor = new ethers.Contract(contractAddress, ["function owner() view returns (address)"], provider);
        if (await executor.owner() !== signer.address) throw new Error("Signer is not the executor owner.");
      }
      const spotScreen = uniV3FlashSwap || process.env.ARBITRUM_V3_SPOT_SCREEN === "true";
      const batchInputs = uniV3FlashSwap || process.env.ARBITRUM_BATCH_QUOTE_INPUTS === "true";
      const roundTripArtifact = spotScreen || batchInputs || process.env.ARBITRUM_SINGLE_CALL_QUOTES === "true"
        ? require("../artifacts/contracts/research/RoundTripQuoter.sol/RoundTripQuoter.json")
        : null;
      await watch(provider, focusedRoutes(uniV3FlashSwap), seconds, feed, {
        quoteOnFeed: process.env.ARBITRUM_QUOTE_ON_WS === "true",
        useLatestGate: process.env.ARBITRUM_USE_LATEST_GATE === "true",
        contractAddress, roundTripArtifact, spotScreen, batchInputs, uniV3FlashSwap, signer,
      });
    } else {
      await historical(provider, focusedRoutes());
    }
  } finally {
    if (feed) await feed.destroy();
    provider.destroy();
  }
}

module.exports = { evaluateDelay, focusedRoutes, affectedRoutes, matchesHead, quoteBlock, rankCandidatesByNet, prepare, prepareExact };
if (require.main === module) main().catch((error) => {
  console.error(process.env.ARBITRUM_LIVE_SUBMISSION === "true" ? "Live watcher startup or shutdown failed." : error.shortMessage ?? error.message);
  process.exitCode = 1;
});
