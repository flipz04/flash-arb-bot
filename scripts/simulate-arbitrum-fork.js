
const hre = require("hardhat");
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("../bot/prices");

const ADDRESSES = {
  aaveProvider: "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb",
  aavePool: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
  weth: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  arb: "0x912ce59144191c1204e64559fe8253a0e49e6548",
  camelotQuoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
  camelotRouter: "0x1F721E2E82F6676FCE4eA07A5958cF098D339e18",
  uniswapQuoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
  uniswapRouter: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
};

const SIZES = ["0.00025"];
const V3_FEES = [100, 500, 3000, 10000];

const SLIPPAGE_BPS = 50n;
const BPS_DENOMINATOR = 10000n;

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

function describeError(error) {
  return (
    error?.shortMessage ||
    error?.reason ||
    error?.info?.error?.message ||
    error?.message ||
    String(error)
  );
}

function minimumAfterSlippage(amountOut) {
  return (
    amountOut * (BPS_DENOMINATOR - SLIPPAGE_BPS)
  ) / BPS_DENOMINATOR;
}

async function main() {
  console.log("========== ARBITRUM ARB FORK SIMULATION ==========");
  console.log("Mode: LOCAL FORK ONLY");
  console.log("Route: WETH -> ARB -> WETH");
  console.log("DEX path: Camelot Algebra -> Uniswap V3");
  console.log("No mainnet transactions will be submitted.");

  if (process.env.FORK_ARBITRUM !== "true") {
    throw new Error("FORK_ARBITRUM must be set to true.");
  }

  if (!process.env.ARBITRUM_RPC_URL) {
    throw new Error("ARBITRUM_RPC_URL is required for the local fork.");
  }

  const provider = hre.ethers.provider;
  const network = await provider.getNetwork();

  if (network.chainId !== 42161n) {
    throw new Error(`Expected fork chain 42161, got ${network.chainId}`);
  }

  await provider.send("hardhat_mine", ["0x1"]);
  console.log("Mined one local fork block.");

  const [owner] = await hre.ethers.getSigners();

  if (!owner) {
    throw new Error("Hardhat did not provide a local simulation signer.");
  }

  const blockNumber = await provider.getBlockNumber();
  const forkBlock = await provider.getBlock(blockNumber);

  if (!forkBlock) {
    throw new Error(`Could not load fork block ${blockNumber}.`);
  }

  console.log("Fork chain:", network.chainId.toString());
  console.log("Fork block:", blockNumber);
  console.log("Local simulation account:", owner.address);

  const aave = new ethers.Contract(
    ADDRESSES.aavePool,
    AAVE_ABI,
    provider
  );

  const premiumBps = await aave.FLASHLOAN_PREMIUM_TOTAL();

  console.log(
    "Aave flash-loan premium:",
    premiumBps.toString(),
    "bps"
  );

  const candidates = [];
  let successfulQuotes = 0;

  for (const sizeText of SIZES) {
    const amountIn = ethers.parseEther(sizeText);
    let intermediateOut;

    try {
      intermediateOut = await quoteAlgebra(
        provider,
        ADDRESSES.camelotQuoter,
        ADDRESSES.weth,
        ADDRESSES.arb,
        amountIn,
        blockNumber
      );

      console.log(
        `Camelot quote for ${sizeText} WETH:`,
        ethers.formatUnits(intermediateOut, 18),
        "ARB"
      );
    } catch (error) {
      console.log(
        `Camelot quote failed for ${sizeText} WETH:`,
        describeError(error)
      );
      continue;
    }

    for (const fee of V3_FEES) {
      try {
        const finalOut = await quoteV3(
          provider,
          ADDRESSES.uniswapQuoter,
          ADDRESSES.arb,
          ADDRESSES.weth,
          fee,
          intermediateOut,
          blockNumber
        );

        const premium =
          (amountIn * premiumBps) / BPS_DENOMINATOR;

        const surplus = finalOut - amountIn - premium;

        candidates.push({
          amountIn,
          sizeText,
          intermediateOut,
          finalOut,
          premium,
          surplus,
          fee,
        });

        successfulQuotes++;
      } catch (error) {
        console.log(
          `Uniswap quote failed at fee ${fee}:`,
          describeError(error)
        );
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error("No Camelot-to-Uniswap ARB quotes completed.");
  }

  candidates.sort((a, b) =>
    a.surplus > b.surplus
      ? -1
      : a.surplus < b.surplus
        ? 1
        : 0
  );

  const best = candidates[0];

  console.log("\n========== BEST ARB ROUTE ==========");
  console.log("Successful route quotes:", successfulQuotes);
  console.log("Route: Camelot Algebra -> Uniswap V3");
  console.log("Borrow amount:", best.sizeText, "WETH");
  console.log(
    "ARB received:",
    ethers.formatUnits(best.intermediateOut, 18)
  );
  console.log("Uniswap fee tier:", best.fee);
  console.log(
    "Expected WETH returned:",
    ethers.formatEther(best.finalOut)
  );
  console.log(
    "Aave premium:",
    ethers.formatEther(best.premium),
    "WETH"
  );
  console.log(
    "Surplus before gas:",
    ethers.formatEther(best.surplus),
    "WETH"
  );

  // Do not deploy or simulate a flash loan if the quote
  // cannot repay the borrowed amount plus Aave's premium.
  if (best.surplus <= 0n) {
    console.log("\n========== ROUTE REJECTED ==========");
    console.log("Result: NOT PROFITABLE");
    console.log("Reason: Return does not cover principal and Aave premium.");
    console.log("Executor deployment skipped.");
    console.log("Flash-loan simulation skipped.");
    console.log("Workflow completed normally.");
    console.log("\nNo transaction was sent to Arbitrum mainnet.");
    return;
  }

  console.log("\nRoute is positive before gas.");
  console.log("Proceeding with local flash-loan simulation.");

  const factory = await hre.ethers.getContractFactory(
    "FlashArbExecutor",
    owner
  );

  const executor = await factory.deploy(
    ADDRESSES.aaveProvider,
    owner.address
  );

  await executor.waitForDeployment();

  console.log(
    "\nLocal executor deployed:",
    await executor.getAddress()
  );

  const params = {
    leg1: {
      kind: 2,
      router: ADDRESSES.camelotRouter,
      tokenOut: ADDRESSES.arb,
      v3Fee: 0,
      minAmountOut: minimumAfterSlippage(best.intermediateOut),
    },

    leg2: {
      kind: 1,
      router: ADDRESSES.uniswapRouter,
      tokenOut: ADDRESSES.weth,
      v3Fee: best.fee,
      minAmountOut: minimumAfterSlippage(best.finalOut),
    },

    minProfit: 0n,
    deadline: BigInt(forkBlock.timestamp + 3600),
  };

  console.log("\n========== FULL FLASH-LOAN SIMULATION ==========");
  console.log(
    "Minimum swap-output tolerance:",
    Number(SLIPPAGE_BPS) / 100,
    "%"
  );

  try {
    const gasEstimate =
      await executor.startArbitrage.estimateGas(
        ADDRESSES.weth,
        best.amountIn,
        params
      );

    console.log("Full route simulation: SUCCESS");
    console.log("Estimated gas units:", gasEstimate.toString());
    console.log(
      "Estimate includes the Aave flash loan and both swaps."
    );
  } catch (error) {
    const reason = describeError(error);

    console.error("Full route simulation: REVERTED");
    console.error("Reason:", reason);

    throw new Error(
      `Full flash-loan simulation reverted: ${reason}`
    );
  }

  console.log("\nNo transaction was sent to Arbitrum mainnet.");
  console.log("All simulated state changes remained on the local fork.");
}

main().catch((error) => {
  console.error("Fork simulation failed:", describeError(error));
  process.exitCode = 1;
});
