const fs = require("fs");
const { ethers } = require("ethers");
const config = require("./config");
const { getEthUsdPrice, scanPair } = require("./scanner");
const { maybeExecute } = require("./executor");

const EXPECTED_CHAIN_ID = 421614n;
const TEST_DURATION_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 8000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!config.dryRun) {
    throw new Error("Safety stop: paper trading requires DRY_RUN=true.");
  }

  if (!config.contractAddress || !ethers.isAddress(config.contractAddress)) {
    throw new Error("A valid CONTRACT_ADDRESS is required for full simulation.");
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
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
    estimatedNetPnlUsd: 0,
    transactionsSubmitted: 0,
    trades: [],
    fatalError: null,
  };

  try {
    const network = await provider.getNetwork();

    console.log(`Connected chain ID: ${network.chainId}`);

    if (network.chainId !== EXPECTED_CHAIN_ID) {
      throw new Error(
        `Wrong network. Expected 421614, got ${network.chainId}.`
      );
    }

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

      const ethUsdPrice = await getEthUsdPrice(provider);
      const resultsByBlock = new Map();

      for (const pair of config.pairs) {
        try {
          const results = await scanPair({
            provider,
            pair,
            config,
            ethUsdPrice,
          });

          summary.quoteAttempts += results.length;

          for (const result of results) {
            if (result.error) {
              summary.quoteErrors += 1;
              continue;
            }

            const block = String(result.quoteBlockNumber);

            if (!resultsByBlock.has(block)) {
              resultsByBlock.set(block, []);
            }

            resultsByBlock.get(block).push(result);
          }
        } catch (error) {
          summary.quoteErrors += 1;
          console.error(
            `Route scan failed (${pair.label}):`,
            error.shortMessage || error.message
          );
        }
      }

      for (const [block, results] of resultsByBlock) {
        if (processedBlocks.has(block)) continue;

        processedBlocks.add(block);
        summary.uniqueBlocksProcessed += 1;

        const candidates = results
          .filter(
            (result) =>
              result.isOpportunity &&
              result.netProfitUsd !== null &&
              result.netProfitUsd > 0
          )
          .sort((a, b) => b.netProfitUsd - a.netProfitUsd);

        summary.positiveNetCandidates += candidates.length;

        if (candidates.length === 0) continue;

        // Only simulate the best candidate in each block.
        // This avoids counting competing routes as simultaneous trades.
        const opportunity = candidates[0];
        summary.skippedCandidates += candidates.length - 1;

        console.log(
          `\nPaper trade candidate: ${opportunity.pair.label}`
        );
        console.log(`Block: ${block}`);
        console.log(`Trade size: ${opportunity.tradeSizeHuman} WETH`);
        console.log(
          `Estimated net profit: $${opportunity.netProfitUsd.toFixed(4)}`
        );

        try {
          const outcome = await maybeExecute({
            opportunity,
            provider,
            config,
          });

          if (outcome.simulated && outcome.simulationPassed) {
            summary.simulatedTradesPassed += 1;
            summary.estimatedNetPnlUsd += opportunity.netProfitUsd;

            summary.trades.push({
              block: Number(block),
              route: opportunity.pair.label,
              tradeSize: opportunity.tradeSizeHuman,
              estimatedGrossProfitUsd: opportunity.grossProfitUsd,
              estimatedGasCostUsd: opportunity.gasCostUsd,
              estimatedNetProfitUsd: opportunity.netProfitUsd,
              result: "SIMULATION_PASSED",
            });
          } else {
            summary.simulationFailures += 1;

            summary.trades.push({
              block: Number(block),
              route: opportunity.pair.label,
              tradeSize: opportunity.tradeSizeHuman,
              estimatedNetProfitUsd: opportunity.netProfitUsd,
              result: "SIMULATION_FAILED",
              error: outcome.error || "Simulation did not pass.",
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
    summary.estimatedNetPnlUsd = Number(
      summary.estimatedNetPnlUsd.toFixed(6)
    );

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
      `Estimated cumulative net P/L: $${summary.estimatedNetPnlUsd.toFixed(6)}`
    );
    console.log("Transactions submitted: 0");
    console.log("Summary saved: paper-trading-summary.json");

    await provider.destroy();
  }
}

main().catch((error) => {
  console.error("Paper-trading test failed:", error.stack || error);
  process.exitCode = 1;
});
