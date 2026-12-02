
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;
const CONCURRENCY = 6;

const TOKENS = {
  WETH: {
    address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    symbol: "WETH",
    decimals: 18,
  },
  USDC: {
    address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    symbol: "USDC",
    decimals: 6,
  },
  USDT0: {
    address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
    symbol: "USD₮0",
    decimals: 6,
  },
  ARB: {
    address: "0x912ce59144191c1204e64559fe8253a0e49e6548",
    symbol: "ARB",
    decimals: 18,
  },
};

const AAVE_POOL =
  "0x794a61358d6845594f94dc1db02a252b5b4814ad";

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

// Expanded trade-size sweep.
const SIZES = [
  "0.00025",
  "0.0005",
  "0.001",
  "0.0025",
  "0.005",
  "0.01",
  "0.025",
  "0.05",
  "0.075",
  "0.1",
  "0.25",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

function mapWithLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker()
  );

  return Promise.all(workers).then(() => results);
}

async function requireCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(`${label} has no contract code at ${address}`);
  }

  console.log(`  Code verified: ${label}`);
}

async function verifyToken(provider, token) {
  await requireCode(provider, token.address, token.symbol);

  const contract = new ethers.Contract(
    token.address,
    ERC20_ABI,
    provider
  );

  const [symbol, decimals] = await Promise.all([
    contract.symbol(),
    contract.decimals(),
  ]);

  if (symbol !== token.symbol) {
    throw new Error(`${token.symbol} symbol mismatch: ${symbol}`);
  }

  if (Number(decimals) !== token.decimals) {
    throw new Error(
      `${token.symbol} decimals mismatch: ${decimals}`
    );
  }

  console.log(`  Token verified: ${symbol}, ${decimals} decimals`);
}

async function verifyVenue(provider, venue) {
  await requireCode(provider, venue.quoter, `${venue.name} quoter`);
}

async function safeQuote(
  provider,
  venue,
  tokenIn,
  tokenOut,
  amountIn,
  fee,
  blockTag,
  stats,
  legType
) {
  try {
    let amountOut;

    if (venue.type === "ALGEBRA") {
      amountOut = await quoteAlgebra(
        provider,
        venue.quoter,
        tokenIn,
        tokenOut,
        amountIn,
        blockTag
      );
    } else {
      amountOut = await quoteV3(
        provider,
        venue.quoter,
        tokenIn,
        tokenOut,
        fee,
        amountIn,
        blockTag
      );
    }

    if (amountOut <= 0n) {
      throw new Error("Quote returned zero");
    }

    return amountOut;
  } catch (error) {
    stats.failedQuotes++;

    if (legType === "first") {
      stats.firstLegFailedQuotes++;
    } else {
      stats.secondLegFailedQuotes++;
    }

    if (stats.failedQuotes <= 15) {
      console.log(
        `  Quote unavailable: ${venue.name} ${fee ?? "Algebra"} - ${
          error.shortMessage || error.message
        }`
      );
    }

    return null;
  }
}

function buildLegs() {
  const legs = [];

  for (const venue of VENUES) {
    for (const fee of venue.fees) {
      legs.push({ venue, fee });
    }
  }

  return legs;
}

async function scanToken({
  provider,
  token,
  blockTag,
  premiumBps,
  stats,
}) {
  console.log(`\n========== WETH/${token.symbol} ==========`);

  let bestRoute = null;
  const positiveRoutes = [];

  const sizes = SIZES.map((size) => ({
    text: size,
    value: ethers.parseEther(size),
  }));

  const legs = buildLegs();

  for (const size of sizes) {
    const routes = [];

    stats.firstLegQuoteAttempts += legs.length;

    const firstResults = await mapWithLimit(
      legs,
      CONCURRENCY,
      async (leg) => {
        const amountOut = await safeQuote(
          provider,
          leg.venue,
          TOKENS.WETH.address,
          token.address,
          size.value,
          leg.fee,
          blockTag,
          stats,
          "first"
        );

        if (!amountOut) return null;

        return { leg, amountOut };
      }
    );

    for (const result of firstResults.filter(Boolean)) {
      for (const secondLeg of legs) {
        if (secondLeg.venue.name === result.leg.venue.name) {
          continue;
        }

        routes.push({
          firstLeg: result.leg,
          secondLeg,
          intermediateAmount: result.amountOut,
          size,
        });
      }
    }

    stats.secondLegQuoteAttempts += routes.length;

    await mapWithLimit(
      routes,
      CONCURRENCY,
      async (route) => {
        const finalAmount = await safeQuote(
          provider,
          route.secondLeg.venue,
          token.address,
          TOKENS.WETH.address,
          route.intermediateAmount,
          route.secondLeg.fee,
          blockTag,
          stats,
          "second"
        );

        if (!finalAmount) return;

        stats.completedRoundTrips++;

        const premium =
          (route.size.value * premiumBps) / BPS;

        const surplus =
          finalAmount - route.size.value - premium;

        const result = {
          pair: token.symbol,
          size: route.size.text,
          firstDex: route.firstLeg.venue.name,
          firstFee: route.firstLeg.fee,
          secondDex: route.secondLeg.venue.name,
          secondFee: route.secondLeg.fee,
          returnedWeth: ethers.formatEther(finalAmount),
          premiumWeth: ethers.formatEther(premium),
          surplusWeth: ethers.formatEther(surplus),
          surplus,
        };

        if (!bestRoute || surplus > bestRoute.surplus) {
          bestRoute = result;
        }

        if (surplus > 0n) {
          positiveRoutes.push(result);
        }
      }
    );
  }

  positiveRoutes.sort((a, b) =>
    a.surplus > b.surplus ? -1 :
    a.surplus < b.surplus ? 1 : 0
  );

  console.log(
    `\nPositive routes for ${token.symbol}: ${positiveRoutes.length}`
  );

  for (const route of positiveRoutes) {
    console.log(
      `${route.size} WETH | ` +
      `${route.firstDex} -> ${route.secondDex} | ` +
      `surplus: ${route.surplusWeth} WETH`
    );
  }

  console.log(`\nBest ${token.symbol} route:`);

  if (bestRoute) {
    console.log(`${bestRoute.firstDex} -> ${bestRoute.secondDex}`);
    console.log(`Size: ${bestRoute.size} WETH`);
    console.log(`Returned: ${bestRoute.returnedWeth} WETH`);
    console.log(`Aave premium: ${bestRoute.premiumWeth} WETH`);
    console.log(`Surplus before gas: ${bestRoute.surplusWeth} WETH`);
  } else {
    console.log("No completed round trips.");
  }

  stats.positiveRoutes += positiveRoutes.length;

  return bestRoute;
}

async function main() {
  const startedAt = Date.now();

  console.log("========== MAINNET DISCOVERY ==========");
  console.log(`RPC concurrency: ${CONCURRENCY}`);
  console.log("Mode: READ-ONLY");
  console.log("No wallet, signing, or transaction submission.");

  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error("Missing ARBITRUM_RPC_URL");
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();

  if (network.chainId !== CHAIN_ID) {
    throw new Error(
      `Wrong network. Expected ${CHAIN_ID}, received ${network.chainId}`
    );
  }

  const blockTag = await provider.getBlockNumber();

  console.log(`Arbitrum block: ${blockTag}`);

  const stats = {
    firstLegQuoteAttempts: 0,
    secondLegQuoteAttempts: 0,
    firstLegFailedQuotes: 0,
    secondLegFailedQuotes: 0,
    failedQuotes: 0,
    completedRoundTrips: 0,
    positiveRoutes: 0,
  };

  console.log("\n========== VERIFYING TOKENS ==========");

  await Promise.all(
    Object.values(TOKENS).map((token) =>
      verifyToken(provider, token)
    )
  );

  console.log("\n========== VERIFYING VENUES ==========");

  await Promise.all(
    VENUES.map((venue) => verifyVenue(provider, venue))
  );

  console.log("\n========== VERIFYING AAVE ==========");

  await requireCode(provider, AAVE_POOL, "Aave V3 Pool");

  const aave = new ethers.Contract(
    AAVE_POOL,
    AAVE_ABI,
    provider
  );

  const premiumBps = await aave.FLASHLOAN_PREMIUM_TOTAL();

  console.log(`Aave premium: ${premiumBps} bps`);

  console.log("\n========== SCANNING ==========");

  const results = [];

  for (const token of [
    TOKENS.USDC,
    TOKENS.USDT0,
    TOKENS.ARB,
  ]) {
    const result = await scanToken({
      provider,
      token,
      blockTag,
      premiumBps,
      stats,
    });

    results.push(result);
  }

  console.log("\n========== FINAL RESULTS ==========");

  console.log(
    `First-leg quote attempts: ${stats.firstLegQuoteAttempts}`
  );
  console.log(
    `Second-leg quote attempts: ${stats.secondLegQuoteAttempts}`
  );
  console.log(
    `Completed round trips: ${stats.completedRoundTrips}`
  );
  console.log(
    `First-leg failures: ${stats.firstLegFailedQuotes}`
  );
  console.log(
    `Second-leg failures: ${stats.secondLegFailedQuotes}`
  );
  console.log(`Total failed quote calls: ${stats.failedQuotes}`);
  console.log(
    `Positive after Aave premium: ${stats.positiveRoutes}`
  );
  console.log(
    `Scan duration: ${((Date.now() - startedAt) / 1000).toFixed(1)} seconds`
  );

  console.log("\nBest routes:");

  for (const result of results.filter(Boolean)) {
    console.log(`${result.pair}: ${result.surplusWeth} WETH`);
  }

  console.log("\nGas is not included in these results.");
  console.log("All results are read-only quotes at one block.");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Discovery failed:", error);
    process.exit(1);
  });
