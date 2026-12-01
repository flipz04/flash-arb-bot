const { ethers } = require("ethers");
const { quoteLeg } = require("./prices");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");

const BPS_DENOMINATOR = 10000n;
const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000];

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

const EXECUTOR_OWNER_ABI = [
  "function owner() view returns (address)"
];

const executorInterface = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

async function getEthUsdPrice(provider) {
  const feed = new ethers.Contract(
    ETH_USD_FEED,
    CHAINLINK_ABI,
    provider
  );

  const [, answer, , updatedAt] = await feed.latestRoundData();
  const now = BigInt(Math.floor(Date.now() / 1000));

  if (answer <= 0n) {
    throw new Error("Sepolia Chainlink returned an invalid ETH/USD price.");
  }

  if (
    updatedAt === 0n ||
    now < updatedAt ||
    now - updatedAt > 86400n
  ) {
    throw new Error("Sepolia Chainlink ETH/USD price is stale.");
  }

  return Number(ethers.formatUnits(answer, await feed.decimals()));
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

function withSlippage(amount, slippageBps) {
  return (
    amount * (BPS_DENOMINATOR - slippageBps)
  ) / BPS_DENOMINATOR;
}

function buildLeg(leg, quotedOut, slippageBps) {
  const dexKinds = { V2: 0, V3: 1, ALGEBRA: 2 };
  const kind = dexKinds[leg.kind];

  if (kind === undefined) {
    throw new Error(`Unsupported DEX kind: ${leg.kind}`);
  }

  return {
    kind,
    router: leg.router,
    tokenOut: leg.tokenOut,
    v3Fee: leg.v3Fee || 0,
    minAmountOut: withSlippage(quotedOut, slippageBps),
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
  if (grossProfit <= 0n) {
    throw new Error("Cannot build arbitrage calldata for a losing trade.");
  }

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
    [pair.borrowedToken.address, amountIn, params]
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
  ethUsdPrice,
  blockTag,
}) {
  // Losing and break-even trades do not need gas estimation.
  // This also prevents negative BigInts entering uint256 calldata.
  if (grossProfit <= 0n) return null;

  if (ethUsdPrice === null || ethUsdPrice <= 0) return null;

  if (!config.contractAddress) return null;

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

  // Read the actual owner from the deployed executor.
  // startArbitrage() is protected by onlyOwner.
  const executor = new ethers.Contract(
    config.contractAddress,
    EXECUTOR_OWNER_ABI,
    provider
  );

  const owner = await executor.owner({ blockTag });

  if (!ethers.isAddress(owner)) {
    throw new Error("Could not read a valid executor owner address.");
  }

  const nodeInterface = new ethers.Contract(
    NODE_INTERFACE_ADDRESS,
    NODE_INTERFACE_ABI,
    provider
  );

  // Simulate the transaction as the actual executor owner.
  const components =
    await nodeInterface.gasEstimateComponents.staticCall(
      config.contractAddress,
      false,
      transactionData,
      {
        blockTag,
        from: owner,
      }
    );

  const totalGasEstimate = components.gasEstimate;
  const baseFee = components.baseFee;

  if (totalGasEstimate <= 0n) {
    throw new Error("Arbitrum returned an invalid gas estimate.");
  }

  if (baseFee <= 0n) {
    throw new Error("Arbitrum returned an invalid base fee.");
  }

  // Arbitrum's gasEstimate includes the L1 posting-cost buffer.
  // Multiply by the returned L2 base fee to estimate total ETH cost.
  const bufferedBaseFee =
    (baseFee * BigInt(100 + config.gasPriceBufferPct)) / 100n;

  const totalCostWei = totalGasEstimate * bufferedBaseFee;

  return (
    Number(ethers.formatUnits(totalCostWei, 18)) *
    ethUsdPrice
  );
}

function profitInUsd(profitTokenUnits, borrowedToken, ethUsdPrice) {
  const amount = Number(
    ethers.formatUnits(profitTokenUnits, borrowedToken.decimals)
  );

  if (borrowedToken.isStable) return amount;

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
    legOutFee: pair.legOut.kind === "V3" ? pair.legOut.v3Fee : null,
    legBackFee: pair.legBack.kind === "V3" ? pair.legBack.v3Fee : null,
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
  ethUsdPrice,
}) {
  const quoteBlockNumber = await provider.getBlockNumber();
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
