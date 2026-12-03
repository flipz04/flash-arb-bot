
const { ethers } = require("ethers");
const { quoteLeg } = require("./prices");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");

const BPS_DENOMINATOR = 10000n;
const HALF_BPS_DENOMINATOR = 5000n;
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
  "function gasEstimateComponents(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimate, uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
];

// Arbitrum ArbGasInfo precompile.
const ARB_GAS_INFO_ADDRESS =
  "0x000000000000000000000000000000000000006C";

const ARB_GAS_INFO_ABI = [
  "function getL1BaseFeeEstimate() view returns (uint256)",
];

const CHAINLINK_ABI = [
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"
];

const EXECUTOR_OWNER_ABI = [
  "function owner() view returns (address)"
];

const executorInterface = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

async function getAaveFlashLoanPremiumBps(provider, blockTag) {
  const pool = new ethers.Contract(
    AAVE_POOL_ADDRESS,
    AAVE_POOL_ABI,
    provider
  );

  const premiumBps = await pool.FLASHLOAN_PREMIUM_TOTAL({
    blockTag,
  });

  if (premiumBps < 0n || premiumBps > BPS_DENOMINATOR) {
    throw new Error(
      `Aave returned an invalid flash-loan premium: ${premiumBps} bps.`
    );
  }

  return premiumBps;
}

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

// Independent diagnostic reads. These do not alter the gas-cost
// calculation used by the scanner.
async function readL1FeeDiagnostics({
  provider,
  nodeInterface,
  to,
  transactionData,
  owner,
  blockTag,
}) {
  const overrides = {
    blockTag,
    from: owner,
  };

  console.log("\n========== INDEPENDENT L1 FEE DIAGNOSTICS ==========");

  try {
    const standalone =
      await nodeInterface.gasEstimateL1Component.staticCall(
        to,
        false,
        transactionData,
        overrides
      );

    console.log("Standalone L1 component:");
    console.log(`  L1 gas estimate: ${standalone.gasEstimateForL1}`);
    console.log(
      `  Base fee: ${ethers.formatUnits(standalone.baseFee, "gwei")} gwei`
    );
    console.log(
      `  L1 base fee estimate: ${standalone.l1BaseFeeEstimate}`
    );
  } catch (err) {
    console.log(
      "Standalone L1 component read FAILED:",
      err.shortMessage || err.message
    );
  }

  try {
    const arbGasInfo = new ethers.Contract(
      ARB_GAS_INFO_ADDRESS,
      ARB_GAS_INFO_ABI,
      provider
    );

    const l1BaseFee =
      await arbGasInfo.getL1BaseFeeEstimate({
        blockTag,
      });

    console.log(
      `ArbGasInfo L1 base fee estimate: ${l1BaseFee}`
    );
  } catch (err) {
    console.log(
      "ArbGasInfo read FAILED:",
      err.shortMessage || err.message
    );
  }

  console.log("====================================================\n");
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
  const l1GasEstimate = components.gasEstimateForL1;
  const baseFee = components.baseFee;
  const l1BaseFeeEstimate = components.l1BaseFeeEstimate;

  if (totalGasEstimate <= 0n) {
    throw new Error("Arbitrum returned an invalid gas estimate.");
  }

  if (baseFee <= 0n) {
    throw new Error("Arbitrum returned an invalid base fee.");
  }

  if (l1GasEstimate > totalGasEstimate) {
    throw new Error(
      `Arbitrum returned inconsistent gas estimates: L1=${l1GasEstimate}, total=${totalGasEstimate}.`
    );
  }

  // Read independent L1 fee data at the same block.
  // Diagnostic failures do not silently become zero or change the estimate.
  await readL1FeeDiagnostics({
    provider,
    nodeInterface,
    to: config.contractAddress,
    transactionData,
    owner,
    blockTag,
  });

  const executionGasEstimate = totalGasEstimate - l1GasEstimate;

  const bufferedBaseFee =
    (baseFee * BigInt(100 + config.gasPriceBufferPct)) / 100n;

  // gasEstimate is the total gas-equivalent estimate.
  // gasEstimateForL1 is the L1 data-fee portion within that total.
  // Do not add gasEstimateForL1 to gasEstimate again.
  const executionCostWei =
    executionGasEstimate * bufferedBaseFee;

  const l1CostWei =
    l1GasEstimate * bufferedBaseFee;

  const totalCostWei =
    totalGasEstimate * bufferedBaseFee;

  const executionCostEth = ethers.formatEther(executionCostWei);
  const l1CostEth = ethers.formatEther(l1CostWei);
  const totalCostEth = ethers.formatEther(totalCostWei);

  console.log("\n========== ARBITRUM GAS FEE BREAKDOWN ==========");
  console.log(`Route: ${pair.label}`);
  console.log(
    `Trade size: ${ethers.formatUnits(amountIn, pair.borrowedToken.decimals)} ${pair.borrowedToken.symbol}`
  );
  console.log(`Quote block: ${blockTag}`);
  console.log(`Total gas estimate: ${totalGasEstimate}`);
  console.log(`L1 gas component: ${l1GasEstimate}`);
  console.log(`Derived execution gas: ${executionGasEstimate}`);
  console.log(`Base fee: ${ethers.formatUnits(baseFee, "gwei")} gwei`);
  console.log(`L1 base fee estimate: ${l1BaseFeeEstimate}`);
  console.log(`Gas price buffer: ${config.gasPriceBufferPct}%`);
  console.log(`Execution cost: ${executionCostEth} ETH`);
  console.log(`L1 data cost: ${l1CostEth} ETH`);
  console.log(`Total gas cost: ${totalCostEth} ETH`);
  console.log(
    `Total gas cost: $${(
      Number(totalCostEth) * ethUsdPrice
    ).toFixed(6)}`
  );
  console.log("================================================\n");

  return Number(totalCostEth) * ethUsdPrice;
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
  flashLoanPremiumBps,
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

  // Match Aave's PercentageMath.percentMul rounding:
  // round half up rather than always rounding down.
  const premium =
    (
      amountIn * flashLoanPremiumBps +
      HALF_BPS_DENOMINATOR
    ) / BPS_DENOMINATOR;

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
    flashLoanPremiumBps,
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

  // Read Aave's live premium at the exact block used for both quotes.
  // If this read fails, fail closed instead of using a stale configured value.
  const flashLoanPremiumBps = await getAaveFlashLoanPremiumBps(
    provider,
    quoteBlockNumber
  );

  console.log(
    `Aave flash-loan premium at block ${quoteBlockNumber}: ` +
    `${flashLoanPremiumBps} bps`
  );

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
              flashLoanPremiumBps,
            })
          );
        } catch (err) {
          results.push({
            pair: candidatePair,
            tradeSizeHuman,
            quoteBlockNumber,
            flashLoanPremiumBps,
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
  getAaveFlashLoanPremiumBps,
  scanTradeSize,
  scanPair,
};
