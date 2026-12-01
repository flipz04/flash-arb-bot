
const { ethers } = require("ethers");
const { quoteLeg } = require("./prices");

const BPS_DENOMINATOR = 10000n;
const DEFAULT_V3_FEE_TIERS = [100, 500, 3000, 10000];

const ETH_USD_FEED = "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612";
const SEQUENCER_FEED = "0xFdB631F5EE196F0ed6FAa767959853A9F217697D";

const CHAINLINK_ABI = [
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"
];

async function getEthUsdPrice(provider) {
  const now = BigInt(Math.floor(Date.now() / 1000));

  const sequencer = new ethers.Contract(SEQUENCER_FEED, CHAINLINK_ABI, provider);
  const [, status, startedAt] = await sequencer.latestRoundData();

  if (status !== 0n) throw new Error("Arbitrum sequencer is down.");
  if (startedAt === 0n || now <= startedAt || now - startedAt <= 3600n) {
    throw new Error("Arbitrum sequencer recovery grace period has not passed.");
  }

  const feed = new ethers.Contract(ETH_USD_FEED, CHAINLINK_ABI, provider);
  const [, answer, , updatedAt] = await feed.latestRoundData();

  if (answer <= 0n) throw new Error("Chainlink returned an invalid ETH/USD price.");
  if (updatedAt === 0n || now - updatedAt > 86400n) {
    throw new Error("Chainlink ETH/USD price is stale.");
  }

  return Number(ethers.formatUnits(answer, await feed.decimals()));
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

  return Number(
    ethers.formatUnits(bufferedGasPrice * gasLimit, 18)
  ) * ethUsdPrice;
}

function profitInUsd(profitTokenUnits, borrowedToken, ethUsdPrice) {
  const amount = Number(
    ethers.formatUnits(profitTokenUnits, borrowedToken.decimals)
  );

  if (borrowedToken.isStable) return amount;
  if (borrowedToken.isWeth && ethUsdPrice !== null) return amount * ethUsdPrice;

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
  gasPriceWei,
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
          results.push(await scanTradeSize({
            provider,
            pair: candidatePair,
            tradeSizeHuman,
            config,
            gasPriceWei,
            ethUsdPrice,
            quoteBlockNumber,
          }));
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

    return a.grossProfit > b.grossProfit ? -1 :
      a.grossProfit < b.grossProfit ? 1 : 0;
  });
}

module.exports = {
  getEthUsdPrice,
  scanTradeSize,
  scanPair,
};
