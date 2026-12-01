
const { ethers } = require("ethers");
const { quoteLeg } = require("./prices");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");

const BPS_DENOMINATOR = 10000n;
const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000];

const ETH_USD_FEED = "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612";
const SEQUENCER_FEED = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";

const NODE_INTERFACE_ADDRESS =
  "0x00000000000000000000000000000000000000C8";

const NODE_INTERFACE_ABI = [
  "function gasEstimateComponents(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimate, uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)"
];

const CHAINLINK_ABI = [
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"
];

const executorInterface = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

async function getEthUsdPrice(provider) {
  const now = BigInt(Math.floor(Date.now() / 1000));

  const sequencer = new ethers.Contract(
    SEQUENCER_FEED,
    CHAINLINK_ABI,
    provider
  );

  const [, status, startedAt] = await sequencer.latestRoundData();

  if (status !== 0n) {
    throw new Error("Arbitrum sequencer is down.");
  }

  if (
    startedAt === 0n ||
    now <= startedAt ||
    now - startedAt <= 3600n
  ) {
    throw new Error(
      "Arbitrum sequencer recovery grace period has not passed."
    );
  }

  const feed = new ethers.Contract(
    ETH_USD_FEED,
    CHAINLINK_ABI,
    provider
  );

  const [, answer, , updatedAt] = await feed.latestRoundData();

  if (answer <= 0n) {
    throw new Error("Chainlink returned an invalid ETH/USD price.");
  }

  if (
    updatedAt === 0n ||
    now < updatedAt ||
    now - updatedAt > 86400n
  ) {
    throw new Error("Chainlink ETH/USD price is stale.");
  }

  return Number(
    ethers.formatUnits(answer, await feed.decimals())
  );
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

  return {
    ...leg,
    v3Fee: fee,
  };
}

function withSlippage(amount, slippageBps) {
  return (
    amount * (BPS_DENOMINATOR - slippageBps)
  ) / BPS_DENOMINATOR;
}

function buildLeg(leg, quotedOut, slippageBps) {
  const dexKinds = {
    V2: 0,
    V3: 1,
    ALGEBRA: 2,
  };

  const kind = dexKinds[leg.kind];

  if (kind === undefined) {
    throw new Error(`Unsupported DEX kind: ${leg.kind}`);
  }

  return {
    kind,
    router: leg.router,
    tokenOut: leg.tokenOut,
    v3Fee: leg.v3Fee || 0,
    minAmountOut: withSlippage(
      quotedOut,
      slippageBps
    ),
  };
}

function buildTransactionData({
  pair,
  amountIn,
  intermediateOut,
  finalOut,
  grossProfit,
  config,
}) {
  const params = {
    leg1: buildLeg(
      pair.legOut,
      intermediateOut,
      config.slippageBps
    ),
    leg2: buildLeg(
      pair.legBack,
      finalOut,
      config.slippageBps
    ),
    minProfit:
      (grossProfit * config.minProfitBufferBps) /
      BPS_DENOMINATOR,
    deadline: Math.floor(Date.now() / 1000) + 300,
  };

  return executorInterface.encodeFunctionData(
    "startArbitrage",
    [
      pair.borrowedToken.address,
      amountIn,
      params,
    ]
  );
}

async function estimateGasCostUsd({
  provider,
  pair,
  amountIn,
  intermediateOut,
  finalOut,
  grossProfit,
  config,
  gasPriceWei,
  ethUsdPrice,
  blockTag,
}) {
  // The real executor address is required to estimate
  // the actual transaction calldata.
  if (!config.contractAddress) {
    return null;
  }

  if (ethUsdPrice === null || gasPriceWei <= 0n) {
    return null;
  }

  if (!ethers.isAddress(config.contractAddress)) {
    throw new Error("CONTRACT_ADDRESS is invalid.");
  }

  const transactionData = buildTransactionData({
    pair,
    amountIn,
    intermediateOut,
    finalOut,
    grossProfit,
    config,
  });

  const nodeInterface = new ethers.Contract(
    NODE_INTERFACE_ADDRESS,
    NODE_INTERFACE_ABI,
    provider
  );

  const components =
    await nodeInterface.gasEstimateComponents.staticCall(
      config.contractAddress,
      false,
      transactionData,
      { blockTag }
    );

  // Arbitrum's gasEstimate already includes the L1
  // posting-cost buffer expressed in L2 gas units.
  const totalGasEstimate = components.gasEstimate;

  if (totalGasEstimate <= 0n) {
    throw new Error("Arbitrum returned an invalid gas estimate.");
  }

  const bufferedGasPrice =
    (gasPriceWei *
      BigInt(100 + config.gasPriceBufferPct)) /
    100n;

  const totalCostWei =
    totalGasEstimate * bufferedGasPrice;

  return (
    Number(ethers.formatUnits(totalCostWei, 18)) *
    ethUsdPrice
  );
}

function profitInUsd(
  profitTokenUnits,
  borrowedToken,
  ethUsdPrice
) {
  const amount = Number(
    ethers.formatUnits(
      profitTokenUnits,
      borrowedToken.decimals
    )
  );

  if (borrowedToken.isStable) {
    return amount;
  }

  if (borrowedToken.isWeth && ethUsdPrice !== null) {
    return amount * ethUsdPrice;
  }

  return null;
}

async function scanTradeSize({
  provider,
  pair,
  tradeSizeHuman,
  config,
  gasPriceWei,
  ethUsdPrice,
  quoteBlockNumber,
}) {
  const amountIn = ethers.parseUnits(
    tradeSizeHuman,
    pair.borrowedToken.decimals
  );

  const intermediateOut = await quoteLeg(
    provider,
    pair.legOut,
    pair.borrowedToken.address,
    amountIn,
    quoteBlockNumber
  );

  const finalOut = await quoteLeg(
    provider,
    pair.legBack,
    pair.intermediateToken.address,
    intermediateOut,
    quoteBlockNumber
  );

  const premium =
    (amountIn * config.aaveFlashLoanPremiumBps) /
    BPS_DENOMINATOR;

  const owed = amountIn + premium;
  const grossProfit = finalOut - owed;

  const gasCostUsd = await estimateGasCostUsd({
    provider,
    pair,
    amountIn,
    intermediateOut,
    finalOut,
    grossProfit,
    config,
    gasPriceWei,
    ethUsdPrice,
    blockTag: quoteBlockNumber,
  });

  const grossProfitUsd = profitInUsd(
    grossProfit,
    pair.borrowedToken,
    ethUsdPrice
  );

  const netProfitUsd =
    grossProfitUsd !== null && gasCostUsd !== null
      ? grossProfitUsd - gasCostUsd
      : null;

  return {
    pair,
    tradeSizeHuman,
    quoteBlockNumber,
    legOutFee:
      pair.legOut.kind === "V3"
        ? pair.legOut.v3Fee
        : null,
    legBackFee:
      pair.legBack.kind === "V3"
        ? pair.legBack.v3Fee
        : null,
    amountIn,
    intermediateOut,
    finalOut,
    premium,
    owed,
    grossProfit,
    grossProfitUsd,
    gasCostUsd,
    netProfitUsd,
    isOpportunity:
      grossProfit > 0n &&
      netProfitUsd !== null &&
      netProfitUsd >= config.minProfitUsd,
  };
}

async function scanPair({
  provider,
  pair,
  config,
  gasPriceWei,
  ethUsdPrice,
}) {
  const quoteBlockNumber =
    await provider.getBlockNumber();

  const results = [];

  const legOutFees = getFeeTiers(pair.legOut);
  const legBackFees = getFeeTiers(pair.legBack);

  for (const outFee of legOutFees) {
    for (const backFee of legBackFees) {
      const candidatePair = {
        ...pair,
        legOut: withFee(pair.legOut, outFee),
        legBack: withFee(pair.legBack, backFee),
      };

      for (const tradeSizeHuman of pair.tradeSizes) {
        try {
          results.push(
            await scanTradeSize({
              provider,
              pair: candidatePair,
              tradeSizeHuman,
              config,
              gasPriceWei,
              ethUsdPrice,
              quoteBlockNumber,
            })
          );
        } catch (err) {
          results.push({
            pair: candidatePair,
            tradeSizeHuman,
            quoteBlockNumber,
            legOutFee: outFee,
            legBackFee: backFee,
            error: err.shortMessage || err.message,
          });
        }
      }
    }
  }

  return results.sort((a, b) => {
    if (a.error && !b.error) return 1;
    if (!a.error && b.error) return -1;
    if (a.error && b.error) return 0;

    return a.grossProfit > b.grossProfit
      ? -1
      : a.grossProfit < b.grossProfit
        ? 1
        : 0;
  });
}

module.exports = {
  getEthUsdPrice,
  scanTradeSize,
  scanPair,
};
