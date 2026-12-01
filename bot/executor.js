const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");

const BPS_DENOMINATOR = 10000n;
const DEX_KIND = { V2: 0, V3: 1, ALGEBRA: 2 };

const SIMULATION_ABI = [
  ...FLASH_ARB_EXECUTOR_ABI,
  "function owner() view returns (address)",
];

function withSlippage(amount, slippageBps) {
  if (slippageBps < 0n || slippageBps > BPS_DENOMINATOR) {
    throw new Error("Invalid slippage setting.");
  }

  return (amount * (BPS_DENOMINATOR - slippageBps)) / BPS_DENOMINATOR;
}

function buildLeg(leg, quotedOut, slippageBps) {
  const kind = DEX_KIND[leg.kind];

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

function getErrorMessage(err) {
  return (
    err.reason ||
    err.shortMessage ||
    err.info?.error?.message ||
    err.message ||
    String(err)
  );
}

function buildParams(opportunity, config) {
  const { pair, intermediateOut, finalOut, grossProfit } = opportunity;

  return {
    leg1: buildLeg(pair.legOut, intermediateOut, config.slippageBps),
    leg2: buildLeg(pair.legBack, finalOut, config.slippageBps),
    minProfit:
      (grossProfit * config.minProfitBufferBps) / BPS_DENOMINATOR,
    deadline: Math.floor(Date.now() / 1000) + 300,
  };
}

async function simulateArbitrage({ opportunity, provider, config, params }) {
  const { pair, amountIn } = opportunity;

  if (!config.contractAddress) {
    console.log("  [SIMULATION SKIPPED] CONTRACT_ADDRESS is missing.");
    return {
      submitted: false,
      confirmed: false,
      simulated: false,
      error: "CONTRACT_ADDRESS is missing.",
    };
  }

  const contract = new ethers.Contract(
    config.contractAddress,
    SIMULATION_ABI,
    provider
  );

  try {
    const owner = await contract.owner();

    // Simulate the complete transaction through eth_call.
    // No transaction is broadcast and no blockchain state is saved.
    await contract.startArbitrage.staticCall(
      pair.borrowedToken.address,
      amountIn,
      params,
      { from: owner }
    );

    console.log(
      "  [FULL SIMULATION PASSED] Aave flash loan, both swaps, repayment, and profit check succeeded."
    );

    let gasEstimate = null;

    try {
      gasEstimate = await contract.startArbitrage.estimateGas(
        pair.borrowedToken.address,
        amountIn,
        params,
        { from: owner }
      );

      console.log(`  [SIMULATED GAS] ${gasEstimate.toString()} units`);
    } catch (err) {
      console.log(
        `  [GAS ESTIMATE UNAVAILABLE] ${getErrorMessage(err)}`
      );
    }

    return {
      submitted: false,
      confirmed: false,
      simulated: true,
      simulationPassed: true,
      gasEstimate,
    };
  } catch (err) {
    const message = getErrorMessage(err);
    console.error(`  [FULL SIMULATION FAILED] ${message}`);

    return {
      submitted: false,
      confirmed: false,
      simulated: true,
      simulationPassed: false,
      error: message,
    };
  }
}

async function maybeExecute({ opportunity, provider, config }) {
  const { pair, amountIn, grossProfit } = opportunity;
  const params = buildParams(opportunity, config);

  if (config.dryRun) {
    const netProfit =
      opportunity.netProfitUsd == null
        ? ""
        : ` (~$${opportunity.netProfitUsd.toFixed(2)} estimated net of gas)`;

    console.log(
      `  [DRY RUN] testing ${ethers.formatUnits(
        amountIn,
        pair.borrowedToken.decimals
      )} ${pair.borrowedToken.symbol}; quoted gross profit ${ethers.formatUnits(
        grossProfit,
        pair.borrowedToken.decimals
      )} ${pair.borrowedToken.symbol}${netProfit}`
    );

    return simulateArbitrage({ opportunity, provider, config, params });
  }

  if (!config.privateKey || !config.contractAddress) {
    console.log(
      "  [SKIPPED] PRIVATE_KEY or CONTRACT_ADDRESS is missing."
    );

    return { submitted: false, confirmed: false };
  }

  const wallet = new ethers.Wallet(config.privateKey, provider);
  const contract = new ethers.Contract(
    config.contractAddress,
    FLASH_ARB_EXECUTOR_ABI,
    wallet
  );

  let tx;

  try {
    tx = await contract.startArbitrage(
      pair.borrowedToken.address,
      amountIn,
      params
    );
  } catch (err) {
    const message = getErrorMessage(err);
    console.error(`  [NOT SUBMITTED] ${message}`);

    return {
      submitted: false,
      confirmed: false,
      error: message,
    };
  }

  console.log(`  [SUBMITTED] tx ${tx.hash}`);

  try {
    const receipt = await tx.wait();

    if (receipt.status !== 1) {
      console.error(`  [REVERTED] tx ${tx.hash}`);

      return {
        submitted: true,
        confirmed: false,
        reverted: true,
        txHash: tx.hash,
        receipt,
      };
    }

    console.log(`  [CONFIRMED] block ${receipt.blockNumber}`);

    return {
      submitted: true,
      confirmed: true,
      reverted: false,
      txHash: tx.hash,
      receipt,
    };
  } catch (err) {
    const message = getErrorMessage(err);
    console.error(`  [UNCONFIRMED] tx ${tx.hash}: ${message}`);

    return {
      submitted: true,
      confirmed: false,
      txHash: tx.hash,
      error: message,
    };
  }
}

module.exports = { maybeExecute };
