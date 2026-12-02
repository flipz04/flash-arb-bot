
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

// Search multiple sizes instead of relying on one tiny trade.
const TRADE_SIZES = [
  "0.00025",
  "0.001",
  "0.0025",
  "0.005",
  "0.01",
  "0.025",
  "0.05",
  "0.1",
  "0.25",
  "0.5",
];

const UNISWAP_FEES = [100, 500, 3000, 10000];
const DEXES = ["CAMELOT", "UNISWAP"];

const BPS = 10000n;
const SLIPPAGE_BPS = 50n;
const L2_BUFFER_BPS = 2000n;
const L1_BUFFER_BPS = 1000n;
const MAX_GAS_CANDIDATES = 16;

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

function dexConfig(name) {
  if (name === "CAMELOT") {
    return {
      name,
      kind: 2,
      router: ADDRESSES.camelotRouter,
      fees: [null],
    };
  }

  return {
    name: "UNISWAP",
    kind: 1,
    router: ADDRESSES.uniswapRouter,
    fees: UNISWAP_FEES,
  };
}

async function quoteDex(
  provider,
  dexName,
  tokenIn,
  tokenOut,
  amountIn,
  fee,
  blockNumber
) {
  if (dexName === "CAMELOT") {
    return quoteAlgebra(
      provider,
      ADDRESSES.camelotQuoter,
      tokenIn,
      tokenOut,
      amountIn,
      blockNumber
    );
  }

  return quoteV3(
    provider,
    ADDRESSES.uniswapQuoter,
    tokenIn,
    tokenOut,
    fee,
    amountIn,
    blockNumber
  );
}

function buildParams(candidate, forkBlock, minProfit = 0n) {
  return {
    leg1: {
      kind: candidate.first.kind,
      router: candidate.first.router,
      tokenOut: ADDRESSES.arb,
      v3Fee: candidate.first.fee || 0,
      minAmountOut: minimumAfterSlippage(
        candidate.intermediateOut
      ),
    },
    leg2: {
      kind: candidate.second.kind,
      router: candidate.second.router,
      tokenOut: ADDRESSES.weth,
      v3Fee: candidate.second.fee || 0,
      minAmountOut: minimumAfterSlippage(
        candidate.finalOut
      ),
    },
    minProfit,
    deadline: BigInt(forkBlock.timestamp + 3600),
  };
}

function encodeCall(executor, candidate, params) {
  return executor.interface.encodeFunctionData(
    "startArbitrage",
    [ADDRESSES.weth, candidate.amountIn, params]
  );
}

async function estimateL1(
  provider,
  executorAddress,
  ownerAddress,
  calldata
) {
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
    throw new Error(
      "Arbitrum returned an invalid L2 base fee."
    );
  }

  return {
    gasEstimateForL1: result[0],
    baseFee: result[1],
    l1BaseFeeEstimate: result[2],
  };
}

function calculateGasCost(l2Gas, l1Gas, baseFee) {
  // Arbitrum expresses the L1 posting component in L2 gas-equivalent units.
  const bufferedL2Gas = applyBuffer(
    l2Gas,
    L2_BUFFER_BPS
  );

  const bufferedL1Gas = applyBuffer(
    l1Gas,
    L1_BUFFER_BPS
  );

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

async function findCandidates(
  provider,
  blockNumber,
  premiumBps
) {
  const candidates = [];

  const failures = {
    camelot: 0,
    uniswap: 0,
  };

  for (const sizeText of TRADE_SIZES) {
    const amountIn = ethers.parseEther(sizeText);

    for (const firstName of DEXES) {
      const firstDex = dexConfig(firstName);

      for (const firstFee of firstDex.fees) {
        let intermediateOut;

        try {
          intermediateOut = await quoteDex(
            provider,
            firstName,
            ADDRESSES.weth,
            ADDRESSES.arb,
            amountIn,
            firstFee,
            blockNumber
          );
        } catch (error) {
          failures[firstName.toLowerCase()]++;
          continue;
        }

        for (const secondName of DEXES) {
          const secondDex = dexConfig(secondName);

          for (const secondFee of secondDex.fees) {
            let finalOut;

            try {
              finalOut = await quoteDex(
                provider,
                secondName,
                ADDRESSES.arb,
                ADDRESSES.weth,
                intermediateOut,
                secondFee,
                blockNumber
              );
            } catch (error) {
              failures[secondName.toLowerCase()]++;
              continue;
            }

            // Aave PercentageMath rounds the premium half up.
            const premium = (
              amountIn * premiumBps + BPS / 2n
            ) / BPS;

            const surplus =
              finalOut - amountIn - premium;

            candidates.push({
              sizeText,
              amountIn,
              intermediateOut,
              finalOut,
              premium,
              surplus,
              first: {
                ...firstDex,
                fee: firstFee,
              },
              second: {
                ...secondDex,
                fee: secondFee,
              },
            });
          }
        }
      }
    }
  }

  candidates.sort((a, b) =>
    a.surplus > b.surplus ? -1 :
    a.surplus < b.surplus ? 1 : 0
  );

  return {
    candidates,
    failures,
  };
}

async function evaluateCandidate({
  mainnetProvider,
  executor,
  owner,
  candidate,
  forkBlock,
}) {
  const params = buildParams(
    candidate,
    forkBlock,
    0n
  );

  // This simulates the complete flash-loan execution on the local fork.
  const gas = await executor.startArbitrage.estimateGas(
    ADDRESSES.weth,
    candidate.amountIn,
    params
  );

  const calldata = encodeCall(
    executor,
    candidate,
    params
  );

  const l1 = await estimateL1(
    mainnetProvider,
    await executor.getAddress(),
    owner.address,
    calldata
  );

  const gasCost = calculateGasCost(
    gas,
    l1.gasEstimateForL1,
    l1.baseFee
  );

  return {
    candidate,
    params,
    l1,
    l2Gas: gas,
    gasCost,
    netProfit:
      candidate.surplus - gasCost.totalCostWei,
  };
}

function formatCandidate(item) {
  const c = item.candidate;

  return [
    c.sizeText + " WETH",
    c.first.name +
      (c.first.fee ? " " + c.first.fee : ""),
    c.second.name +
      (c.second.fee ? " " + c.second.fee : ""),
    ethers.formatEther(c.surplus),
    ethers.formatEther(item.gasCost.totalCostWei),
    ethers.formatEther(item.netProfit),
  ].join(" | ");
}

async function main() {
  let mainnetProvider;

  try {
    console.log(
      "========== ARBITRUM ROUTE DISCOVERY =========="
    );

    console.log(
      "Mode: LOCAL FORK ONLY — no mainnet transaction will be sent."
    );

    console.log(
      "Borrow token: WETH | Intermediate token: ARB"
    );

    console.log(
      "DEX matrix: Camelot Algebra and Uniswap V3 on both legs."
    );

    console.log(
      "Trade sizes:",
      TRADE_SIZES.join(", "),
      "WETH"
    );

    console.log(
      "Uniswap fee tiers:",
      UNISWAP_FEES.join(", ")
    );

    if (process.env.FORK_ARBITRUM !== "true") {
      throw new Error(
        "FORK_ARBITRUM must be set to true."
      );
    }

    if (!process.env.ARBITRUM_RPC_URL) {
      throw new Error(
        "ARBITRUM_RPC_URL is required."
      );
    }

    const provider = hre.ethers.provider;
    const network = await provider.getNetwork();

    if (network.chainId !== 42161n) {
      throw new Error(
        "Expected Arbitrum fork chain 42161; got " +
        network.chainId
      );
    }

    mainnetProvider = new ethers.JsonRpcProvider(
      process.env.ARBITRUM_RPC_URL
    );

    const mainnetNetwork =
      await mainnetProvider.getNetwork();

    if (mainnetNetwork.chainId !== 42161n) {
      throw new Error(
        "ARBITRUM_RPC_URL is not connected to Arbitrum One."
      );
    }

    await provider.send("hardhat_mine", ["0x1"]);

    const [owner] = await hre.ethers.getSigners();

    if (!owner) {
      throw new Error(
        "No local Hardhat signer available."
      );
    }

    const blockNumber =
      await provider.getBlockNumber();

    const forkBlock =
      await provider.getBlock(blockNumber);

    if (!forkBlock) {
      throw new Error(
        "Could not load the fork block."
      );
    }

    console.log("Fork block:", blockNumber);
    console.log(
      "Local simulation account:",
      owner.address
    );

    const aave = new ethers.Contract(
      ADDRESSES.aavePool,
      AAVE_ABI,
      provider
    );

    const premiumBps =
      await aave.FLASHLOAN_PREMIUM_TOTAL();

    console.log(
      "Aave flash-loan premium:",
      premiumBps.toString(),
      "bps"
    );

    const { candidates, failures } =
      await findCandidates(
        provider,
        blockNumber,
        premiumBps
      );

    console.log(
      "\nQuote candidates:",
      candidates.length
    );

    console.log(
      "Quote failures — Camelot:",
      failures.camelot,
      "| Uniswap:",
      failures.uniswap
    );

    if (candidates.length === 0) {
      throw new Error(
        "No route quotes completed. Check pool availability and quoter interfaces."
      );
    }

    console.log(
      "\n========== TOP GROSS QUOTES =========="
    );

    for (const c of candidates.slice(0, 8)) {
      console.log(
        c.sizeText +
        " WETH | " +
        c.first.name +
        (c.first.fee ? " fee " + c.first.fee : "") +
        " -> " +
        c.second.name +
        (c.second.fee ? " fee " + c.second.fee : "") +
        " | surplus " +
        ethers.formatEther(c.surplus) +
        " WETH"
      );
    }

    // Only positive-gross candidates can pass the contract profit guard.
    const positive = candidates
      .filter(c => c.surplus > 0n)
      .slice(0, MAX_GAS_CANDIDATES);

    if (positive.length === 0) {
      console.log(
        "\nRESULT: NO POSITIVE-GROSS ROUTE FOUND."
      );

      console.log(
        "All searched combinations lose money before gas."
      );

      return;
    }

    const factory =
      await hre.ethers.getContractFactory(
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

    console.log(
      "\nGas-testing top",
      positive.length,
      "positive-gross candidates..."
    );

    const evaluated = [];

    for (const candidate of positive) {
      try {
        const result = await evaluateCandidate({
          mainnetProvider,
          executor,
          owner,
          candidate,
          forkBlock,
        });

        if (result) {
          evaluated.push(result);
        }
      } catch (error) {
        console.log(
          "Candidate skipped:",
          candidate.sizeText + " WETH",
          candidate.first.name +
            " -> " +
            candidate.second.name,
          describeError(error)
        );
      }
    }

    if (evaluated.length === 0) {
      console.log(
        "\nRESULT: NO CANDIDATE COMPLETED GAS ESTIMATION."
      );

      return;
    }

    evaluated.sort((a, b) =>
      a.netProfit > b.netProfit ? -1 :
      a.netProfit < b.netProfit ? 1 : 0
    );

    console.log(
      "\n========== NET-PROFIT RANKING =========="
    );

    console.log(
      "Size | First DEX | Second DEX | Gross surplus WETH | Gas WETH | Net WETH"
    );

    for (const item of evaluated.slice(0, 10)) {
      console.log(formatCandidate(item));
    }

    const best = evaluated[0];

    console.log(
      "\n========== BEST NET CANDIDATE =========="
    );

    console.log(
      "Route:",
      best.candidate.first.name,
      "->",
      best.candidate.second.name
    );

    console.log(
      "Borrow amount:",
      best.candidate.sizeText,
      "WETH"
    );

    console.log(
      "Gross surplus:",
      ethers.formatEther(best.candidate.surplus),
      "WETH"
    );

    console.log(
      "Estimated gas:",
      ethers.formatEther(
        best.gasCost.totalCostWei
      ),
      "ETH"
    );

    console.log(
      "Estimated net:",
      ethers.formatEther(best.netProfit),
      "WETH-equivalent"
    );

    console.log(
      "L2 gas estimate:",
      best.l2Gas.toString()
    );

    console.log(
      "L1 gas-equivalent estimate:",
      best.l1.gasEstimateForL1.toString()
    );

    if (best.netProfit <= 0n) {
      console.log(
        "RESULT: NO PROFITABLE ROUTE AFTER GAS."
      );

      console.log(
        "The wider search found quotes, but none of the gas-tested candidates clears fees."
      );

      return;
    }

    // Recheck the winning route with a minimum profit
    // equal to the current buffered gas estimate.
    const finalParams = buildParams(
      best.candidate,
      forkBlock,
      best.gasCost.totalCostWei
    );

    const finalCalldata = encodeCall(
      executor,
      best.candidate,
      finalParams
    );

    const finalL1 = await estimateL1(
      mainnetProvider,
      await executor.getAddress(),
      owner.address,
      finalCalldata
    );

    const finalGasCost = calculateGasCost(
      best.l2Gas,
      finalL1.gasEstimateForL1,
      finalL1.baseFee
    );

    if (
      best.candidate.surplus <=
      finalGasCost.totalCostWei
    ) {
      console.log(
        "RESULT: NOT PROFITABLE AFTER FINAL GAS RECHECK."
      );

      console.log(
        "Updated gas cost:",
        ethers.formatEther(
          finalGasCost.totalCostWei
        ),
        "ETH"
      );

      return;
    }

    finalParams.minProfit =
      finalGasCost.totalCostWei;

    await executor.startArbitrage.staticCall(
      ADDRESSES.weth,
      best.candidate.amountIn,
      finalParams
    );

    const finalGas =
      await executor.startArbitrage.estimateGas(
        ADDRESSES.weth,
        best.candidate.amountIn,
        finalParams
      );

    console.log(
      "\nRESULT: LOCAL SIMULATION SUCCESS."
    );

    console.log(
      "The selected route passed the contract profit check after estimated gas."
    );

    console.log(
      "Final L2 gas estimate:",
      finalGas.toString()
    );

    console.log(
      "Estimated net after final gas:",
      ethers.formatEther(
        best.candidate.surplus -
        finalGasCost.totalCostWei
      ),
      "WETH-equivalent"
    );

    console.log(
      "No transaction was sent to Arbitrum mainnet."
    );

  } finally {
    if (mainnetProvider) {
      mainnetProvider.destroy();
    }
  }
}

main().catch(error => {
  console.error(
    "Arbitrum route discovery failed:",
    describeError(error)
  );

  process.exitCode = 1;
});
