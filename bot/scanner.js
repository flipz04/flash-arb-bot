
const { ethers } = require("ethers");
const { quoteLeg } = require("./prices");

const BPS_DENOMINATOR = 10000n;
const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000];

async function getEthUsdPrice(provider, ethUsdRoute) {
  if (!ethUsdRoute) return null;

  const oneEth = ethers.parseUnits("1", 18);

  const out = await quoteLeg(
    provider,
    {
      ...ethUsdRoute,
      tokenOut: ethUsdRoute.usdc,
    },
    ethUsdRoute.weth,
    oneEth
  );

  return Number(ethers.formatUnits(out, ethUsdRoute.usdcDecimals));
}

function getFeeTiers(leg) {
  if (leg.kind !== "V3") return [null];

  const configured = leg.v3FeeTiers ||
    (leg.v3Fee !== undefined ? [leg.v3Fee] : DEFAULT_V3_FEE_TIERS);

  return [...new Set(configured)];
}

function withFee(leg, fee) {
  if (leg.kind !== "V3") return leg;
  return { ...leg, v3Fee: fee };
}

function estimateGasCostUsd({
  gasPriceWei,
  gasLimit,
  gasPriceBufferPct,
  ethUsdPrice,
}) {
  if (ethUsdPrice === null || gasPriceWei <= 0n) return null;

  const bufferedGasPrice =
    (gasPriceWei * BigInt(100 + gasPriceBufferPct)) / 100n;

  const gasCostWei = bufferedGasPrice * gasLimit;

  return Number(ethers.formatUnits(gasCostWei, 18)) * ethUsdPrice;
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
  gasPriceWei,
  ethUsdPrice,
}) {
  const amountIn = ethers.parseUnits(
    tradeSizeHuman,
    pair.borrowedToken.decimals
  );

  const intermediateOut = await quoteLeg(
    provider,
    pair.legOut,
    pair.borrowedToken.address,
    amountIn
  );

  const finalOut = await quoteLeg(
    provider,
    pair.legBack,
    pair.intermediateToken.address,
    intermediateOut
  );

  const premium =
    (amountIn * config.aaveFlashLoanPremiumBps) / BPS_DENOMINATOR;

  const owed = amountIn + premium;
  const grossProfit = finalOut - owed;

  const gasCostUsd = estimateGasCostUsd({
    gasPriceWei,
    gasLimit: config.gasLimitEstimate,
    gasPriceBufferPct: config.gasPriceBufferPct,
    ethUsdPrice,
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

    // Fail closed: no USD gas estimate means no opportunity classification.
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
            })
          );
        } catch (err) {
          results.push({
            pair: candidatePair,
            tradeSizeHuman,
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
