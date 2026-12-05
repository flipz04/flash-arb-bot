const fs = require("fs");
const { ethers } = require("ethers");
const config = require("./config");
const { scanPairs, checkMainnetExecutor } = require("./scanner");
const { maybeExecute } = require("./executor");
const { matchesHead, recentMainnetHeader, simulateWhileFresh } = require("./freshness");

const TEST_DURATION_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 8000;
const PNL_DECIMALS = 36 + 18 + 12;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!config.dryRun) {
    throw new Error("Safety stop: paper trading requires DRY_RUN=true.");
  }

  if (!config.contractAddress || !ethers.isAddress(config.contractAddress)) {
    throw new Error("A valid CONTRACT_ADDRESS is required for full simulation.");
  }

  const mainnet = config.chainId === 42161n;
  const provider = new ethers.JsonRpcProvider(config.rpcUrl, undefined, mainnet ? { cacheTimeout: -1 } : {});
  const summary = {
    mode: "PAPER_TRADING_ONLY",
    durationRequestedSeconds: 300,
    startedAt: null,
    endedAt: null,
    scanCycles: 0,
    quoteAttempts: 0,
    quoteErrors: 0,
    uniqueBlocksProcessed: 0,
    positiveNetCandidates: 0,
    simulatedTradesPassed: 0,
    simulationFailures: 0,
    skippedCandidates: 0,
    estimatedNetPnlUsd: "0",
    realizedPnlUsd: "0",
    realizedFailedFeesUsd: "0",
    transactionsSubmitted: 0,
    trades: [],
    fatalError: null,
  };
  let sumOfSuccessfulPaperEstimates = 0n;

  try {
    const network = await provider.getNetwork();

    console.log(`Connected chain ID: ${network.chainId}`);

    if (network.chainId !== config.chainId) {
      throw new Error(
        `Wrong network. Expected ${config.chainId}, got ${network.chainId}.`
      );
    }
    if (mainnet) await checkMainnetExecutor(provider, config.contractAddress);

    console.log("PAPER TRADING ONLY — no transactions will be submitted.");
    console.log("Test duration: five minutes.");
    console.log(`Minimum net profit: $${config.minProfitUsd}`);

    const processedBlocks = new Set();
    const start = Date.now();
    const end = start + TEST_DURATION_MS;

    summary.startedAt = new Date(start).toISOString();

    while (Date.now() < end) {
      summary.scanCycles += 1;
      console.log(`\n--- Scan cycle ${summary.scanCycles} ---`);

      try {
        const quoted = mainnet ? await provider.getBlock("latest") : null;
        if (mainnet && !quoted?.hash) throw new Error("Latest Arbitrum One header unavailable.");
        const quoteBlockNumber = quoted?.number ?? await provider.getBlockNumber();
        if (processedBlocks.has(quoteBlockNumber)) {
          await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, end - Date.now())));
          continue;
        }

        const results = await scanPairs({
          provider, pairs: config.pairs, config, quoteBlockNumber, quoteBlockTimestamp: quoted?.timestamp,
        });
        processedBlocks.add(quoteBlockNumber);
        summary.uniqueBlocksProcessed += 1;
        summary.quoteAttempts += results.length;
        summary.quoteErrors += results.filter((result) => result.error).length;

        const fresh = !quoted || (matchesHead(quoted, await provider.getBlock("latest")) && recentMainnetHeader(quoted));
        const candidates = fresh ? results.filter((result) => result.isOpportunity) : [];

        summary.positiveNetCandidates += candidates.length;

        if (candidates.length > 0) {

          // Only simulate the best candidate in each block.
          // This avoids counting competing routes as simultaneous trades.
          const opportunity = candidates[0];
          summary.skippedCandidates += candidates.length - 1;

          console.log(
            `\nPaper trade candidate: ${opportunity.pair.label}`
          );
          console.log(`Block: ${quoteBlockNumber}`);
          console.log(`Trade size: ${opportunity.tradeSizeHuman} ${opportunity.pair.borrowedToken.symbol}`);
          console.log(
            `Estimated net profit: $${opportunity.netPnlUsd}`
          );

          try {
            const simulate = () => maybeExecute({ opportunity, provider, config });
            const checked = quoted ? await simulateWhileFresh({ provider, quoted, simulate })
              : { fresh: true, outcome: await simulate() };
            const outcome = checked.outcome ?? {};

            if (checked.fresh && outcome.simulated && outcome.simulationPassed) {
              summary.simulatedTradesPassed += 1;
              sumOfSuccessfulPaperEstimates += ethers.parseUnits(opportunity.netPnlUsd, PNL_DECIMALS);

              summary.trades.push({
                block: quoteBlockNumber,
                route: opportunity.pair.label,
                tradeSize: opportunity.tradeSizeHuman,
                estimatedGrossProfitUsd: opportunity.grossProfitUsd,
                estimatedGasCostUsd: opportunity.gasCostUsd,
                estimatedL2ExecutionCostUsd: opportunity.gasCosts.l2ExecutionCostUsd,
                estimatedL1DataCostUsd: opportunity.gasCosts.l1DataCostUsd,
                flashLoanPremium: ethers.formatUnits(
                  opportunity.premium, opportunity.pair.borrowedToken.decimals
                ),
                estimatedNetProfitUsd: opportunity.netPnlUsd,
                result: "SIMULATION_PASSED",
              });
            } else {
              summary.simulationFailures += 1;

              summary.trades.push({
                block: quoteBlockNumber,
                route: opportunity.pair.label,
                tradeSize: opportunity.tradeSizeHuman,
                estimatedNetProfitUsd: opportunity.netPnlUsd,
                result: "SIMULATION_FAILED",
                error: checked.fresh ? outcome.error || "Simulation did not pass." : "Quote lost freshness.",
              });
            }
          } catch (error) {
            summary.simulationFailures += 1;
            console.error(
              "Paper trade simulation error:",
              error.shortMessage || error.message
            );
          }
        }
      } catch (error) {
        summary.quoteErrors += 1;
        console.error("Block scan failed:", error.shortMessage || error.message);
      }

      const remaining = end - Date.now();

      if (remaining > 0) {
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    }
  } catch (error) {
    summary.fatalError = error.stack || error.message;
    throw error;
  } finally {
    summary.endedAt = new Date().toISOString();
    summary.estimatedNetPnlUsd = ethers.formatUnits(sumOfSuccessfulPaperEstimates, PNL_DECIMALS);

    fs.writeFileSync(
      "paper-trading-summary.json",
      JSON.stringify(summary, null, 2)
    );

    console.log("\n========== FIVE-MINUTE PAPER TEST ==========");
    console.log(`Scan cycles: ${summary.scanCycles}`);
    console.log(`Quote attempts: ${summary.quoteAttempts}`);
    console.log(`Quote errors: ${summary.quoteErrors}`);
    console.log(`Unique blocks: ${summary.uniqueBlocksProcessed}`);
    console.log(`Positive-net candidates: ${summary.positiveNetCandidates}`);
    console.log(`Simulations passed: ${summary.simulatedTradesPassed}`);
    console.log(`Simulations failed: ${summary.simulationFailures}`);
    console.log(
      `Sum of successful paper estimates: $${summary.estimatedNetPnlUsd}`
    );
    console.log(`Realized net P/L: $${summary.realizedPnlUsd}`);
    console.log("Transactions submitted: 0");
    console.log("Summary saved: paper-trading-summary.json");

    await provider.destroy();
  }
}

main().catch((error) => {
  console.error("Paper-trading test failed:", error.stack || error);
  process.exitCode = 1;
});
