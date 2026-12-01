
const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI } = require("./abis");

const BPS_DENOMINATOR = 10000n;
const DEX_KIND = { V2: 0, V3: 1, ALGEBRA: 2 };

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

async function maybeExecute({ opportunity, provider, config }) {
  const { pair, amountIn, intermediateOut, finalOut, grossProfit } = opportunity;

  if (config.dryRun) {
    const netProfit =
      opportunity.netProfitUsd == null
        ? ""
        : ` (~$${opportunity.netProfitUsd.toFixed(2)} net of gas)`;

    console.log(
      `  [SIMULATED] would flash-borrow ${ethers.formatUnits(
        amountIn,
        pair.borrowedToken.decimals
      )} ${pair.borrowedToken.symbol}, expected profit ${ethers.formatUnits(
        grossProfit,
        pair.borrowedToken.decimals
      )} ${pair.borrowedToken.symbol}${netProfit}`
    );

    return { submitted: false, confirmed: false };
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

  const params = {
    leg1: buildLeg(pair.legOut, intermediateOut, config.slippageBps),
    leg2: buildLeg(pair.legBack, finalOut, config.slippageBps),
    minProfit:
      (grossProfit * config.minProfitBufferBps) / BPS_DENOMINATOR,
    deadline: Math.floor(Date.now() / 1000) + 300,
  };

  // A failure here means no transaction was successfully returned by the signer.
  let tx;

  try {
    tx = await contract.startArbitrage(
      pair.borrowedToken.address,
      amountIn,
      params
    );
  } catch (err) {
    const message = err.shortMessage || err.message;

    console.error(`  [NOT SUBMITTED] ${message}`);

    return {
      submitted: false,
      confirmed: false,
      error: message,
    };
  }

  console.log(`  [SUBMITTED] tx ${tx.hash}`);

  // Once a transaction hash exists, it was submitted.
  // A receipt failure must not be confused with a submission failure.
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
    const message = err.shortMessage || err.message;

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
