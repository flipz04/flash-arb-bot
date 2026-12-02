
const { ethers } = require("ethers");
const { quoteMany } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;

const TOKEN_VERIFY_CONCURRENCY = 6;
const PAIR_SCAN_CONCURRENCY = 2;

const QUOTE_BATCH_SIZE = 80;
const RPC_TIMEOUT_MS = 20000;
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

  return Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      () => worker()
    )
  ).then(() => results);
}

async function hasCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(label + " has no contract code");
  }
}

async function verifyToken(provider, candidate) {
  try {
    await hasCode(provider, candidate.address, candidate.symbol);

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
        "symbol mismatch: expected " +
        candidate.symbol +
        ", got " +
        symbol
      );
    }

    if (Number(decimals) !== candidate.decimals) {
      throw new Error(
        "decimals mismatch: expected " +
        candidate.decimals +
        ", got " +
        decimals
      );
    }

    console.log(
      "Verified token: " + symbol +
      " (" + decimals + " decimals)"
    );

    return candidate;
  } catch (error) {
    console.log(
      "Skipping token " +
      candidate.symbol +
      ": " +
      (error.shortMessage || error.message)
    );

    return null;
  }
}

function buildLegs() {
  return VENUES.flatMap((venue) =>
    venue.fees.map((fee) => ({ venue, fee }))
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

function recordQuoteFailure(leg, tokenIn, tokenOut, stats) {
  stats.failedQuotes++;

  if (stats.failedQuotes <= MAX_ERROR_LOGS) {
    console.log(
      "Quote unavailable: " +
      leg.venue.name +
      " " +
      (leg.fee === null ? "Algebra" : leg.fee) +
      " " +
      tokenIn.symbol +
      "->" +
      tokenOut.symbol +
      ": quote failed or returned zero"
    );
  }
}

function formatAmount(amount, token) {
  return ethers.formatUnits(amount, token.decimals);
}

async function scanDirection(
  provider,
  borrowToken,
  intermediateToken,
  size,
  legs,
  blockTag,
  premiumBps,
  stats
) {
  // Quote every first-leg pool in one or more Multicall batches.
  stats.firstLegAttempts += legs.length;

  const firstRequests = legs.map((leg) =>
    buildQuoteRequest(
      leg,
      borrowToken,
      intermediateToken,
      size.amount
    )
  );

  const firstAmounts = await quoteMany(
    provider,
    firstRequests,
    blockTag,
    QUOTE_BATCH_SIZE
  );

  // Retain the highest-output first leg from each exchange.
  const bestByVenue = new Map();

  for (let i = 0; i < firstAmounts.length; i++) {
    const amountOut = firstAmounts[i];
    const leg = legs[i];

    if (amountOut === null || amountOut <= 0n) {
      recordQuoteFailure(
        leg,
        borrowToken,
        intermediateToken,
        stats
      );
      continue;
    }

    stats.successfulQuotes++;

    const previous = bestByVenue.get(leg.venue.name);

    if (!previous || amountOut > previous.amountOut) {
      bestByVenue.set(leg.venue.name, {
        leg,
        amountOut,
      });
    }
  }

  const firstQuotes = [...bestByVenue.values()];

  if (firstQuotes.length < 2) {
    return null;
  }

  // Never build a route that starts and ends on the same exchange.
  const routeJobs = [];

  for (const first of firstQuotes) {
    for (const secondLeg of legs) {
      if (secondLeg.venue.name === first.leg.venue.name) {
        continue;
      }

      routeJobs.push({ first, secondLeg });
    }
  }

  stats.secondLegAttempts += routeJobs.length;

  const secondRequests = routeJobs.map(({ first, secondLeg }) =>
    buildQuoteRequest(
      secondLeg,
      intermediateToken,
      borrowToken,
      first.amountOut
    )
  );

  const secondAmounts = await quoteMany(
    provider,
    secondRequests,
    blockTag,
    QUOTE_BATCH_SIZE
  );

  let bestRoute = null;

  for (let i = 0; i < routeJobs.length; i++) {
    const { first, secondLeg } = routeJobs[i];
    const finalAmount = secondAmounts[i];

    if (finalAmount === null || finalAmount <= 0n) {
      recordQuoteFailure(
        secondLeg,
        intermediateToken,
        borrowToken,
        stats
      );
      continue;
    }

    stats.successfulQuotes++;
    stats.completedRoutes++;

    const premium =
      (size.amount * premiumBps + BPS / 2n) / BPS;

    const surplus =
      finalAmount - size.amount - premium;

    if (surplus > 0n) {
      stats.positiveBeforeGas++;
    }

    if (!bestRoute || surplus > bestRoute.surplus) {
      bestRoute = {
        borrowToken,
        intermediateToken,
        size: size.text,
        firstLeg: first.leg,
        secondLeg,
        finalAmount,
        premium,
        surplus,
      };
    }
  }

  return bestRoute;
}

async function scanPair(
  provider,
  tokenA,
  tokenB,
  legs,
  blockTag,
  premiumBps,
  stats
) {
  console.log(
    "\n========== " +
    tokenA.symbol + "/" + tokenB.symbol +
    " and reverse =========="
  );

  const directions = [
    [tokenA, tokenB],
    [tokenB, tokenA],
  ];

  for (const [borrowToken, intermediateToken] of directions) {
    let bestRoute = null;

    for (const value of borrowToken.sizes) {
      const size = {
        text: value,
        amount: ethers.parseUnits(
          value,
          borrowToken.decimals
        ),
      };

      const route = await scanDirection(
        provider,
        borrowToken,
        intermediateToken,
        size,
        legs,
        blockTag,
        premiumBps,
        stats
      );

      if (
        route &&
        (!bestRoute || route.surplus > bestRoute.surplus)
      ) {
        bestRoute = route;
      }
    }

    if (!bestRoute) {
      console.log(
        "No completed cross-DEX quotes for " +
        borrowToken.symbol + "->" +
        intermediateToken.symbol
      );
      continue;
    }

    console.log(
      "\nBEST " +
      borrowToken.symbol + "->" +
      intermediateToken.symbol + ": " +
      bestRoute.firstLeg.venue.name + " (" +
      (bestRoute.firstLeg.fee === null
        ? "Algebra"
        : bestRoute.firstLeg.fee) +
      ") -> " +
      bestRoute.secondLeg.venue.name + " (" +
      (bestRoute.secondLeg.fee === null
        ? "Algebra"
        : bestRoute.secondLeg.fee) +
      ")"
    );

    console.log(
      "Borrow size: " +
      bestRoute.size + " " + borrowToken.symbol
    );

    console.log(
      "Returned: " +
      formatAmount(bestRoute.finalAmount, borrowToken) +
      " " + borrowToken.symbol
    );

    console.log(
      "Aave premium: " +
      formatAmount(bestRoute.premium, borrowToken) +
      " " + borrowToken.symbol
    );

    console.log(
      "Surplus before gas: " +
      formatAmount(bestRoute.surplus, borrowToken) +
      " " + borrowToken.symbol
    );
  }
}

async function main() {
  const startedAt = Date.now();

  console.log(
    "========== ARBITRUM MAINNET MULTI-PAIR DISCOVERY =========="
  );

  console.log(
    "Mode: READ-ONLY quotes only; no wallet, signing, or transactions."
  );

  console.log(
    "DEX venues: " +
    VENUES.map((venue) => venue.name).join(", ")
  );

  console.log(
    "Candidate token count: " + TOKEN_CANDIDATES.length
  );

  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error("Missing ARBITRUM_RPC_URL");
  }

  const rpcConnection = new ethers.FetchRequest(rpcUrl);
  rpcConnection.timeout = RPC_TIMEOUT_MS;

  const provider = new ethers.JsonRpcProvider(rpcConnection);
  const network = await provider.getNetwork();

  if (network.chainId !== CHAIN_ID) {
    throw new Error(
      "Wrong network: expected Arbitrum chain 42161, got " +
      network.chainId
    );
  }

  const blockTag = await provider.getBlockNumber();

  console.log("Pinned quote block: " + blockTag);

  const stats = {
    firstLegAttempts: 0,
    secondLegAttempts: 0,
    successfulQuotes: 0,
    failedQuotes: 0,
    completedRoutes: 0,
    positiveBeforeGas: 0,
  };

  console.log("\n========== VERIFY TOKENS ==========");

  const verified = (
    await mapWithLimit(
      TOKEN_CANDIDATES,
      TOKEN_VERIFY_CONCURRENCY,
      (token) => verifyToken(provider, token)
    )
  ).filter(Boolean);

  if (verified.length < 2) {
    throw new Error(
      "Fewer than two candidate tokens passed on-chain verification."
    );
  }

  console.log(
    "\nVerified " +
    verified.length +
    " tokens: " +
    verified.map((token) => token.symbol).join(", ")
  );

  console.log("\n========== VERIFY QUOTERS AND AAVE ==========");

  await Promise.all(
    VENUES.map((venue) =>
      hasCode(provider, venue.quoter, venue.name + " quoter")
    )
  );

  await hasCode(provider, AAVE_POOL, "Aave V3 Pool");

  const aave = new ethers.Contract(
    AAVE_POOL,
    AAVE_ABI,
    provider
  );

  const premiumBps = await aave.FLASHLOAN_PREMIUM_TOTAL();

  console.log(
    "Aave flash-loan premium: " + premiumBps + " bps"
  );

  const legs = buildLegs();
  const pairs = [];

  for (let i = 0; i < verified.length; i++) {
    for (let j = i + 1; j < verified.length; j++) {
      pairs.push([verified[i], verified[j]]);
    }
  }

  console.log(
    "\n========== SCAN " +
    pairs.length +
    " TOKEN PAIRS (" +
    pairs.length * 2 +
    " DIRECTIONS) =========="
  );

  await mapWithLimit(
    pairs,
    PAIR_SCAN_CONCURRENCY,
    async ([tokenA, tokenB], index) => {
      const pairStarted = Date.now();

      console.log(
        "\nStarting pair " +
        (index + 1) + "/" + pairs.length + ": " +
        tokenA.symbol + "/" + tokenB.symbol
      );

      await scanPair(
        provider,
        tokenA,
        tokenB,
        legs,
        blockTag,
        premiumBps,
        stats
      );

      console.log(
        "Finished pair " +
        (index + 1) + "/" + pairs.length +
        " in " +
        ((Date.now() - pairStarted) / 1000).toFixed(1) +
        " seconds"
      );
    }
  );

  console.log("\n========== SCAN SUMMARY ==========");

  console.log("Verified assets: " + verified.length);
  console.log("Unordered token pairs: " + pairs.length);
  console.log("Pair directions: " + pairs.length * 2);

  console.log(
    "First-leg quote attempts: " + stats.firstLegAttempts
  );

  console.log(
    "Second-leg quote attempts: " + stats.secondLegAttempts
  );

  console.log(
    "Successful quote calls: " + stats.successfulQuotes
  );

  console.log(
    "Failed quote calls: " + stats.failedQuotes
  );

  console.log(
    "Completed round-trip routes: " + stats.completedRoutes
  );

  console.log(
    "Routes positive after Aave premium but before gas: " +
    stats.positiveBeforeGas
  );

  console.log(
    "Duration: " +
    ((Date.now() - startedAt) / 1000).toFixed(1) +
    " seconds"
  );

  console.log(
    "IMPORTANT: gas, execution races, liquidity depth beyond " +
    "the quoted size, and Aave reserve eligibility are not " +
    "fully validated here."
  );

  console.log(
    "These are read-only quotes at one block, not executable-profit claims."
  );
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Discovery failed:", error);
    process.exit(1);
  });
