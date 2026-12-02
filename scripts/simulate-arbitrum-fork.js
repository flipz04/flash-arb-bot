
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

const NODE_INTERFACE = "0x00000000000000000000000000000000000000C8";

const NODE_INTERFACE_ABI = [
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
];

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

const SIZES = ["0.00025"];
const V3_FEES = [100, 500, 3000, 10000];

const BPS = 10000n;
const SLIPPAGE_BPS = 50n;
const L2_BUFFER_BPS = 2000n;
const L1_BUFFER_BPS = 1000n;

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
    value * (BPS + bufferBps) + BPS - 1n
  ) / BPS;
}

function minimumAfterSlippage(amountOut) {
  return amountOut * (BPS - SLIPPAGE_BPS) / BPS;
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

function encodeCall(factory, best, params) {
  return factory.interface.encodeFunctionData(
    "startArbitrage",
    [ADDRESSES.weth, best.amountIn, params]
  );
}

async function estimateL1({
  provider,
  executorAddress,
  ownerAddress,
  calldata,
}) {
  const node = new ethers.Contract(
    NODE_INTERFACE,
    NODE_INTERFACE_ABI,
    provider
  );

  const result = await node.gasEstimateL1Component.staticCall(
    executorAddress,
    false,
    calldata,
    { from: ownerAddress }
  );

  if (result[1] <= 0n) {
    throw new Error("Arbitrum returned an invalid L2 base fee.");
  }

  return {
    gasEstimateForL1: result[0],
    baseFee: result[1],
    l1BaseFeeEstimate: result[2],
  };
}

function calculateGasCost(l2Gas, l1Gas, baseFee) {
  // Arbitrum expresses its L1 posting component as L2 gas-equivalent units.
  // Both components are therefore priced using the L2 base fee.
  const bufferedL2Gas = applyBuffer(l2Gas, L2_BUFFER_BPS);
  const bufferedL1Gas = applyBuffer(l1Gas, L1_BUFFER_BPS);

  const l2CostWei = bufferedL2Gas * baseFee;
  const l1CostWei = bufferedL1Gas * baseFee;

  return {
    bufferedL2Gas,
    bufferedL1Gas,
    l2CostWei,
    l1CostWei,
    totalCostWei: l2CostWei + l1CostWei,
  };
}

async function findBestRoute(provider, blockNumber, premiumBps) {
  const candidates = [];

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
    } catch (error) {
      console.log("Camelot quote failed:", describeError(error));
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

        const premium = amountIn * premiumBps / BPS;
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
      } catch (error) {
        console.log(
          `Uniswap fee ${fee} quote failed:`,
          describeError(error)
        );
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error("No route quotes completed.");
  }

  candidates.sort((a, b) =>
    a.surplus > b.surplus ? -1 :
    a.surplus < b.surplus ? 1 : 0
  );

  return candidates[0];
}

async function main() {
  let mainnetProvider;

  try {
    console.log("========== ARBITRUM GAS-AWARE FORK SIMULATION ==========");
    console.log("Mode: LOCAL FORK ONLY");
    console.log("Route: WETH -> ARB -> WETH");
    console.log("DEXs: Camelot Algebra -> Uniswap V3");
    console.log("No mainnet transaction will be submitted.");

    if (process.env.FORK_ARBITRUM !== "true") {
      throw new Error("FORK_ARBITRUM must be set to true.");
    }

    if (!process.env.ARBITRUM_RPC_URL) {
      throw new Error("ARBITRUM_RPC_URL is required.");
    }

    const provider = hre.ethers.provider;
    const network = await provider.getNetwork();

    if (network.chainId !== 42161n) {
      throw new Error(`Expected fork chain 42161, got ${network.chainId}.`);
    }

    mainnetProvider = new ethers.JsonRpcProvider(
      process.env.ARBITRUM_RPC_URL
    );

    const mainnetNetwork = await mainnetProvider.getNetwork();

    if (mainnetNetwork.chainId !== 42161n) {
      throw new Error("ARBITRUM_RPC_URL is not connected to Arbitrum One.");
    }

    await provider.send("hardhat_mine", ["0x1"]);

    const [owner] = await hre.ethers.getSigners();

    if (!owner) {
      throw new Error("No local Hardhat signer available.");
    }

    const blockNumber = await provider.getBlockNumber();
    const forkBlock = await provider.getBlock(blockNumber);

    if (!forkBlock) {
      throw new Error("Could not load the fork block.");
    }

    console.log("Fork block:", blockNumber);
    console.log("Local simulation account:", owner.address);

    const aave = new ethers.Contract(
      ADDRESSES.aavePool,
      AAVE_ABI,
      provider
    );

    const premiumBps = await aave.FLASHLOAN_PREMIUM_TOTAL();

    console.log("Aave flash-loan premium:", premiumBps.toString(), "bps");

    const best = await findBestRoute(
      provider,
      blockNumber,
      premiumBps
    );

    console.log("\n========== BEST ROUTE ==========");
    console.log("Route: Camelot Algebra -> Uniswap V3");
    console.log("Borrow amount:", best.sizeText, "WETH");
    console.log("Uniswap fee tier:", best.fee);
    console.log("ARB received:", ethers.formatUnits(best.intermediateOut, 18));
    console.log("WETH returned:", ethers.formatEther(best.finalOut));
    console.log("Aave premium:", ethers.formatEther(best.premium), "WETH");
    console.log("Surplus before gas:", ethers.formatEther(best.surplus), "WETH");

    if (best.surplus <= 0n) {
      console.log("\nRESULT: NOT PROFITABLE");
      console.log("The route loses before transaction fees.");
      console.log("Execution gas estimation is skipped because the trade cannot pass the contract profit check.");
      return;
    }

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

    // Estimate actual local-fork execution gas.
    const l2GasEstimate = await executor.startArbitrage.estimateGas(
      ADDRESSES.weth,
      best.amountIn,
      params
    );

    console.log("\n========== GAS ESTIMATION ==========");
    console.log("Estimated L2 execution gas:", l2GasEstimate.toString());

    let l1GasEstimate = 0n;
    let latestL1;
    let gasCost;

    // Refine the L1 estimate using the actual encoded transaction calldata.
    // minProfit is a fixed-width uint256, so updating it does not change
    // the calldata length.
    for (let attempt = 0; attempt < 3; attempt++) {
      const calldata = encodeCall(factory, best, params);

      latestL1 = await estimateL1({
        provider: mainnetProvider,
        executorAddress,
        ownerAddress: owner.address,
        calldata,
      });

      if (latestL1.gasEstimateForL1 > l1GasEstimate) {
        l1GasEstimate = latestL1.gasEstimateForL1;
      }

      gasCost = calculateGasCost(
        l2GasEstimate,
        l1GasEstimate,
        latestL1.baseFee
      );

      params.minProfit = gasCost.totalCostWei;

      console.log(
        `Gas estimate pass ${attempt + 1}:`,
        ethers.formatEther(gasCost.totalCostWei),
        "ETH"
      );
    }

    // One final L1 estimate using the final minimum-profit calldata.
    const finalCalldata = encodeCall(factory, best, params);

    latestL1 = await estimateL1({
      provider: mainnetProvider,
      executorAddress,
      ownerAddress: owner.address,
      calldata: finalCalldata,
    });

    if (latestL1.gasEstimateForL1 > l1GasEstimate) {
      l1GasEstimate = latestL1.gasEstimateForL1;
    }

    gasCost = calculateGasCost(
      l2GasEstimate,
      l1GasEstimate,
      latestL1.baseFee
    );

    params.minProfit = gasCost.totalCostWei;

    console.log("\n========== GAS COST BREAKDOWN ==========");
    console.log("L1 gas-equivalent estimate:", l1GasEstimate.toString());
    console.log("L2 base fee:", ethers.formatUnits(latestL1.baseFee, "gwei"), "gwei");
    console.log("L1 base-fee estimate:", latestL1.l1BaseFeeEstimate.toString());
    console.log("Buffered L2 gas:", gasCost.bufferedL2Gas.toString());
    console.log("Buffered L1 gas-equivalent:", gasCost.bufferedL1Gas.toString());
    console.log("L2 execution cost:", ethers.formatEther(gasCost.l2CostWei), "ETH");
    console.log("L1 posting cost:", ethers.formatEther(gasCost.l1CostWei), "ETH");
    console.log("Total estimated gas cost:", ethers.formatEther(gasCost.totalCostWei), "ETH");

    // WETH and ETH are treated as 1:1 for this estimate.
    const netProfit = best.surplus - gasCost.totalCostWei;

    console.log("\n========== NET PROFIT ==========");
    console.log("Surplus after Aave premium:", ethers.formatEther(best.surplus), "WETH");
    console.log("Estimated gas cost:", ethers.formatEther(gasCost.totalCostWei), "ETH");
    console.log("Estimated net profit:", ethers.formatEther(netProfit), "WETH-equivalent");

    if (netProfit <= 0n) {
      console.log("\nRESULT: NOT PROFITABLE AFTER GAS");
      console.log("Final flash-loan simulation skipped.");
      return;
    }

    console.log("\n========== FINAL FLASH-LOAN SIMULATION ==========");
    console.log("Contract minimum profit:", ethers.formatEther(params.minProfit), "WETH");

    const finalGasEstimate = await executor.startArbitrage.estimateGas(
      ADDRESSES.weth,
      best.amountIn,
      params
    );

    console.log("Simulation: SUCCESS");
    console.log("Final estimated L2 gas:", finalGasEstimate.toString());
    console.log("Route passed the minimum-profit check after estimated fees.");
    console.log("\nNo transaction was sent to Arbitrum mainnet.");
    console.log("All simulated state changes remained on the local fork.");

  } finally {
    if (mainnetProvider) {
      mainnetProvider.destroy();
    }
  }
}

main().catch((error) => {
  console.error("Fork simulation failed:", describeError(error));
  process.exitCode = 1;
});
