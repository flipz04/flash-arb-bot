
const { ethers } = require("ethers");
const config = require("./config");
const { scanPairs, checkMainnetExecutor } = require("./scanner");
const { quoteLeg } = require("./prices");
const { maybeExecute } = require("./executor");
const { ERC20_ABI } = require("./abis");
const { simulateWhileFresh } = require("./freshness");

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
  console.log(`Minimum net profit: $${config.minProfitUsd}`);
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

  if (config.chainId === 421614n) printConfiguration();

  const mainnet = config.chainId === 42161n;
  const provider = new ethers.JsonRpcProvider(config.rpcUrl, undefined,
    mainnet ? { cacheTimeout: -1, staticNetwork: true } : {});
  const network = await provider.getNetwork();

  console.log(`Connected chain ID: ${network.chainId}`);

  if (network.chainId !== config.chainId) {
    throw new Error(
      `Wrong chain. Expected Arbitrum chain ${config.chainId}, got ${network.chainId}.`
    );
  }

  if (config.chainId === 421614n) {
    for (const pair of config.pairs) await preflightPair(provider, pair);
  }
  if (!config.contractAddress) {
    console.log("Executor address missing. Scan will report quotes without net-profit qualification.");
  } else if (mainnet) {
    await checkMainnetExecutor(provider, config.contractAddress);
  }

  let scanned = 0;
  let opportunities = 0;
  let freshSimulations = 0;
  let submitted = 0;

  const quoted = mainnet ? await provider.getBlock("latest") : null;
  if (mainnet && !quoted?.hash) throw new Error("Latest Arbitrum One header unavailable.");
  const results = await scanPairs({
    provider, pairs: config.pairs, config, quoteBlockNumber: quoted?.number, quoteBlockTimestamp: quoted?.timestamp,
  });
  let quoteErrors = 0;
  let stale = false;
  for (const result of results) {
    const { pair } = result;
    scanned += 1;

    const feeLabel =
      ` [out ${result.legOutFee ?? "-"} / back ${result.legBackFee ?? "-"}]`;

    if (result.error) {
      quoteErrors += 1;
      if (quoteErrors > 20) continue;
      console.log(
        `  ${pair.label} · ${result.tradeSizeHuman} ${pair.borrowedToken.symbol}${feeLabel}: ERROR - ${result.error}`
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
        : `net $${result.netPnlUsd}`;

    const premium = ethers.formatUnits(result.premium, pair.borrowedToken.decimals);
    const gas = result.gasCosts
      ? `L2 gas $${result.gasCosts.l2ExecutionCostUsd.toFixed(4)}, L1 data $${result.gasCosts.l1DataCostUsd.toFixed(4)}; `
      : "";

    console.log(
      `  ${pair.label} · ${result.tradeSizeHuman} ${pair.borrowedToken.symbol}${feeLabel}: ` +
        `gross ${gross} ${pair.borrowedToken.symbol} after premium ${premium}; ${gas}${net}` +
        (result.isOpportunity ? " -> POSITIVE PINNED ESTIMATE" : "")
    );

    if (result.isOpportunity) {
      opportunities += 1;

      if (stale) continue;
      const simulate = () => maybeExecute({ opportunity: result, provider, config });
      let outcome;
      if (quoted) {
        const checked = await simulateWhileFresh({ provider, quoted, simulate });
        if (!checked.fresh) {
          stale = true;
          console.log(`  [STALE] Block ${quoted.number} lost freshness. Skipping further simulations for this scan.`);
          continue;
        }
        outcome = checked.outcome;
        if (outcome.simulationPassed) freshSimulations++;
      } else {
        outcome = await simulate();
      }

      if (outcome.submitted) {
        submitted += 1;
      }
    }
  }

  console.log(
    `\nDone: ${scanned} quote attempts, ${opportunities} positive pinned estimates, ${quoteErrors} errors, ` +
      `${submitted} transaction submissions.`
  );
  if (mainnet) console.log(`Fresh mainnet simulations passed: ${freshSimulations}.`);
  await provider.destroy();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("flash-arb-bot failed:", err.stack || err);
    process.exit(1);
  });
