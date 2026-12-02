
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;
const CONCURRENCY = 6;
const MAX_ERROR_LOGS = 20;

const AAVE_POOL = "0x794a61358d6845594f94dc1db02a252b5b4814ad";

// Candidate Arbitrum assets. Each candidate is verified on-chain.
// Invalid candidates are skipped rather than stopping the entire scan.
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

async function safeQuote(
  provider,
  leg,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag,
  stats
) {
  try {
    const amountOut =
      leg.venue.type === "ALGEBRA"
        ? await quoteAlgebra(
            provider,
            leg.venue.quoter,
            tokenIn.address,
            tokenOut.address,
            amountIn,
            blockTag
          )
        : await quoteV3(
            provider,
            leg.venue.quoter,
            tokenIn.address,
            tokenOut.address,
            leg.fee,
            amountIn,
            blockTag
          );

    if (amountOut <= 0n) {
      throw new Error("zero output");
    }

    stats.successfulQuotes++;
    return amountOut;
  } catch (error) {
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
        ": " +
        (error.shortMessage || error.message)
      );
    }

    return null;
  }
}

function formatAmount(amount, token) {
  return ethers.formatUnits(amount, token.decimals);
}

async function scanPair(
  provider,
  tokenIn,
  tokenOut,
  legs,
  blockTag,
  premiumBps,
  stats
) {
  console.log(
    "\n========== " +
    tokenIn.symbol +
    "/" +
    tokenOut.symbol +
    " and reverse =========="
  );

  const directions = [
    [tokenIn, tokenOut],
    [tokenOut, tokenIn],
  ];

  for (const [borrowToken, intermediateToken] of directions) {
    let bestRoute = null;

    const sizes = borrowToken.sizes.map((value) => ({
      text: value,
      amount: ethers.parseUnits(
        value,
        borrowToken.decimals
      ),
    }));

    for (const size of sizes) {
      stats.firstLegAttempts += legs.length;

      const firstQuotes = await mapWithLimit(
        legs,
        CONCURRENCY,
        async (leg) => {
          const amountOut = await safeQuote(
            provider,
            leg,
            borrowToken,
            intermediateToken,
            size.amount,
            blockTag,
            stats
          );

          return amountOut === null
            ? null
            : { leg, amountOut };
        }
      );

      const validFirstQuotes = firstQuotes.filter(Boolean);
      const routeJobs = [];

      for (const first of validFirstQuotes) {
        // Include same-DEX and cross-DEX routes.
        for (const secondLeg of legs) {
          routeJobs.push({
            first,
            secondLeg,
          });
        }
      }

      stats.secondLegAttempts += routeJobs.length;

      await mapWithLimit(
        routeJobs,
        CONCURRENCY,
        async ({ first, secondLeg }) => {
          const finalAmount = await safeQuote(
            provider,
            secondLeg,
            intermediateToken,
            borrowToken,
            first.amountOut,
            blockTag,
            stats
          );

          if (finalAmount === null) return;

          stats.completedRoutes++;

          const premium =
            (size.amount * premiumBps) / BPS;

          const surplus =
            finalAmount -
            size.amount -
            premium;

          const result = {
            borrowToken,
            intermediateToken,
            size: size.text,
            firstLeg: first.leg,
            secondLeg,
            finalAmount,
            premium,
            surplus,
          };

          if (
            bestRoute === null ||
            surplus > bestRoute.surplus
          ) {
            bestRoute = result;
          }

          if (surplus > 0n) {
            stats.positiveBeforeGas++;
          }
        }
      );
    }

    if (!bestRoute) {
      console.log(
        "No completed quotes for " +
        borrowToken.symbol +
        "->" +
        intermediateToken.symbol
      );

      continue;
    }

    const route = bestRoute;

    console.log(
      "\nBEST " +
      borrowToken.symbol +
      "->" +
      intermediateToken.symbol +
      ": " +
      route.firstLeg.venue.name +
      " (" +
      (route.firstLeg.fee === null
        ? "Algebra"
        : route.firstLeg.fee) +
      ") -> " +
      route.secondLeg.venue.name +
      " (" +
      (route.secondLeg.fee === null
        ? "Algebra"
        : route.secondLeg.fee) +
      ")"
    );

    console.log(
      "Borrow size: " +
      route.size +
      " " +
      borrowToken.symbol
    );

    console.log(
      "Returned: " +
      formatAmount(route.finalAmount, borrowToken) +
      " " +
      borrowToken.symbol
    );

    console.log(
      "Aave premium: " +
      formatAmount(route.premium, borrowToken) +
      " " +
      borrowToken.symbol
    );

    console.log(
      "Surplus before gas: " +
      formatAmount(route.surplus, borrowToken) +
      " " +
      borrowToken.symbol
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
    "Candidate token count: " +
    TOKEN_CANDIDATES.length
  );

  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error("Missing ARBITRUM_RPC_URL");
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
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
      CONCURRENCY,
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
      hasCode(
        provider,
        venue.quoter,
        venue.name + " quoter"
      )
    )
  );

  await hasCode(provider, AAVE_POOL, "Aave V3 Pool");

  const aave = new ethers.Contract(
    AAVE_POOL,
    AAVE_ABI,
    provider
  );

  const premiumBps =
    await aave.FLASHLOAN_PREMIUM_TOTAL();

  console.log(
    "Aave flash-loan premium: " +
    premiumBps +
    " bps"
  );

  const legs = buildLegs();
  const pairs = [];

  // Generate every unique pair automatically.
  for (let i = 0; i < verified.length; i++) {
    for (let j = i + 1; j < verified.length; j++) {
      pairs.push([
        verified[i],
        verified[j],
      ]);
    }
  }

  console.log(
    "\n========== SCAN " +
    pairs.length +
    " TOKEN PAIRS (" +
    pairs.length * 2 +
    " DIRECTIONS) =========="
  );

  for (const [tokenA, tokenB] of pairs) {
    await scanPair(
      provider,
      tokenA,
      tokenB,
      legs,
      blockTag,
      premiumBps,
      stats
    );
  }

  console.log("\n========== SCAN SUMMARY ==========");

  console.log(
    "Verified assets: " + verified.length
  );

  console.log(
    "Unordered token pairs: " + pairs.length
  );

  console.log(
    "Pair directions: " + pairs.length * 2
  );

  console.log(
    "First-leg quote attempts: " +
    stats.firstLegAttempts
  );

  console.log(
    "Second-leg quote attempts: " +
    stats.secondLegAttempts
  );

  console.log(
    "Successful quote calls: " +
    stats.successfulQuotes
  );

  console.log(
    "Failed quote calls: " +
    stats.failedQuotes
  );

  console.log(
    "Completed round-trip routes: " +
    stats.completedRoutes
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
    "IMPORTANT: gas, execution races, liquidity depth beyond the quoted size, and Aave reserve eligibility are not fully validated here."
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
