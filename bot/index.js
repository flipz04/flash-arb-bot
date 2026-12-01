
const { ethers } = require("ethers");
const config = require("./config");
const { getEthUsdPrice, scanPair } = require("./scanner");
const { maybeExecute } = require("./executor");

async function main() {
  console.log(
    `flash-arb-bot scan starting - DRY_RUN=${config.dryRun} - ${new Date().toISOString()}`
  );

  if (config.dryRun) {
    console.log("SIMULATION MODE: no transactions will be submitted.");
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const network = await provider.getNetwork();

  console.log(`Connected chain ID: ${network.chainId}`);

  if (network.chainId !== 42161n) {
    throw new Error(
      `Wrong chain. Expected Arbitrum One (42161), got ${network.chainId}.`
    );
  }

  const feeData = await provider.getFeeData();
  const gasPriceWei = feeData.gasPrice ?? feeData.maxFeePerGas ?? 0n;

  let ethUsdPrice = null;

  try {
    ethUsdPrice = await getEthUsdPrice(provider, config.ethUsdRoute);

    if (!Number.isFinite(ethUsdPrice) || ethUsdPrice <= 0) {
      throw new Error(`Invalid ETH/USD price returned: ${ethUsdPrice}`);
    }

    console.log(`Reference price: 1 WETH ~= $${ethUsdPrice.toFixed(2)}`);
  } catch (err) {
    console.error("\n========== ETH/USD QUOTE FAILURE ==========");
    console.error(err.stack || err);
    console.error("============================================\n");
  }

  if (ethUsdPrice === null) {
    console.log(
      "ETH/USD unavailable. No opportunities can be classified or submitted."
    );
  }

  console.log(
    `Gas price: ${ethers.formatUnits(gasPriceWei, "gwei")} gwei`
  );

  let scanned = 0;
  let opportunities = 0;
  let submitted = 0;

  for (const pair of config.pairs) {
    console.log(`\nScanning ${pair.label} ...`);

    const results = await scanPair({
      provider,
      pair,
      config,
      gasPriceWei,
      ethUsdPrice,
    });

    for (const result of results) {
      scanned += 1;

      const feeLabel =
        ` [out ${result.legOutFee ?? "-"} / back ${result.legBackFee ?? "-"}]`;

      if (result.error) {
        console.log(
          `  ${result.tradeSizeHuman} ${pair.borrowedToken.symbol}${feeLabel}: ERROR - ${result.error}`
        );
        continue;
      }

      const gross = ethers.formatUnits(
        result.grossProfit,
        pair.borrowedToken.decimals
      );

      const net =
        result.netProfitUsd === null
          ? "USD net unavailable"
          : `net $${result.netProfitUsd.toFixed(4)}`;

      console.log(
        `  ${result.tradeSizeHuman} ${pair.borrowedToken.symbol}${feeLabel}: ` +
        `gross ${gross} ${pair.borrowedToken.symbol}; ${net}` +
        (result.isOpportunity ? " -> OPPORTUNITY" : "")
      );

      if (result.isOpportunity) {
        opportunities += 1;

        const outcome = await maybeExecute({
          opportunity: result,
          provider,
          config,
        });

        if (outcome.submitted) submitted += 1;
      }
    }
  }

  console.log(
    `\nDone: ${scanned} quote attempts, ${opportunities} opportunities, ` +
    `${submitted} transaction submissions.`
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("flash-arb-bot scan failed:", err.stack || err);
    process.exit(1);
  });
