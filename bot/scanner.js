
const { ethers } = require("ethers");
const { quoteLeg, quoteMany, mapWithLimit } = require("./prices");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");
const { buildParams } = require("./executor");
const { divRoundUp, priceGas, MAX_GAS_GUARD_ESTIMATES } = require("./arbitrum-gas");
const { SupersededQuote } = require("./freshness");
const { UNISWAP_V3 } = require("./mainnet-routes");

const BPS_DENOMINATOR = 10000n;
const HALF_BPS_DENOMINATOR = 5000n;
const USD_DECIMALS = 12;
const USD_SCALE = 10n ** BigInt(USD_DECIMALS);
const WEI_PER_ETH = 10n ** 18n;
const MAINNET_QUOTE_BATCH_SIZE = 32;
const MAINNET_MIN_PROFIT_USD = 0.01;
const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000];

// Verified Aave V3 Pool on Arbitrum Sepolia.
const AAVE_POOL_ADDRESS =
  "0xBfC91D59fdAA134A4ED45f7B584cAf96D7792Eff";

const AAVE_POOL_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

// Chainlink ETH/USD on Arbitrum Sepolia.
const ETH_USD_FEED = "0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165";

const NODE_INTERFACE_ADDRESS =
  "0x00000000000000000000000000000000000000C8";

const NODE_INTERFACE_ABI = [
  "function gasEstimateComponents(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimate, uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)"
];

const CHAINLINK_ABI = [
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"
];

const EXECUTOR_READ_ABI = [
  "function owner() view returns (address)",
  "function POOL() view returns (address)",
  "function UNI_V3_FACTORY() view returns (address)",
];

const executorInterface = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

const MAINNET_POOL_ADDRESS = "0x794a61358d6845594f94dc1db02a252b5b4814ad";
const MAINNET_ETH_USD_FEED = "0x639fe6ab55c921f74e7fac1ee960c0b6293ba612";
const MAINNET_SEQUENCER_FEED = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";
const quoteInputReads = [
  [MAINNET_POOL_ADDRESS, new ethers.Interface(AAVE_POOL_ABI), "FLASHLOAN_PREMIUM_TOTAL"],
  [MAINNET_ETH_USD_FEED, new ethers.Interface(CHAINLINK_ABI), "latestRoundData"],
  [MAINNET_ETH_USD_FEED, new ethers.Interface(CHAINLINK_ABI), "decimals"],
  [MAINNET_SEQUENCER_FEED, new ethers.Interface(CHAINLINK_ABI), "latestRoundData"],
];
const mainnetQuoteInputCalls = quoteInputReads.map(([target, abi, method]) => [
  target, false, abi.encodeFunctionData(method),
]);

function decodeMainnetQuoteInputs(results, timestamp, direct) {
  const reads = direct ? quoteInputReads.slice(1) : quoteInputReads;
  const decoded = reads.map(([, abi, method], index) =>
    abi.decodeFunctionResult(method, results[index]));
  const premium = direct ? 0n : decoded.shift()[0];
  const [ethRound, [decimals], sequencer] = decoded;
  return {
    flashLoanPremiumBps: validatePremium(premium),
    price: validateEthUsdPrice(ethRound, decimals, timestamp, sequencer),
  };
}

async function getAaveFlashLoanPremiumBps(provider, blockTag, executor, chainId) {
  const poolAddress = executor
    ? await executor.POOL({ blockTag })
    : chainId === 42161n ? MAINNET_POOL_ADDRESS : AAVE_POOL_ADDRESS;
  const pool = new ethers.Contract(
    poolAddress,
    AAVE_POOL_ABI,
    provider
  );

  const premiumBps = await pool.FLASHLOAN_PREMIUM_TOTAL({
    blockTag,
  });

  return validatePremium(premiumBps);
}

function validatePremium(premiumBps) {
  if (premiumBps < 0n || premiumBps > BPS_DENOMINATOR) {
    throw new Error(
      `Aave returned an invalid flash-loan premium: ${premiumBps} bps.`
    );
  }

  return premiumBps;
}

async function getEthUsdPrice(provider, chainId, blockTag, timestamp = Math.floor(Date.now() / 1000)) {
  const feed = new ethers.Contract(
    chainId === 42161n ? MAINNET_ETH_USD_FEED : ETH_USD_FEED,
    CHAINLINK_ABI,
    provider
  );

  const uptime = chainId === 42161n
    ? new ethers.Contract(MAINNET_SEQUENCER_FEED, CHAINLINK_ABI, provider).latestRoundData({ blockTag })
    : null;
  const [ethRound, decimals, blockTimestamp, sequencer] = await Promise.all([
    feed.latestRoundData({ blockTag }), feed.decimals({ blockTag }), timestamp,
    uptime,
  ]);
  return validateEthUsdPrice(ethRound, decimals, blockTimestamp, sequencer);
}

function validateEthUsdPrice([round, answer, , updatedAt, answeredInRound], decimals, timestamp, sequencer) {
  const now = BigInt(timestamp);

  if (sequencer && (sequencer[1] !== 0n || sequencer[2] === 0n ||
    now - sequencer[2] <= 3600n)) {
    throw new Error("Arbitrum sequencer status is unsafe for price qualification.");
  }
  if (answer <= 0n || answeredInRound < round) {
    throw new Error("Chainlink returned an invalid ETH/USD price.");
  }

  if (
    updatedAt === 0n ||
    now < updatedAt ||
    now - updatedAt > 86400n
  ) {
    throw new Error("Chainlink ETH/USD price is stale.");
  }

  return Number(ethers.formatUnits(answer, decimals));
}

function getFeeTiers(leg) {
  if (leg.kind !== "V3") return [null];

  const configured =
    leg.v3FeeTiers ||
    (leg.v3Fee !== undefined
      ? [leg.v3Fee]
      : DEFAULT_V3_FEE_TIERS);

  return [...new Set(configured)];
}

function withFee(leg, fee) {
  if (leg.kind !== "V3") return leg;

  return { ...leg, v3Fee: fee };
}

async function buildTransaction(candidate, config, getOwner) {
  const { pair, amountIn, params } = candidate;
  const from = await getOwner();
  if (from === ethers.ZeroAddress) throw new Error("Executor has no owner.");
  return {
    to: config.contractAddress,
    from,
    data: executorInterface.encodeFunctionData(candidate.entryPoint, [
      pair.borrowedToken.address, amountIn, params,
    ]),
  };
}

async function readGasComponents(provider, transaction, blockTag) {
  const node = new ethers.Contract(NODE_INTERFACE_ADDRESS, NODE_INTERFACE_ABI, provider);
  const { to, from, data } = transaction;
  return node.gasEstimateComponents.staticCall(to, false, data, { blockTag, from });
}

async function estimateGasCosts({ provider, transaction, candidate, config, ethUsdPrice, getGasComponents }) {
  if (!transaction || !Number.isFinite(ethUsdPrice) || ethUsdPrice <= 0) return null;

  const { gasEstimate, gasEstimateForL1, baseFee, l1BaseFeeEstimate } = await getGasComponents(
    provider, transaction, candidate.quoteBlockNumber
  );

  if (config.chainId === 42161n && (gasEstimateForL1 <= 0n || l1BaseFeeEstimate <= 0n)) {
    throw new Error("Arbitrum One posting fee could not be verified.");
  }

  const l2GasUnits = gasEstimate - gasEstimateForL1;
  const costs = priceGas({
    l2GasUnits,
    l1GasUnits: gasEstimateForL1,
    baseFee,
    bufferBps: config.chainId === 42161n ? 10000n : 10000n + 100n * BigInt(config.gasPriceBufferPct),
  });
  const weiToUsd = (wei) => Number(ethers.formatEther(wei)) * ethUsdPrice;

  return {
    gasEstimate,
    l2GasUnits,
    l1GasUnits: gasEstimateForL1,
    baseFee,
    l1BaseFeeEstimate,
    ...costs,
    l2ExecutionCostUsd: weiToUsd(costs.l2ExecutionCostWei),
    l1DataCostUsd: weiToUsd(costs.l1DataCostWei),
    gasCostUsd: weiToUsd(costs.gasCostWei),
  };
}

function getExecutor(provider, address) {
  if (!address) return null;
  if (!ethers.isAddress(address)) throw new Error("CONTRACT_ADDRESS is invalid.");
  return new ethers.Contract(address, EXECUTOR_READ_ABI, provider);
}

async function checkMainnetExecutor(provider, address, { uniV3FlashSwap = false } = {}) {
  const executor = getExecutor(provider, address);
  const blockTag = await provider.getBlockNumber();
  if (await provider.getCode(address, blockTag) === "0x") {
    throw new Error("The configured Arbitrum One executor has no code.");
  }
  const [fundingContract, owner] = await Promise.all([
    uniV3FlashSwap ? executor.UNI_V3_FACTORY({ blockTag }) : executor.POOL({ blockTag }),
    executor.owner({ blockTag }),
  ]);
  const expected = uniV3FlashSwap ? UNISWAP_V3.factory : MAINNET_POOL_ADDRESS;
  if (fundingContract.toLowerCase() !== expected.toLowerCase() || owner === ethers.ZeroAddress) {
    throw new Error("The configured Arbitrum One executor has unexpected funding wiring or no owner.");
  }
}

function scaledUsd(value) {
  // Chainlink prices and thresholds have finite decimal precision. Compare
  // scaled amounts as integers so a displayed $0.07 can clear a $0.07 floor.
  return ethers.parseUnits(value.toLocaleString("en-US", {
    useGrouping: false, maximumFractionDigits: USD_DECIMALS,
  }), USD_DECIMALS);
}

function minimumWethNetWei(ethUsdPrice) {
  return divRoundUp(scaledUsd(MAINNET_MIN_PROFIT_USD) * WEI_PER_ETH, scaledUsd(ethUsdPrice));
}

async function scanTradeSize({
  provider,
  pair,
  tradeSizeHuman,
  amountIn = ethers.parseUnits(tradeSizeHuman, pair.borrowedToken.decimals),
  config,
  ethUsdPrice,
  quoteBlockNumber,
  flashLoanPremiumBps,
  executor = getExecutor(provider, config.contractAddress),
  getOwner = executor && (() => executor.owner({ blockTag: quoteBlockNumber })),
  getGasComponents = readGasComponents,
  prepareRejectingReplay = false,
  quote = (leg, tokenIn, amountIn) => quoteLeg(provider, leg, tokenIn, amountIn, quoteBlockNumber),
}) {
  const direct = config.uniV3FlashSwap === true;
  // Direct pool execution must match the venue that produced the first quote.
  if (direct && (config.chainId !== 42161n || pair.legOut.kind !== "V3" ||
      pair.legOut.router.toLowerCase() !== UNISWAP_V3.router.toLowerCase() ||
      pair.legOut.quoter.toLowerCase() !== UNISWAP_V3.quoter.toLowerCase())) {
    throw new Error("Direct flash swaps require a Uniswap V3 first leg on Arbitrum One.");
  }
  const intermediateOut = await quote(
    pair.legOut,
    pair.borrowedToken.address,
    amountIn
  );

  if (intermediateOut == null || intermediateOut <= 0n) {
    throw new Error("First swap quote unavailable.");
  }

  // Router and quoter outputs already include each swap fee and price impact.
  const finalOut = await quote(
    pair.legBack,
    pair.intermediateToken.address,
    intermediateOut
  );

  if (finalOut == null || finalOut <= 0n) {
    throw new Error("Second swap quote unavailable.");
  }

  // Match Aave's PercentageMath.percentMul rounding:
  // round half up rather than always rounding down.
  const premium = direct
    ? 0n
    : (
      amountIn * flashLoanPremiumBps +
      HALF_BPS_DENOMINATOR
    ) / BPS_DENOMINATOR;

  const owed = amountIn + premium;
  const grossProfit = finalOut - owed;

  const entryPoint = direct ? "startUniV3FlashSwap" : "startArbitrage";
  const candidate = { pair, amountIn, intermediateOut, finalOut, grossProfit, quoteBlockNumber, entryPoint };
  const token = pair.borrowedToken;
  const mainnet = config.chainId === 42161n;
  const tokenScale = 10n ** BigInt(token.decimals);
  const ethUsdMark = Number.isFinite(ethUsdPrice) && ethUsdPrice > 0 ? scaledUsd(ethUsdPrice) : null;
  const tokenUsdMark = token.isWeth ? ethUsdMark : !mainnet && token.isStable ? USD_SCALE : null;
  const threshold = scaledUsd(config.minProfitUsd ?? (mainnet ? MAINNET_MIN_PROFIT_USD : 0)) * tokenScale * WEI_PER_ETH;
  const grossUsd = tokenUsdMark === null ? null : grossProfit * tokenUsdMark * WEI_PER_ETH;
  const usd = (scaled) => ethers.formatUnits(scaled, token.decimals + 18 + USD_DECIMALS);

  // A route below the floor before paying gas cannot clear it after gas.
  let params = grossUsd !== null && grossUsd > 0n && grossUsd >= threshold
    ? buildParams(candidate, mainnet ? { ...config, minProfitBufferBps: 0n } : config)
    : null;
  let transaction = null;
  let gasCosts = null;
  let netUsd = null;
  let netProfitWei = null;
  let protectsNetFloor = false;
  let owner;
  const cachedOwner = getOwner && (() => owner ??= getOwner());

  // The floor is encoded in calldata, which can change the L1 posting fee.
  // Reprice each changed payload and only accept a self-consistent estimate.
  const attempts = mainnet ? MAX_GAS_GUARD_ESTIMATES : 3;
  for (let attempt = 0; params && attempt < attempts; attempt++) {
    transaction = cachedOwner ? await buildTransaction({ ...candidate, params }, config, cachedOwner) : null;
    gasCosts = await estimateGasCosts({
      provider, transaction, candidate, config, ethUsdPrice, getGasComponents,
    });
    if (!gasCosts) break;

    const gasUsd = gasCosts.gasCostWei * ethUsdMark * tokenScale;
    netUsd = grossUsd - gasUsd;
    if (token.isWeth && token.decimals === 18) netProfitWei = grossProfit - gasCosts.gasCostWei;
    if (netUsd <= 0n || netUsd < threshold) break;

    const requiredProfit = mainnet && threshold === 0n
      ? gasUsd / (tokenUsdMark * WEI_PER_ETH) + 1n
      : divRoundUp(gasUsd + threshold, tokenUsdMark * WEI_PER_ETH);
    if (params.minProfit >= requiredProfit) {
      protectsNetFloor = true;
      break;
    }
    if (attempt + 1 < attempts) params = { ...params, minProfit: requiredProfit };
  }

  // A losing control uses the same slippage settings but has no qualified profit floor.
  if (prepareRejectingReplay && !params && getOwner && grossProfit < 0n) {
    params = buildParams({ ...candidate, grossProfit: 0n }, config);
    transaction = await buildTransaction({ ...candidate, params }, config, getOwner);
  }

  return {
    ...candidate,
    params,
    transaction,
    tradeSizeHuman,
    flashLoanPremiumBps,
    legOutFee: pair.legOut.kind === "V3" ? pair.legOut.v3Fee : null,
    legBackFee: pair.legBack.kind === "V3" ? pair.legBack.v3Fee : null,
    premium,
    owed,
    grossProfitUsd: grossUsd === null ? null : Number(usd(grossUsd)),
    gasCosts,
    gasCostUsd: gasCosts?.gasCostUsd ?? null,
    netProfitUsd: netUsd === null ? null : Number(usd(netUsd)),
    netPnlUsd: netUsd === null ? null : usd(netUsd),
    netProfitWei,
    isOpportunity: protectsNetFloor,
    ...(netUsd !== null && netUsd > 0n && netUsd >= threshold && !protectsNetFloor
      ? { error: "Gas-inclusive profit guard did not converge." } : {}),
  };
}

async function scanPairs({
  provider, pairs, config, ethUsdPrice, quoteBlockNumber, getGasComponents, prepareRejectingReplay,
  quoteProvider = provider, sourceQuoteBlock, quoteBlockTimestamp, timings, isQuoteCurrent, quoteRoundTrips,
  batchQuoteInputs = false,
}) {
  if (batchQuoteInputs && (config.chainId !== 42161n ||
      !quoteRoundTrips || quoteBlockTimestamp === undefined)) {
    throw new Error("Batched quote inputs require pinned Arbitrum One quotes and a block timestamp.");
  }
  const block = quoteBlockNumber ?? await provider.getBlockNumber();
  const quoteTag = sourceQuoteBlock ?? block;
  const executor = getExecutor(provider, config.contractAddress);
  let owner;
  const getOwner = executor && (() => owner ??= executor.owner({ blockTag: block }));
  const quotes = new Map();
  const quoteKey = (leg, tokenIn, amountIn) =>
    [leg.kind, leg.kind === "V2" ? leg.router : leg.quoter,
      leg.v3Fee, tokenIn, leg.tokenOut, amountIn].join(":").toLowerCase();

  const jobs = pairs.flatMap((pair) => getFeeTiers(pair.legOut).flatMap((outFee) =>
    getFeeTiers(pair.legBack).flatMap((backFee) => pair.tradeSizes.map((tradeSizeHuman) => ({
      pair: { ...pair, legOut: withFee(pair.legOut, outFee), legBack: withFee(pair.legBack, backFee) },
      amountIn: ethers.parseUnits(String(tradeSizeHuman), pair.borrowedToken.decimals),
      tradeSizeHuman: String(tradeSizeHuman),
      legOutFee: outFee,
      legBackFee: backFee,
    })))
  ));

  const useMulticall = config.chainId === 42161n;
  const spotPruned = new Set();
  async function batchQuotes(requests) {
    const unique = new Map();
    for (const { leg, tokenIn, amountIn } of requests) {
      const key = quoteKey(leg, tokenIn, amountIn);
      if (!quotes.has(key)) unique.set(key, { ...leg, tokenIn, amountIn, fee: leg.v3Fee });
    }
    const outputs = await quoteMany(
      quoteProvider, [...unique.values()], quoteTag, config.scanQuoteBatchSize ?? MAINNET_QUOTE_BATCH_SIZE,
      false, config.scanQuoteBatchConcurrency ?? 1
    );
    [...unique.keys()].forEach((key, index) => quotes.set(key, outputs[index]));
  }

  async function timed(name, run) {
    if (!timings) return run();
    const start = performance.now();
    try {
      return await run();
    } finally {
      timings[name] = performance.now() - start;
    }
  }

  async function prefetchQuotes() {
    if (!useMulticall) return;
    if (quoteRoundTrips) {
      const result = await timed("roundTripMs", () => quoteRoundTrips(jobs, quoteTag));
      const rows = batchQuoteInputs ? result.rows : result;
      for (const [index, { pair, amountIn }] of jobs.entries()) {
        const { intermediateOut, finalOut, spotPruned: pruned } = rows[index];
        if (pruned) {
          spotPruned.add(index);
          continue;
        }
        quotes.set(quoteKey(pair.legOut, pair.borrowedToken.address, amountIn), intermediateOut);
        if (intermediateOut > 0n) {
          quotes.set(quoteKey(pair.legBack, pair.intermediateToken.address, intermediateOut), finalOut);
        }
      }
      return batchQuoteInputs ? result.inputs : undefined;
    }
    // Complete first legs before quoting return legs at their exact input sizes.
    await timed("firstLegMs", () => batchQuotes(jobs.map(({ pair, amountIn }) => ({
      leg: pair.legOut, tokenIn: pair.borrowedToken.address, amountIn,
    }))));
    if (isQuoteCurrent && !isQuoteCurrent()) throw new SupersededQuote(block);
    const returns = [];
    for (const { pair, amountIn } of jobs) {
      const intermediateOut = quotes.get(quoteKey(pair.legOut, pair.borrowedToken.address, amountIn));
      if (intermediateOut > 0n) {
        returns.push({ leg: pair.legBack, tokenIn: pair.intermediateToken.address, amountIn: intermediateOut });
      }
    }
    await timed("returnLegMs", () => batchQuotes(returns));
  }

  // These independent reads share the pinned block. The second quote leg
  // still waits for the exact first-leg amount.
  const [flashLoanPremiumBps, price] = batchQuoteInputs
    ? await Promise.all([prefetchQuotes(), quoteBlockTimestamp]).then(([inputs, timestamp]) => {
      const decoded = decodeMainnetQuoteInputs(inputs, timestamp, config.uniV3FlashSwap === true);
      return [decoded.flashLoanPremiumBps, decoded.price];
    })
    : await Promise.all([
    config.uniV3FlashSwap === true
      ? 0n
      : timed("premiumMs", () => getAaveFlashLoanPremiumBps(provider, block, executor, config.chainId)),
    ethUsdPrice ?? getEthUsdPrice(provider, config.chainId, block, quoteBlockTimestamp),
    prefetchQuotes(),
  ]);
  if (!config.uniV3FlashSwap) console.log(`Aave flash-loan premium at block ${block}: ${flashLoanPremiumBps} bps`);

  const quote = (leg, tokenIn, amountIn) => {
    const key = quoteKey(leg, tokenIn, amountIn);
    if (!useMulticall && !quotes.has(key)) {
      quotes.set(key, quoteLeg(quoteProvider, leg, tokenIn, amountIn, quoteTag));
    }
    return quotes.get(key);
  };

  const results = await mapWithLimit(jobs, config.scanConcurrency ?? 3, async (job, index) => {
    if (spotPruned.has(index)) {
      return {
        ...job, quoteBlockNumber: block, flashLoanPremiumBps, spotPruned: true,
        grossProfit: null, grossProfitUsd: null, netProfitUsd: null, isOpportunity: false,
      };
    }
    try {
      return await scanTradeSize({
        ...job, provider, config, ethUsdPrice: price, quoteBlockNumber: block,
        flashLoanPremiumBps, executor, getOwner, quote, getGasComponents, prepareRejectingReplay,
      });
    } catch (err) {
      return { ...job, quoteBlockNumber: block, flashLoanPremiumBps, error: err.shortMessage || err.message };
    }
  });

  if (batchQuoteInputs) results.forEach((row) => { row.ethUsdPrice = price; });
  return results.sort((a, b) => {
    if (a.error && !b.error) return 1;
    if (!a.error && b.error) return -1;
    if (a.error && b.error) return 0;
    if (a.spotPruned || b.spotPruned) return Number(Boolean(a.spotPruned)) - Number(Boolean(b.spotPruned));

    if (a.netProfitWei != null && b.netProfitWei != null && a.netProfitWei !== b.netProfitWei) {
      return a.netProfitWei > b.netProfitWei ? -1 : 1;
    }
    if (a.netProfitUsd !== b.netProfitUsd) {
      if (a.netProfitUsd === null) return 1;
      if (b.netProfitUsd === null) return -1;
      return b.netProfitUsd - a.netProfitUsd;
    }

    return a.grossProfit > b.grossProfit
      ? -1
      : a.grossProfit < b.grossProfit
        ? 1
        : 0;
  });
}

function scanPair({ pair, ...options }) {
  return scanPairs({ ...options, pairs: [pair] });
}

module.exports = {
  getEthUsdPrice,
  getAaveFlashLoanPremiumBps,
  scanTradeSize,
  scanPair,
  scanPairs,
  checkMainnetExecutor,
  readGasComponents,
  MAINNET_QUOTE_BATCH_SIZE,
  MAINNET_MIN_PROFIT_USD,
  minimumWethNetWei,
  mainnetQuoteInputCalls,
};
