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

const NODE_INTERFACE =
  "0x00000000000000000000000000000000000000C8";

const NODE_INTERFACE_ABI = [
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
];

const SIZES = ["0.00025"];
const V3_FEES = [100, 500, 3000, 10000];

const SLIPPAGE_BPS = 50n;
const BPS_DENOMINATOR = 10000n;

// Estimation buffers: 20% for L2 execution, 10% for L1 posting.
const L2_GAS_BUFFER_BPS = 2000n;
const L1_GAS_BUFFER_BPS = 1000n;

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

function applyBuffer(value, bufferBps) {
  return (
    value * (BPS_DENOMINATOR + bufferBps) +
    BPS_DENOMINATOR - 1n
  ) / BPS_DENOMINATOR;
}

function minimumAfterSlippage(amountOut) {
  return (
    amountOut * (BPS_DENOMINATOR - SLIPPAGE_BPS)
  ) / BPS_DENOMINATOR;
}

function buildParams(best, forkBlock) {
  return {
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
}

async function estimateL1Component({
  mainnetProvider,
  executorAddress,
  ownerAddress,
  calldata,
}) {
  const nodeInterface = new ethers.Contract(
    NODE_INTERFACE,
    NODE_INTERFACE_ABI,
    mainnetProvider
  );

  // This estimates only the L1 posting component.
  // Unlike gasEstimateComponents, it can work even if
  // execution of the transaction would revert.
  const result =
    await nodeInterface.gasEstimateL1Component.staticCall(
      executorAddress,
      false,
      calldata,
      {
        from: ownerAddress,
      }
    );

  const gasEstimateForL1 = result[0];
  const baseFee = result[1];
  const l1BaseFeeEstimate = result[2];

  if (baseFee <= 0n) {
    throw new Error("Arbitrum returned an invalid L2 base fee.");
  }

  return {
    gasEstimateForL1,
    baseFee,
    l1BaseFeeEstimate,
  };
}

function calculateGasCost({
  l2GasEstimate,
  l1GasEstimate,
  baseFee,
}) {
  const bufferedL2Gas = applyBuffer(
    l2GasEstimate,
    L2_GAS_BUFFER_BPS
  );

  const bufferedL1Gas = applyBuffer(
    l1GasEstimate,
    L1_GAS_BUFFER_BPS
  );

  const totalGas = bufferedL2Gas + bufferedL1Gas;
  const l2CostWei = bufferedL2Gas * baseFee;
  const l1CostWei = bufferedL1Gas * baseFee;

  return {
    bufferedL2Gas,
    bufferedL1Gas,
    totalGas,
    l2CostWei,
    l1CostWei,
    totalCostWei: l2CostWei + l1CostWei,
  };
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
    throw new Error("ARBITRUM_RPC_URL is required.");
  }

  const provider = hre.ethers.provider;
  const network = await provider.getNetwork();

  if (network.chainId !== 42161n) {
    throw new Error(
      `Expected fork chain 42161, got ${network.chainId}`
    );
  }

  // Separate real Arbitrum RPC for NodeInterface.
  // Hardhat's local fork does not provide Arbitrum's virtual
  // NodeInterface at address 0xC8.
  const mainnetProvider = new ethers.JsonRpcProvider(
    process.env.ARBITRUM_RPC_URL
  );

  const mainnetNetwork = await mainnetProvider.getNetwork();

  if (mainnetNetwork.chainId !== 42161n) {
    throw new Error(
      `NodeInterface RPC is not Arbitrum One: ${mainnetNetwork.chainId}`
    );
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

  // Deploy only to the local fork. This creates a real destination
  // address for the calldata estimate; it does not deploy on mainnet.
  const factory = await hre.ethers.getContractFactory(
    "FlashArbExecutor",
    owner
  );

  const executor = await factory.deploy(
    ADDRESSES.aaveProvider,
    owner.address
  );

  await executor.waitForDeployment();

  const executorAddress = await executor.getAddress();

  console.log("\nLocal executor deployed:", executorAddress);

  const params = buildParams(best, forkBlock);

  // First estimate the L1 posting cost using calldata with minProfit=0.
  let calldata = factory.interface.encodeFunctionData(
    "startArbitrage",
    [ADDRESSES.weth, best.amountIn, params]
  );

  const initialL1 = await estimateL1Component({
    mainnetProvider,
    executorAddress,
    ownerAddress: owner.address,
    calldata,
  });

  const initialBufferedL1 = applyBuffer(
    initialL1.gasEstimateForL1,
    L1_GAS_BUFFER_BPS
  );

  const initialL1CostWei =
    initialBufferedL1 * initialL1.baseFee;

  console.log("\n========== ARBITRUM L1 FEE ESTIMATE ==========");
  console.log(
    "Estimated L1 posting gas:",
    initialL1.gasEstimateForL1.toString()
  );
  console.log(
    "Buffered L1 posting gas:",
    initialBufferedL1.toString()
  );
  console.log(
    "L2 base fee:",
    ethers.formatUnits(initialL1.baseFee, "gwei"),
    "gwei"
  );
  console.log(
    "Estimated L1 posting cost:",
    ethers.formatEther(initialL1CostWei),
    "ETH"
  );

  // If the route already loses before gas, there is no point
  // estimating its execution gas.
  if (best.surplus <= 0n) {
    console.log("\n========== ROUTE REJECTED ==========");
    console.log("Result: NOT PROFITABLE");
    console.log("The route loses before transaction fees.");
    console.log(
      "L1 posting cost is shown for reference only."
    );
    console.log("L2 execution gas estimate skipped.");
    console.log("Flash-loan simulation skipped.");
    console.log("\nNo transaction was sent to Arbitrum mainnet.");
    return;
  }

  console.log("\n========== L2 EXECUTION GAS ESTIMATE ==========");

  let l2GasEstimate;

  try {
    l2GasEstimate =
      await executor.startArbitrage.estimateGas(
        ADDRESSES.weth,
        best.amountIn,
        params
      );
  } catch (error) {
    const reason = describeError(error);

    console.log("Local execution estimate reverted:", reason);

    if (reason.includes("NOT_PROFITABLE")) {
      console.log("Result: NOT PROFITABLE");
      console.log("Flash-loan simulation skipped.");
      console.log("\nNo transaction was sent to Arbitrum mainnet.");
      return;
    }

    throw new Error(
      `Unexpected local execution estimation failure: ${reason}`
    );
  }

  console.log("Estimated L2 execution gas:", l2GasEstimate.toString());

  // Combine local-fork L2 execution gas with the real Arbitrum
  // NodeInterface L1 posting component.
  let gasCost = calculateGasCost({
    l2GasEstimate,
    l1GasEstimate: initialL1.gasEstimateForL1,
    baseFee: initialL1.baseFee,
  });

  // Set the executor's minimum profit to the estimated total fee.
  // This prevents a future execution from accepting a trade that
  // only repays Aave but fails to cover its transaction cost.
  params.minProfit = gasCost.totalCostWei;

  // Re-estimate the L1 component because minProfit changes calldata.
  calldata = factory.interface.encodeFunctionData(
    "startArbitrage",
    [ADDRESSES.weth, best.amountIn, params]
  );

  const finalL1 = await estimateL1Component({
    mainnetProvider,
    executorAddress,
    ownerAddress: owner.address,
    calldata,
  });

  // Use the larger L1 estimate from both calldata versions.
  const conservativeL1Gas =
    finalL1.gasEstimateForL1 > initialL1.gasEstimateForL1
      ? finalL1.gasEstimateForL1
      : initialL1.gasEstimateForL1;

  gasCost = calculateGasCost({
    l2GasEstimate,
    l1GasEstimate: conservativeL1Gas,
    baseFee: finalL1.baseFee,
  });

  // Keep the contract's minimum profit aligned with the buffered
  // transaction-fee estimate.
  params.minProfit = gasCost.totalCostWei;

  console.log("\n========== TOTAL GAS COST ==========");
  console.log(
    "Buffered L2 gas:",
    gasCost.bufferedL2Gas.toString()
  );
  console.log(
    "Buffered L1 gas:",
    gasCost.bufferedL1Gas.toString()
  );
  console.log(
    "Estimated L2 execution cost:",
    ethers.formatEther(gasCost.l2CostWei),
    "ETH"
  );
  console.log(
    "Estimated L1 posting cost:",
    ethers.formatEther(gasCost.l1CostWei),
    "ETH"
  );
  console.log(
    "Estimated total transaction cost:",
    ethers.formatEther(gasCost.totalCostWei),
    "ETH"
  );

  const netProfit = best.surplus - gasCost.totalCostWei;

  console.log("\n========== NET PROFITABILITY ==========");
  console.log(
    "Surplus after Aave premium:",
    ethers.formatEther(best.surplus),
    "WETH"
  );
  console.log(
    "Estimated transaction cost:",
    ethers.formatEther(gasCost.totalCostWei),
    "ETH"
  );
  console.log(
    "Estimated net profit:",
    ethers.formatEther(netProfit),
    "WETH"
  );

  if (netProfit <= 0n) {
    console.log("\n========== ROUTE REJECTED ==========");
    console.log("Result: NOT PROFITABLE AFTER GAS");
    console.log("Executor requires profit to cover estimated transaction fees.");
    console.log("Final flash-loan simulation skipped.");
    console.log("\nNo transaction was sent to Arbitrum mainnet.");
    return;
  }

  console.log("\n========== FINAL FLASH-LOAN SIMULATION ==========");
  console.log(
    "Minimum required contract profit:",
    ethers.formatEther(params.minProfit),
    "WETH"
  );

  try {
    const finalGasEstimate =
      await executor.startArbitrage.estimateGas(
        ADDRESSES.weth,
        best.amountIn,
        params
      );

    console.log("Gas-aware flash-loan simulation: SUCCESS");
    console.log(
      "Final estimated L2 gas units:",
      finalGasEstimate.toString()
    );
    console.log(
      "The route passed the minimum-profit check after estimated fees."
    );
  } catch (error) {
    const reason = describeError(error);

    console.error("Final flash-loan simulation: REVERTED");
    console.error("Reason:", reason);

    throw new Error(
      `Gas-aware flash-loan simulation reverted: ${reason}`
    );
  }

  console.log("\nNo transaction was sent to Arbitrum mainnet.");
  console.log("All simulated state changes remained on the local fork.");

  mainnetProvider.destroy();
}

main().catch((error) => {
  console.error("Fork simulation failed:", describeError(error));
  process.exitCode = 1;
});
