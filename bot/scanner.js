
const { ethers } = require("ethers");
const { quoteLeg, quoteV2, quoteV3 } = require("./prices");

const BPS_DENOMINATOR = 10000n;
const V3_FEE_TIERS = [100, 500, 3000, 10000];

async function getEthUsdPrice(provider, ethUsdRoute) {
  if (!ethUsdRoute) return null;

  const oneEth = ethers.parseUnits("1", 18);

  const out =
    ethUsdRoute.kind === "V2"
      ? await quoteV2(
          provider,
          ethUsdRoute.router,
          ethUsdRoute.weth,
          ethUsdRoute.usdc,
          oneEth
        )
      : await quoteV3(
          provider,
          ethUsdRoute.quoter,
          ethUsdRoute.weth,
          ethUsdRoute.usdc,
          ethUsdRoute.fee,
          oneEth
        );

  return Number(
    ethers.formatUnits(out, ethUsdRoute.usdcDecimals)
  );
}

function estimateGasCostUsd({
  gasPriceWei,
  gasLimit,
  gasPriceBufferPct,
  ethUsdPrice,
}) {
  if (ethUsdPrice === null) return null;

  const bufferedGasPrice =
    (gasPriceWei * BigInt(100 + gasPriceBufferPct)) / 100n;

  const gasCostWei = bufferedGasPrice * gasLimit;

  return (
    Number(ethers.formatUnits(gasCostWei, 18)) *
    ethUsdPrice
  );
}

function profitInUsd(
  profitTokenUnits,
  borrowedToken,
  ethUsdPrice
) {
  const asFloat = Number(
    ethers.formatUnits(
      profitTokenUnits,
      borrowedToken.decimals
    )
  );

  if (borrowedToken.isStable) return asFloat;

  if (borrowedToken.isWeth && ethUsdPrice !== null) {
    return asFloat * ethUsdPrice;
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
    (amountIn * config.aaveFlashLoanPremiumBps) /
    BPS_DENOMINATOR;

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

  const meetsUsdThreshold =
    netProfitUsd !== null
      ? netProfitUsd >= config.minProfitUsd
      : grossProfit > 0n;

  return {
    pair,
    tradeSizeHuman,
    feeTier:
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
      grossProfit > 0n && meetsUsdThreshold,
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

  const feeTiers =
    pair.legBack.kind === "V3"
      ? (
          pair.legBack.v3FeeTiers ||
          V3_FEE_TIERS
        )
      : [pair.legBack.v3Fee];

  for (const feeTier of feeTiers) {
    const candidatePair =
      pair.legBack.kind === "V3"
        ? {
            ...pair,
            legBack: {
              ...pair.legBack,
              v3Fee: feeTier,
            },
          }
        : pair;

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
          feeTier,
          error: err.message,
        });
      }
    }
  }

  return results.sort((a, b) => {
    if (a.error) return 1;
    if (b.error) return -1;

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
