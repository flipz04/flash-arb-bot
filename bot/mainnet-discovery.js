
const { ethers } = require("ethers");
const { quoteMany } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;
const BATCH_SIZE = 80;
const MAX_ERROR_LOGS = 20;

const AAVE_POOL = "0x794a61358d6845594f94dc1db02a252b5b4814ad";

const TOKEN_CANDIDATES = [
  { symbol: "WETH", address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "USDC", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6, sizes: ["100", "500"] },
  { symbol: "USD₮0", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6, sizes: ["100", "500"] },
  { symbol: "ARB", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", decimals: 18, sizes: ["100", "500"] },
  { symbol: "WBTC", address: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f", decimals: 8, sizes: ["0.001", "0.005"] },
  { symbol: "wstETH", address: "0x5979D7b546E38E414F7E9822514be443A4800529", decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "GMX", address: "0xfc5a1a6eb0762c7ad06ed22c90d7e710e35ad0a", decimals: 18, sizes: ["1", "5"] },
  { symbol: "LINK", address: "0xf97f4df75117a78c1a5a0dbb814af92458539fb4", decimals: 18, sizes: ["1", "5"] },
  { symbol: "DAI", address: "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1", decimals: 18, sizes: ["100", "500"] },
  { symbol: "USDC.e", address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", decimals: 6, sizes: ["100", "500"] },
];

const VENUES = [
  {
    name: "Uniswap V3",
    type: "V3",
    quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "PancakeSwap V3",
    type: "V3",
    quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "SushiSwap V3",
    type: "V3",
    quoter: "0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "Camelot Algebra",
    type: "ALGEBRA",
    quoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
    fees: [null],
  },
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

function buildLegs() {
  return VENUES.flatMap(venue =>
    venue.fees.map(fee => ({ venue, fee }))
  );
}

function buildQuoteRequest(leg, tokenIn, tokenOut, amountIn) {
  const request = {
    kind: leg.venue.type,
    quoter: leg.venue.quoter,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
    amountIn,
  };

  if (leg.venue.type === "V3") {
    request.fee = leg.fee;
  }

  return request;
}

async function verifyToken(provider, candidate) {
  try {
    const code = await provider.getCode(candidate.address);

    if (!code || code === "0x") {
      throw new Error("No contract code");
    }

    const token = new ethers.Contract(
      candidate.address,
      ERC20_ABI,
      provider
    );

    const [symbol, decimals] = await Promise.all([
      token.symbol(),
      token.decimals(),
    ]);

    if (symbol !== candidate.symbol) {
      throw new Error(
        `Symbol mismatch: expected ${candidate.symbol}, got ${symbol}`
      );
    }

    if (Number(decimals) !== candidate.decimals) {
      throw new Error(
        `Decimals mismatch: expected ${candidate.decimals}, got ${decimals}`
      );
    }

    console.log(`Verified token: ${symbol}`);

    return candidate;
  } catch (error) {
    console.log(
      `Skipping token ${candidate.symbol}: ${error.shortMessage || error.message}`
    );

    return null;
  }
}

function formatAmount(amount, token) {
  return ethers.formatUnits(amount, token.decimals);
}

async function runQuoteBatch(provider, jobs, blockTag, stats) {
  if (jobs.length === 0) return [];

  const requests = jobs.map(job =>
    buildQuoteRequest(
      job.leg,
      job.tokenIn,
      job.tokenOut,
      job.amountIn
    )
  );

  stats.quoteRequests += requests.length;
  stats.plannedBatches += Math.ceil(requests.length / BATCH_SIZE);

  const results = await quoteMany(
    provider,
    requests,
    blockTag,
    BATCH_SIZE
  );

  return results.map((amountOut, index) => {
    if (amountOut === null || amountOut <= 0n) {
      stats.failedQuotes++;

      if (stats.failedQuotes <= MAX_ERROR_LOGS) {
        const job = jobs[index];

        console.log(
          `Quote unavailable: ${job.leg.venue.name} ` +
          `${job.tokenIn.symbol}->${job.tokenOut.symbol}`
        );
      }

      return null;
    }

    stats.successfulQuotes++;
    return amountOut;
  });
}

async function scanDirection(
  provider,
  borrowToken,
  intermediateToken,
  legs,
  blockTag,
  premiumBps,
  stats
) {
  let bestRoute = null;

  for (const sizeText of borrowToken.sizes) {
    const amountIn = ethers.parseUnits(
      sizeText,
      borrowToken.decimals
    );

    const firstJobs = legs.map(leg => ({
      leg,
      tokenIn: borrowToken,
      tokenOut: intermediateToken,
      amountIn,
    }));

    stats.firstLegAttempts += firstJobs.length;

    const firstResults = await runQuoteBatch(
      provider,
      firstJobs,
      blockTag,
      stats
    );

    const validFirstLegs = [];

    for (let i = 0; i < firstResults.length; i++) {
      if (firstResults[i] !== null) {
        validFirstLegs.push({
          leg: firstJobs[i].leg,
          amountOut: firstResults[i],
        });
      }
    }

    const secondJobs = [];

    for (const first of validFirstLegs) {
      for (const secondLeg of legs) {
        secondJobs.push({
          first,
          leg: secondLeg,
          tokenIn: intermediateToken,
          tokenOut: borrowToken,
          amountIn: first.amountOut,
        });
      }
    }

    stats.secondLegAttempts += secondJobs.length;

    const secondResults = await runQuoteBatch(
      provider,
      secondJobs,
      blockTag,
      stats
    );

    for (let i = 0; i < secondResults.length; i++) {
      const finalAmount = secondResults[i];

      if (finalAmount === null) continue;

      stats.completedRoutes++;

      const job = secondJobs[i];
      const premium = (amountIn * premiumBps) / BPS;
      const surplus = finalAmount - amountIn - premium;

      if (surplus > 0n) {
        stats.positiveBeforeGas++;
      }

      if (!bestRoute || surplus > bestRoute.surplus) {
        bestRoute = {
          borrowToken,
          intermediateToken,
          size: sizeText,
          firstLeg: job.first.leg,
          secondLeg: job.leg,
          finalAmount,
          premium,
          surplus,
        };
      }
    }
  }

  if (!bestRoute) {
    console.log(
      `No completed routes: ${borrowToken.symbol}->${intermediateToken.symbol}`
    );
    return;
  }

  const route = bestRoute;

  console.log(
    `\nBEST ${borrowToken.symbol}->${intermediateToken.symbol}`
  );

  console.log(
    `${route.firstLeg.venue.name} -> ${route.secondLeg.venue.name}`
  );

  console.log(`Borrow size: ${route.size} ${borrowToken.symbol}`);

  console.log(
    `Returned: ${formatAmount(route.finalAmount, borrowToken)} ${borrowToken.symbol}`
  );

  console.log(
    `Aave premium: ${formatAmount(route.premium, borrowToken)} ${borrowToken.symbol}`
  );

  console.log(
    `Surplus before gas: ${formatAmount(route.surplus, borrowToken)} ${borrowToken.symbol}`
  );
}

async function main() {
  const startedAt = Date.now();

  console.log("========== ARBITRUM MAINNET MULTI-PAIR DISCOVERY ==========");
  console.log("Mode: READ-ONLY. No wallet, signing, or transactions.");
  console.log("Quote method: Multicall3 batches.");

  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error("Missing ARBITRUM_RPC_URL");
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();

  if (network.chainId !== CHAIN_ID) {
    throw new Error(
      `Wrong network: expected 42161, got ${network.chainId}`
    );
  }

  const blockTag = await provider.getBlockNumber();

  console.log(`Pinned quote block: ${blockTag}`);

  const stats = {
    firstLegAttempts: 0,
    secondLegAttempts: 0,
    quoteRequests: 0,
    plannedBatches: 0,
    successfulQuotes: 0,
    failedQuotes: 0,
    completedRoutes: 0,
    positiveBeforeGas: 0,
  };

  console.log("\n========== VERIFY TOKENS ==========");

  const verifiedResults = await Promise.all(
    TOKEN_CANDIDATES.map(token => verifyToken(provider, token))
  );

  const verified = verifiedResults.filter(Boolean);

  if (verified.length < 2) {
    throw new Error("Fewer than two tokens passed verification.");
  }

  console.log(
    `Verified ${verified.length} assets: ` +
    verified.map(token => token.symbol).join(", ")
  );

  console.log("\n========== VERIFY QUOTERS AND AAVE ==========");

  for (const venue of VENUES) {
    const code = await provider.getCode(venue.quoter);

    if (!code || code === "0x") {
      throw new Error(`${venue.name} quoter has no contract code.`);
    }
  }

  const aaveCode = await provider.getCode(AAVE_POOL);

  if (!aaveCode || aaveCode === "0x") {
    throw new Error("Aave Pool has no contract code.");
  }

  const aave = new ethers.Contract(
    AAVE_POOL,
    AAVE_ABI,
    provider
  );

  const premiumBps = await aave.FLASHLOAN_PREMIUM_TOTAL({
    blockTag,
  });

  console.log(`Aave premium: ${premiumBps} bps`);

  const legs = buildLegs();
  const pairs = [];

  for (let i = 0; i < verified.length; i++) {
    for (let j = i + 1; j < verified.length; j++) {
      pairs.push([verified[i], verified[j]]);
    }
  }

  console.log(
    `\nScanning ${pairs.length} token pairs, ` +
    `${pairs.length * 2} directions.`
  );

  for (const [tokenA, tokenB] of pairs) {
    console.log(`\n========== ${tokenA.symbol}/${tokenB.symbol} ==========`);

    await scanDirection(
      provider,
      tokenA,
      tokenB,
      legs,
      blockTag,
      premiumBps,
      stats
    );

    await scanDirection(
      provider,
      tokenB,
      tokenA,
      legs,
      blockTag,
      premiumBps,
      stats
    );
  }

  console.log("\n========== SCAN SUMMARY ==========");

  console.log(`Verified assets: ${verified.length}`);
  console.log(`Unordered token pairs: ${pairs.length}`);
  console.log(`Pair directions: ${pairs.length * 2}`);
  console.log(`First-leg quote attempts: ${stats.firstLegAttempts}`);
  console.log(`Second-leg quote attempts: ${stats.secondLegAttempts}`);
  console.log(`Total quote requests: ${stats.quoteRequests}`);
  console.log(`Planned Multicall batches: ${stats.plannedBatches}`);
  console.log(`Successful quotes: ${stats.successfulQuotes}`);
  console.log(`Failed quotes: ${stats.failedQuotes}`);
  console.log(`Completed routes: ${stats.completedRoutes}`);
  console.log(`Positive after Aave premium, before gas: ${stats.positiveBeforeGas}`);

  console.log(
    `Duration: ${((Date.now() - startedAt) / 1000).toFixed(1)} seconds`
  );

  console.log(
    "IMPORTANT: This is read-only discovery. It does not establish executable profit after gas, slippage, or transaction competition."
  );
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error("Discovery failed:", error);
    process.exit(1);
  });
