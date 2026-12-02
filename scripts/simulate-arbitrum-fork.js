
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
  return (value * (BPS + bufferBps) + BPS - 1n) / BPS;
}

function minimumAfterSlippage(amountOut) {
  return amountOut * (BPS - SLIPPAGE_BPS) / BPS;
}

function decodeRevertReason(data) {
  if (
    typeof data !== "string" ||
    !data.startsWith("0x08c379a0")
  ) {
    return null;
  }

  try {
    const [reason] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["string"],
      "0x" + data.slice(10)
    );
    return reason;
  } catch {
    return null;
  }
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

function encodeCall(executor, best, params) {
  return executor.interface.encodeFunctionData(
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
  // Arbitrum's L1 posting estimate is expressed in L2 gas-equivalent units.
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

async function measureL2Gas({
  provider,
  executor,
  owner,
  best,
  params,
  block,
}) {
  try {
    const gas = await executor.startArbitrage.estimateGas(
      ADDRESSES.weth,
      best.amountIn,
      params
    );

    return {
      gas,
      mode: "successful execution estimate",
      reverted: false,
      reason: null,
    };
  } catch (estimateError) {
    console.log(
      "Normal gas estimation reverted:",
      describeError(estimateError)
    );

    const calldata = encodeCall(executor, best, params);

    const trace = await provider.send("debug_traceCall", [
      {
        from: owner.address,
        to: await executor.getAddress(),
        data: calldata,
        gas: ethers.toQuantity(block.gasLimit),
      },
      "latest",
      {
        disableMemory: true,
        disableStack: true,
        disableStorage: true,
      },
    ]);

    if (trace?.gas == null) {
      throw new Error(
        "The local fork did not return gas usage from debug_traceCall."
      );
    }

    const reason = decodeRevertReason(trace.returnValue);

    if (trace.failed && reason !== "NOT_PROFITABLE") {
      throw new Error(
        `The traced transaction failed for an unexpected reason: ${
          reason || "unknown revert"
        }`
      );
    }

    return {
      gas: ethers.getBigInt(trace.gas),
      mode: "reverted-call trace",
      reverted: Boolean(trace.failed),
      reason,
    };
  }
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

        // Aave PercentageMath rounds premium half up.
        const premium =
          (amountIn * premiumBps + BPS / 2n) / BPS;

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

    // Deploy locally even when the quoted route is unprofitable.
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

    // Always measure L2 gas. A losing route is traced through its expected
    // NOT_PROFITABLE revert instead of being silently skipped.
    const measurement = await measureL2Gas({
      provider,
      executor,
      owner,
      best,
      params,
      block: forkBlock,
    });

    console.log("\n========== L2 GAS MEASUREMENT ==========");
    console.log("Measurement type:", measurement.mode);
    console.log("L2 gas used:", measurement.gas.toString());

    if (measurement.reverted) {
      console.log("Trace revert reason:", measurement.reason);
      console.log(
        "Note: reverted-path gas stops at the profit check; it is not a full successful-execution estimate."
      );
    }

    // Estimate Arbitrum L1 posting cost using the encoded transaction.
    const calldata = encodeCall(executor, best, params);

    let l1;

    try {
      l1 = await estimateL1({
        provider: mainnetProvider,
        executorAddress,
        ownerAddress: owner.address,
        calldata,
      });
    } catch (error) {
      throw new Error(
        `L1 gas estimation failed: ${describeError(error)}`
      );
    }

    const gasCost = calculateGasCost(
      measurement.gas,
      l1.gasEstimateForL1,
      l1.baseFee
    );

    console.log("\n========== GAS COST BREAKDOWN ==========");
    console.log("L1 gas-equivalent estimate:", l1.gasEstimateForL1.toString());
    console.log("L2 base fee:", ethers.formatUnits(l1.baseFee, "gwei"), "gwei");
    console.log("L1 base-fee estimate:", l1.l1BaseFeeEstimate.toString());
    console.log("Buffered L2 gas:", gasCost.bufferedL2Gas.toString());
    console.log("Buffered L1 gas-equivalent:", gasCost.bufferedL1Gas.toString());
    console.log("L2 execution cost:", ethers.formatEther(gasCost.l2CostWei), "ETH");
    console.log("L1 posting cost:", ethers.formatEther(gasCost.l1CostWei), "ETH");
    console.log("Total estimated gas cost:", ethers.formatEther(gasCost.totalCostWei), "ETH");

    console.log("\n========== PROFIT CHECK ==========");
    console.log(
      "Surplus after Aave premium:",
      ethers.formatEther(best.surplus),
      "WETH"
    );
    console.log(
      "Estimated gas cost:",
      ethers.formatEther(gasCost.totalCostWei),
      "ETH"
    );

    if (best.surplus <= 0n) {
      console.log("RESULT: NOT PROFITABLE BEFORE GAS");
      console.log("The route already fails the Aave-profit requirement.");
      console.log(
        "Gas was measured using a reverted-call trace, not a successful transaction."
      );
      console.log("No final execution simulation was attempted.");
      return;
    }

    if (measurement.reverted) {
      console.log("RESULT: EXECUTION SIMULATION REVERTED");
      console.log("The quoted route did not complete successfully on the fork.");
      console.log("Review the revert reason before trusting the quote.");
      return;
    }

    const netProfit = best.surplus - gasCost.totalCostWei;

    console.log(
      "Estimated net profit:",
      ethers.formatEther(netProfit),
      "WETH-equivalent"
    );

    if (netProfit <= 0n) {
      console.log("RESULT: NOT PROFITABLE AFTER GAS");
      console.log("Final flash-loan simulation skipped.");
      return;
    }

    // Require the contract to retain at least the estimated gas cost as
    // gross profit. Gas itself is still paid by the transaction sender.
    params.minProfit = gasCost.totalCostWei;

    console.log("\n========== FINAL FLASH-LOAN SIMULATION ==========");
    console.log(
      "Contract minimum profit:",
      ethers.formatEther(params.minProfit),
      "WETH"
    );

    // Re-estimate L1 using the final calldata, whose minProfit field changed.
    const finalCalldata = encodeCall(executor, best, params);

    const finalL1 = await estimateL1({
      provider: mainnetProvider,
      executorAddress,
      ownerAddress: owner.address,
      calldata: finalCalldata,
    });

    const finalGasCost = calculateGasCost(
      measurement.gas,
      finalL1.gasEstimateForL1,
      finalL1.baseFee
    );

    if (best.surplus <= finalGasCost.totalCostWei) {
      console.log("RESULT: NOT PROFITABLE AFTER UPDATED GAS ESTIMATE");
      console.log(
        "Updated estimated gas cost:",
        ethers.formatEther(finalGasCost.totalCostWei),
        "ETH"
      );
      return;
    }

    params.minProfit = finalGasCost.totalCostWei;

    // staticCall verifies the complete flash-loan callback and both swaps.
    await executor.startArbitrage.staticCall(
      ADDRESSES.weth,
      best.amountIn,
      params
    );

    const finalGasEstimate = await executor.startArbitrage.estimateGas(
      ADDRESSES.weth,
      best.amountIn,
      params
    );

    console.log("Simulation: SUCCESS");
    console.log("Final estimated L2 gas:", finalGasEstimate.toString());
    console.log(
      "Updated estimated gas cost:",
      ethers.formatEther(finalGasCost.totalCostWei),
      "ETH"
    );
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
