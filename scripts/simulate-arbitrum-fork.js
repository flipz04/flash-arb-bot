
const hre = require("hardhat");
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("../bot/prices");
const { TOKEN_CANDIDATES } = require("../bot/bot/arbitrum-universe");

const ADDRESSES = {
  aaveProvider: "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb",
  aavePool: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
  camelotQuoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
  camelotRouter: "0x1F721E2E82F6676FCE4eA07A5958cF098D339e18",
  uniswapQuoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
  uniswapRouter: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
};

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
  "function getReservesList() view returns (address[])",
  "function getConfiguration(address asset) view returns (uint256 data)",
];

const ERC20_ABI = [
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const BPS = 10000n;
const SLIPPAGE_BPS = 30n;

const MAX_SIMULATIONS = 30;
const QUOTE_CONCURRENCY = 10;
const PROGRESS_INTERVAL = 250;

const UNISWAP_FEES = [100, 500, 3000, 10000];

const DEXES = [
  {
    name: "CAMELOT",
    kind: 2,
    router: ADDRESSES.camelotRouter,
    quoter: ADDRESSES.camelotQuoter,
    fees: [null],
  },
  {
    name: "UNISWAP",
    kind: 1,
    router: ADDRESSES.uniswapRouter,
    quoter: ADDRESSES.uniswapQuoter,
    fees: UNISWAP_FEES,
  },
];

function errorMessage(error) {
  return (
    error?.shortMessage ||
    error?.reason ||
    error?.info?.error?.message ||
    error?.message ||
    String(error)
  );
}

function minimumOut(amount) {
  return amount * (BPS - SLIPPAGE_BPS) / BPS;
}

async function getTokenInfo(provider, token) {
  const contract = new ethers.Contract(
    token.address,
    ERC20_ABI,
    provider
  );

  const [decimals, symbol] = await Promise.all([
    contract.decimals(),
    contract.symbol(),
  ]);

  return {
    ...token,
    decimals: Number(decimals),
    symbol,
  };
}

// Bounded concurrency prevents sequential RPC bottlenecks
// without overwhelming the RPC provider.
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex++;

      if (index >= items.length) {
        return;
      }

      results[index] = await worker(items[index], index);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker()
  );

  await Promise.all(workers);

  return results;
}

function quoteCacheKey(
  dex,
  tokenIn,
  tokenOut,
  amountIn,
  fee,
  blockNumber
) {
  return [
    dex.name,
    dex.quoter.toLowerCase(),
    tokenIn.toLowerCase(),
    tokenOut.toLowerCase(),
    amountIn.toString(),
    fee ?? 0,
    blockNumber,
  ].join(":");
}

async function getActiveBorrowAssets(provider, aave) {
  const reserves = await aave.getReservesList();

  const reserveSet = new Set(
    reserves.map(address => address.toLowerCase())
  );

  const active = [];

  for (const token of TOKEN_CANDIDATES) {
    if (!reserveSet.has(token.address.toLowerCase())) {
      continue;
    }

    try {
      const config = await aave.getConfiguration(token.address);
      const data = config.data ?? config[0] ?? config;

      const isActive = ((data >> 56n) & 1n) === 1n;
      const isFrozen = ((data >> 57n) & 1n) === 1n;
      const isPaused = ((data >> 60n) & 1n) === 1n;
      const flashLoanEnabled = ((data >> 63n) & 1n) === 1n;

      if (
        !isActive ||
        isFrozen ||
        isPaused ||
        !flashLoanEnabled
      ) {
        continue;
      }

      const info = await getTokenInfo(provider, token);

      active.push(info);

      console.log("Aave reserve available:", info.symbol);
    } catch (error) {
      console.log(
        "Reserve skipped:",
        token.symbol,
        errorMessage(error)
      );
    }
  }

  return active;
}

async function quoteRoute(
  provider,
  dex,
  tokenIn,
  tokenOut,
  amountIn,
  fee,
  blockNumber
) {
  if (dex.name === "CAMELOT") {
    return quoteAlgebra(
      provider,
      dex.quoter,
      tokenIn,
      tokenOut,
      amountIn,
      blockNumber
    );
  }

  return quoteV3(
    provider,
    dex.quoter,
    tokenIn,
    tokenOut,
    fee,
    amountIn,
    blockNumber
  );
}

function makeLeg(dex, tokenOut, fee, quotedAmount) {
  return {
    kind: dex.kind,
    router: dex.router,
    tokenOut,
    v3Fee: fee || 0,
    minAmountOut: minimumOut(quotedAmount),
  };
}

function buildParams(candidate, timestamp, minProfit = 0n) {
  return {
    leg1: makeLeg(
      candidate.first.dex,
      candidate.intermediate.address,
      candidate.first.fee,
      candidate.intermediateOut
    ),
    leg2: makeLeg(
      candidate.second.dex,
      candidate.borrowToken.address,
      candidate.second.fee,
      candidate.finalOut
    ),
    minProfit,
    deadline: BigInt(timestamp + 3600),
  };
}

function premiumFor(amount, premiumBps) {
  return (
    amount * premiumBps + BPS / 2n
  ) / BPS;
}

function profitBps(amount, surplus) {
  return surplus * BPS / amount;
}

async function discoverRoutes(
  provider,
  borrowTokens,
  allTokens,
  blockNumber,
  premiumBps
) {
  const candidates = [];
  const quoteCache = new Map();

  let quoteFailures = 0;
  let completedQuotes = 0;

  const startedAt = Date.now();

  async function cachedQuote(
    dex,
    tokenIn,
    tokenOut,
    amountIn,
    fee
  ) {
    const key = quoteCacheKey(
      dex,
      tokenIn,
      tokenOut,
      amountIn,
      fee,
      blockNumber
    );

    if (!quoteCache.has(key)) {
      const pending = quoteRoute(
        provider,
        dex,
        tokenIn,
        tokenOut,
        amountIn,
        fee,
        blockNumber
      ).catch(error => {
        quoteCache.delete(key);
        throw error;
      });

      quoteCache.set(key, pending);
    }

    return quoteCache.get(key);
  }

  // Build all first-leg tasks.
  const firstLegTasks = [];

  for (const borrowToken of borrowTokens) {
    for (const sizeText of borrowToken.sizes) {
      const amountIn = ethers.parseUnits(
        sizeText,
        borrowToken.decimals
      );

      const premium = premiumFor(
        amountIn,
        premiumBps
      );

      for (const intermediate of allTokens) {
        if (
          intermediate.address.toLowerCase() ===
          borrowToken.address.toLowerCase()
        ) {
          continue;
        }

        for (const dex of DEXES) {
          for (const fee of dex.fees) {
            firstLegTasks.push({
              borrowToken,
              sizeText,
              amountIn,
              premium,
              intermediate,
              dex,
              fee,
            });
          }
        }
      }
    }
  }

  console.log("First-leg quotes:", firstLegTasks.length);

  // First-leg quotes run concurrently.
  const firstLegResults = await mapLimit(
    firstLegTasks,
    QUOTE_CONCURRENCY,
    async task => {
      try {
        const intermediateOut = await cachedQuote(
          task.dex,
          task.borrowToken.address,
          task.intermediate.address,
          task.amountIn,
          task.fee
        );

        return intermediateOut > 0n
          ? { ...task, intermediateOut }
          : null;
      } catch {
        quoteFailures++;
        return null;
      } finally {
        completedQuotes++;

        if (completedQuotes % PROGRESS_INTERVAL === 0) {
          const elapsed = (
            (Date.now() - startedAt) / 1000
          ).toFixed(1);

          console.log(
            "First-leg progress:",
            completedQuotes,
            "/",
            firstLegTasks.length,
            "| elapsed:",
            elapsed,
            "s"
          );
        }
      }
    }
  );

  const validFirstLegs = firstLegResults.filter(Boolean);

  // Build second-leg tasks only for successful first legs.
  const secondLegTasks = [];

  for (const first of validFirstLegs) {
    for (const dex of DEXES) {
      for (const fee of dex.fees) {
        secondLegTasks.push({
          first,
          dex,
          fee,
        });
      }
    }
  }

  console.log("Valid first legs:", validFirstLegs.length);
  console.log("Second-leg quotes:", secondLegTasks.length);

  completedQuotes = 0;

  // Second-leg quotes also run concurrently.
  const secondLegResults = await mapLimit(
    secondLegTasks,
    QUOTE_CONCURRENCY,
    async task => {
      const { first, dex, fee } = task;

      try {
        const finalOut = await cachedQuote(
          dex,
          first.intermediate.address,
          first.borrowToken.address,
          first.intermediateOut,
          fee
        );

        if (finalOut <= 0n) {
          return null;
        }

        const surplus =
          finalOut -
          first.amountIn -
          first.premium;

        if (surplus <= 0n) {
          return null;
        }

        return {
          borrowToken: first.borrowToken,
          intermediate: first.intermediate,
          amountIn: first.amountIn,
          sizeText: first.sizeText,
          intermediateOut: first.intermediateOut,
          finalOut,
          premium: first.premium,
          surplus,
          profitBps: profitBps(
            first.amountIn,
            surplus
          ),
          first: {
            dex: first.dex,
            fee: first.fee,
          },
          second: {
            dex,
            fee,
          },
        };
      } catch {
        quoteFailures++;
        return null;
      } finally {
        completedQuotes++;

        if (completedQuotes % PROGRESS_INTERVAL === 0) {
          const elapsed = (
            (Date.now() - startedAt) / 1000
          ).toFixed(1);

          console.log(
            "Second-leg progress:",
            completedQuotes,
            "/",
            secondLegTasks.length,
            "| elapsed:",
            elapsed,
            "s"
          );
        }
      }
    }
  );

  candidates.push(
    ...secondLegResults.filter(Boolean)
  );

  candidates.sort((a, b) => {
    if (a.profitBps > b.profitBps) return -1;
    if (a.profitBps < b.profitBps) return 1;
    return 0;
  });

  const totalTasks =
    firstLegTasks.length + secondLegTasks.length;

  console.log("\nQUOTE EFFICIENCY");
  console.log("------------------------------");
  console.log("Unique quote requests:", quoteCache.size);
  console.log(
    "Cache reuse estimate:",
    Math.max(0, totalTasks - quoteCache.size)
  );
  console.log("Quote failures:", quoteFailures);
  console.log(
    "Discovery elapsed:",
    ((Date.now() - startedAt) / 1000).toFixed(1),
    "seconds"
  );

  return {
    candidates,
    quoteFailures,
  };
}

function describeCandidate(candidate) {
  const firstFee = candidate.first.fee
    ? ` ${candidate.first.fee}`
    : "";

  const secondFee = candidate.second.fee
    ? ` ${candidate.second.fee}`
    : "";

  return [
    candidate.borrowToken.symbol,
    candidate.sizeText,
    candidate.intermediate.symbol,
    `${candidate.first.dex.name}${firstFee}`,
    `${candidate.second.dex.name}${secondFee}`,
    `${candidate.profitBps} bps`,
  ].join(" | ");
}

async function simulateCandidate(
  executor,
  candidate,
  forkBlock
) {
  const params = buildParams(
    candidate,
    forkBlock.timestamp,
    0n
  );

  // Full transaction simulation on the local fork.
  await executor.startArbitrage.staticCall(
    candidate.borrowToken.address,
    candidate.amountIn,
    params
  );

  const gasEstimate =
    await executor.startArbitrage.estimateGas(
      candidate.borrowToken.address,
      candidate.amountIn,
      params
    );

  return {
    candidate,
    gasEstimate,
  };
}

async function main() {
  console.log("========================================");
  console.log(" MULTI-ASSET ARBITRUM FORK SCANNER");
  console.log("========================================");

  console.log("LOCAL FORK ONLY — no mainnet transaction.");
  console.log("Quote concurrency:", QUOTE_CONCURRENCY);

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

  // Work around Hardhat's fork hardfork-history issue.
  await provider.send("hardhat_mine", ["0x1"]);

  const network = await provider.getNetwork();

  if (network.chainId !== 42161n) {
    throw new Error(
      `Expected Arbitrum fork 42161; got ${network.chainId}.`
    );
  }

  const [owner] = await hre.ethers.getSigners();

  if (!owner) {
    throw new Error(
      "No local Hardhat signer available."
    );
  }

  const blockNumber = await provider.getBlockNumber();
  const forkBlock = await provider.getBlock(blockNumber);

  if (!forkBlock) {
    throw new Error("Could not load fork block.");
  }

  console.log("Fork block:", blockNumber);
  console.log("Local account:", owner.address);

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

  const allTokens = [];

  for (const token of TOKEN_CANDIDATES) {
    try {
      allTokens.push(
        await getTokenInfo(provider, token)
      );
    } catch (error) {
      console.log(
        "Token skipped:",
        token.symbol,
        errorMessage(error)
      );
    }
  }

  const borrowTokens = await getActiveBorrowAssets(
    provider,
    aave
  );

  if (borrowTokens.length === 0) {
    throw new Error(
      "No eligible Aave borrowing assets found in the token registry."
    );
  }

  console.log(
    "\nEligible borrowing assets:",
    borrowTokens.length
  );

  console.log(
    "Intermediate tokens:",
    allTokens.length
  );

  const {
    candidates,
    quoteFailures,
  } = await discoverRoutes(
    provider,
    borrowTokens,
    allTokens,
    blockNumber,
    premiumBps
  );

  console.log("\n========================================");
  console.log(" QUOTE DISCOVERY RESULTS");
  console.log("========================================");

  console.log(
    "Positive-gross candidates:",
    candidates.length
  );

  console.log("Failed quotes:", quoteFailures);

  if (candidates.length === 0) {
    console.log(
      "\nRESULT: No positive-gross routes found."
    );
    return;
  }

  console.log("\nTOP GROSS CANDIDATES");

  for (const candidate of candidates.slice(0, 15)) {
    console.log(describeCandidate(candidate));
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
    "\n========================================"
  );

  console.log(" FULL FORK SIMULATIONS");
  console.log("========================================");

  const passed = [];
  const toTest = candidates.slice(0, MAX_SIMULATIONS);

  for (let i = 0; i < toTest.length; i++) {
    const candidate = toTest[i];

    console.log(
      `\nTesting ${i + 1}/${toTest.length}:`,
      describeCandidate(candidate)
    );

    try {
      const result = await simulateCandidate(
        executor,
        candidate,
        forkBlock
      );

      passed.push(result);

      console.log("SIMULATION PASSED");

      console.log(
        "Estimated gas:",
        result.gasEstimate.toString()
      );
    } catch (error) {
      console.log("SIMULATION FAILED:");
      console.log(errorMessage(error));
    }
  }

  console.log("\n========================================");
  console.log(" FINAL RESULTS");
  console.log("========================================");

  console.log(
    "Candidates simulated:",
    toTest.length
  );

  console.log(
    "Successful fork simulations:",
    passed.length
  );

  if (passed.length === 0) {
    console.log(
      "\nRESULT: No candidate passed full fork simulation."
    );
    return;
  }

  passed.sort((a, b) => {
    if (
      a.candidate.profitBps >
      b.candidate.profitBps
    ) return -1;

    if (
      a.candidate.profitBps <
      b.candidate.profitBps
    ) return 1;

    return 0;
  });

  console.log("\nSUCCESSFUL ROUTES");

  for (const item of passed) {
    console.log(
      describeCandidate(item.candidate)
    );

    console.log(
      "Estimated gas:",
      item.gasEstimate.toString()
    );
  }

  console.log(
    "\nRESULT: At least one route passed the local fork simulation."
  );

  console.log(
    "This is not confirmation of net profitability after transaction gas."
  );

  console.log(
    "No transaction was sent to Arbitrum mainnet."
  );
}

main().catch(error => {
  console.error(
    "\nSCANNER FAILED:",
    errorMessage(error)
  );

  process.exitCode = 1;
});
