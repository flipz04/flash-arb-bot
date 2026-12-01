
const { ethers } = require("ethers");
const config = require("./config");
const { getEthUsdPrice, scanPair } = require("./scanner");
const { quoteLeg } = require("./prices");
const { maybeExecute } = require("./executor");
const { ERC20_ABI } = require("./abis");

const EXPECTED_CHAIN_ID = 421614n;

async function requireContractCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(`${label} has no contract code at ${address}.`);
  }
}

async function checkToken(provider, token, label) {
  await requireContractCode(provider, token.address, label);

  const contract = new ethers.Contract(token.address, ERC20_ABI, provider);

  const [actualDecimals, actualSymbol] = await Promise.all([
    contract.decimals(),
    contract.symbol(),
  ]);

  if (Number(actualDecimals) !== token.decimals) {
    throw new Error(
      `${label} decimals mismatch: config=${token.decimals}, on-chain=${actualDecimals}.`
    );
  }

  if (actualSymbol !== token.symbol) {
    throw new Error(
      `${label} symbol mismatch: config=${token.symbol}, on-chain=${actualSymbol}.`
    );
  }

  console.log(
    `  Token verified: ${actualSymbol}, ${actualDecimals} decimals, ${token.address}`
  );
}

async function checkLegCode(provider, leg, label) {
  await requireContractCode(provider, leg.router, `${label} router`);

  console.log(`  Router code verified: ${label} (${leg.router})`);

  if (leg.quoter) {
    await requireContractCode(provider, leg.quoter, `${label} quoter`);
    console.log(`  Quoter code verified: ${label} (${leg.quoter})`);
  }
}

function getV3FeeTiers(leg) {
  return (
    leg.v3FeeTiers ||
    (leg.v3Fee !== undefined ? [leg.v3Fee] : [100, 500, 3000, 10000])
  );
}

async function preflightQuoteLeg(provider, leg, tokenIn, amountIn, label) {
  if (leg.kind !== "V3") {
    const amountOut = await quoteLeg(provider, leg, tokenIn, amountIn);

    if (amountOut <= 0n) {
      throw new Error(`${label}: quote returned zero.`);
    }

    return { amountOut, fee: null };
  }

  const failures = [];

  for (const fee of getV3FeeTiers(leg)) {
    try {
      const amountOut = await quoteLeg(
        provider,
        { ...leg, v3Fee: fee },
        tokenIn,
        amountIn
      );

      if (amountOut > 0n) {
        return { amountOut, fee };
      }

      failures.push(`fee ${fee}: zero output`);
    } catch (err) {
      failures.push(`fee ${fee}: ${err.shortMessage || err.message}`);
    }
  }

  throw new Error(
    `${label}: no configured V3 fee tier produced a valid quote. ` +
      failures.join(" | ")
  );
}

async function preflightPair(provider, pair) {
  console.log(`\nPreflight route: ${pair.label}`);

  await checkToken(provider, pair.borrowedToken, `${pair.label} borrowed token`);
  await checkToken(
    provider,
    pair.intermediateToken,
    `${pair.label} intermediate token`
  );

  await checkLegCode(provider, pair.legOut, `${pair.label} first leg`);
  await checkLegCode(provider, pair.legBack, `${pair.label} second leg`);

  const smallestTradeSize = pair.tradeSizes
    .map((size) => ({
      text: String(size),
      value: ethers.parseUnits(String(size), pair.borrowedToken.decimals),
    }))
    .sort((a, b) =>
      a.value < b.value ? -1 : a.value > b.value ? 1 : 0
    )[0];

  console.log(
    `  Testing both quote legs using ${smallestTradeSize.text} ${pair.borrowedToken.symbol}.`
  );

  const firstQuote = await preflightQuoteLeg(
    provider,
    pair.legOut,
    pair.borrowedToken.address,
    smallestTradeSize.value,
    `${pair.label} first leg`
  );

  console.log(
    `  First-leg quote passed: ${ethers.formatUnits(
      firstQuote.amountOut,
      pair.intermediateToken.decimals
    )} ${pair.intermediateToken.symbol}` +
      (firstQuote.fee !== null ? ` (V3 fee ${firstQuote.fee})` : "")
  );

  const secondQuote = await preflightQuoteLeg(
    provider,
    pair.legBack,
    pair.intermediateToken.address,
    firstQuote.amountOut,
    `${pair.label} second leg`
  );

  console.log(
    `  Second-leg quote passed: ${ethers.formatUnits(
      secondQuote.amountOut,
      pair.borrowedToken.decimals
    )} ${pair.borrowedToken.symbol}` +
      (secondQuote.fee !== null ? ` (V3 fee ${secondQuote.fee})` : "")
  );

  console.log(`  Preflight passed: ${pair.label}`);
}

function printConfiguration() {
  console.log("\n========== LOADED CONFIGURATION ==========");

  console.log(`DRY_RUN: ${config.dryRun}`);
  console.log("Pair file: bot/Pairs.json");
  console.log(`Routes: ${config.pairs.length}`);

  for (const pair of config.pairs) {
    console.log(`\nRoute: ${pair.label}`);
    console.log(
      `  Borrow: ${pair.borrowedToken.symbol} (${pair.borrowedToken.address})`
    );
    console.log(
      `  Intermediate: ${pair.intermediateToken.symbol} (${pair.intermediateToken.address})`
    );
    console.log(`  First DEX: ${pair.legOut.kind}`);
    console.log(`  First router: ${pair.legOut.router}`);
    console.log(`  First quoter: ${pair.legOut.quoter || "not applicable"}`);
    console.log(`  Second DEX: ${pair.legBack.kind}`);
    console.log(`  Second router: ${pair.legBack.router}`);
    console.log(`  Second quoter: ${pair.legBack.quoter || "not applicable"}`);
    console.log(`  Trade sizes: ${pair.tradeSizes.join(", ")}`);

    if (pair.legOut.kind === "V3") {
      console.log(
        `  First-leg V3 fee tiers: ${getV3FeeTiers(pair.legOut).join(", ")}`
      );
    }

    if (pair.legBack.kind === "V3") {
      console.log(
        `  Second-leg V3 fee tiers: ${getV3FeeTiers(pair.legBack).join(", ")}`
      );
    }
  }

  console.log("\n=========================================\n");
}

async function main() {
  console.log(
    `flash-arb-bot starting - DRY_RUN=${config.dryRun} - ${new Date().toISOString()}`
  );

  if (!config.dryRun) {
    throw new Error(
      "Safety stop: this validation workflow requires DRY_RUN=true."
    );
  }

  console.log("SIMULATION MODE: no transactions will be submitted.");

  printConfiguration();

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const network = await provider.getNetwork();

  console.log(`Connected chain ID: ${network.chainId}`);

  if (network.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `Wrong chain. Expected Arbitrum Sepolia (421614), got ${network.chainId}.`
    );
  }

  console.log("\n========== ON-CHAIN PREFLIGHT ==========");

  const ethUsdPrice = await getEthUsdPrice(provider);

  if (!Number.isFinite(ethUsdPrice) || ethUsdPrice <= 0) {
    throw new Error("Chainlink returned an invalid ETH/USD price.");
  }

  console.log(`Sepolia Chainlink ETH/USD verified: $${ethUsdPrice.toFixed(2)}`);

  for (const pair of config.pairs) {
    await preflightPair(provider, pair);
  }

  console.log("\n========== PREFLIGHT PASSED ==========\n");

  const feeData = await provider.getFeeData();
  const gasPriceWei = feeData.gasPrice ?? feeData.maxFeePerGas ?? 0n;

  if (gasPriceWei <= 0n) {
    throw new Error("Could not obtain a valid gas price from Arbitrum Sepolia.");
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

        if (outcome.submitted) {
          submitted += 1;
        }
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
    console.error("flash-arb-bot failed:", err.stack || err);
    process.exit(1);
  });
