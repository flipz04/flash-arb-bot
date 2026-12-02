
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;
const CONCURRENCY = 6;

const ADDRESSES = {
  WETH: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  AAVE_POOL: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
  UNISWAP_QUOTER: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
  PANCAKE_QUOTER: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  SUSHI_QUOTER: "0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1",
  CAMELOT_QUOTER: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
};

const TOKENS = [
  {
    name: "USDC",
    address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    expectedSymbol: "USDC",
    decimals: 6,
  },
  {
    name: "USDT0",
    address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
    expectedSymbol: "USD₮0",
    decimals: 6,
  },
  {
    name: "ARB",
    address: "0x912ce59144191c1204e64559fe8253a0e49e6548",
    expectedSymbol: "ARB",
    decimals: 18,
  },
];

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
  "function getReservesList() view returns (address[])",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const SIZES = ["0.001", "0.005", "0.01", "0.025", "0.05"];

const VENUES = [
  {
    name: "Uniswap V3",
    type: "V3",
    quoter: ADDRESSES.UNISWAP_QUOTER,
    fees: [500, 3000, 10000],
  },
  {
    name: "PancakeSwap V3",
    type: "V3",
    quoter: ADDRESSES.PANCAKE_QUOTER,
    fees: [100, 500, 2500, 10000],
  },
  {
    name: "SushiSwap V3",
    type: "V3",
    quoter: ADDRESSES.SUSHI_QUOTER,
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "Camelot Algebra",
    type: "ALGEBRA",
    quoter: ADDRESSES.CAMELOT_QUOTER,
    fees: [null],
  },
];

function makeLegs() {
  return VENUES.flatMap((venue) =>
    venue.fees.map((fee) => ({
      ...venue,
      fee,
      label:
        fee === null
          ? venue.name
          : `${venue.name} ${fee} (${fee / 10000}%)`,
    }))
  );
}

// Run independent RPC requests with a fixed concurrency limit.
async function mapWithLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;

      if (index >= items.length) {
        return;
      }

      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      () => worker()
    )
  );

  return results;
}

async function requireCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(`${label} has no contract code: ${address}`);
  }

  console.log(`Verified ${label}: ${address}`);
}

async function quoteLeg(
  provider,
  leg,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag
) {
  if (leg.type === "V3") {
    return quoteV3(
      provider,
      leg.quoter,
      tokenIn,
      tokenOut,
      leg.fee,
      amountIn,
      blockTag
    );
  }

  return quoteAlgebra(
    provider,
    leg.quoter,
    tokenIn,
    tokenOut,
    amountIn,
    blockTag
  );
}

function format(amount, decimals) {
  return ethers.formatUnits(amount, decimals);
}

async function verifyToken(provider, token) {
  await requireCode(provider, token.address, `${token.name} token`);

  const contract = new ethers.Contract(
    token.address,
    ERC20_ABI,
    provider
  );

  const [symbol, decimals] = await Promise.all([
    contract.symbol(),
    contract.decimals(),
  ]);

  if (
    symbol !== token.expectedSymbol ||
    Number(decimals) !== token.decimals
  ) {
    throw new Error(
      `${token.name} verification failed. ` +
      `Expected ${token.expectedSymbol}/${token.decimals}, ` +
      `received ${symbol}/${decimals}.`
    );
  }

  console.log(
    `Verified token metadata: ${symbol}, ${decimals} decimals`
  );
}

async function scanToken(
  provider,
  token,
  legs,
  blockTag,
  premiumBps,
  stats
) {
  console.log("\n========================================");
  console.log(`SCANNING WETH/${token.name}`);
  console.log("========================================");

  let bestRoute = null;
  const positiveRoutes = [];

  async function safeQuote(leg, tokenIn, tokenOut, amountIn) {
    try {
      const result = await quoteLeg(
        provider,
        leg,
        tokenIn,
        tokenOut,
        amountIn,
        blockTag
      );

      if (result <= 0n) {
        throw new Error("Quote returned zero.");
      }

      return result;
    } catch (error) {
      stats.failedQuotes++;

      if (stats.errors.length < 15) {
        stats.errors.push(
          `${token.name} | ${leg.label}: ${
            error.shortMessage || error.reason || error.message
          }`
        );
      }

      return null;
    }
  }

  for (const size of SIZES) {
    const amountIn = ethers.parseUnits(size, 18);
    const premium =
      (amountIn * premiumBps + BPS - 1n) / BPS;

    console.log(`\n--- ${size} WETH ---`);

    // First-leg quotes run concurrently.
    const firstResults = await mapWithLimit(
      legs,
      CONCURRENCY,
      async (leg) => {
        const amountOut = await safeQuote(
          leg,
          ADDRESSES.WETH,
          token.address,
          amountIn
        );

        return amountOut === null
          ? null
          : { leg, amountOut };
      }
    );

    const firstLegQuotes = firstResults.filter(Boolean);

    // Build all valid cross-exchange round trips.
    const routes = firstLegQuotes.flatMap((first) =>
      legs
        .filter(
          (secondLeg) => first.leg.name !== secondLeg.name
        )
        .map((secondLeg) => ({
          first,
          secondLeg,
        }))
    );

    stats.attemptedRoutes += routes.length;

    // Second-leg quotes also run concurrently.
    await mapWithLimit(
      routes,
      CONCURRENCY,
      async ({ first, secondLeg }) => {
        const returned = await safeQuote(
          secondLeg,
          token.address,
          ADDRESSES.WETH,
          first.amountOut
        );

        if (returned === null) {
          return;
        }

        stats.completedRoutes++;

        const edge = returned - amountIn - premium;

        const route = {
          token: token.name,
          size,
          name: `${first.leg.label} -> ${secondLeg.label}`,
          returned,
          premium,
          edge,
        };

        if (edge > 0n) {
          positiveRoutes.push(route);
          stats.positiveRoutes++;
        }

        if (bestRoute === null || edge > bestRoute.edge) {
          bestRoute = route;
        }
      }
    );
  }

  if (bestRoute) {
    console.log(`\nBEST WETH/${token.name} ROUTE`);
    console.log(`Size: ${bestRoute.size} WETH`);
    console.log(`Route: ${bestRoute.name}`);
    console.log(`Returned: ${format(bestRoute.returned, 18)} WETH`);
    console.log(`Aave premium: ${format(bestRoute.premium, 18)} WETH`);
    console.log(
      `Surplus before gas: ${format(bestRoute.edge, 18)} WETH`
    );
  } else {
    console.log(`No completed round trips for WETH/${token.name}.`);
  }

  return { bestRoute, positiveRoutes };
}

async function main() {
  const rpcUrl =
    process.env.ARBITRUM_RPC_URL ||
    "https://arb1.arbitrum.io/rpc";

  console.log("========================================");
  console.log("ARBITRUM MULTI-PAIR CROSS-DEX DISCOVERY");
  console.log("UNISWAP + PANCAKESWAP + SUSHISWAP + CAMELOT");
  console.log("PAIRS: WETH/USDC, WETH/USDT0, WETH/ARB");
  console.log(`RPC CONCURRENCY: ${CONCURRENCY}`);
  console.log("READ ONLY - NO TRANSACTIONS");
  console.log("========================================");

  console.log(
    `RPC: ${
      process.env.ARBITRUM_RPC_URL
        ? "custom environment URL"
        : "official public Arbitrum One endpoint"
    }`
  );

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();

  if (network.chainId !== CHAIN_ID) {
    throw new Error(
      `Wrong network. Expected 42161, received ${network.chainId}.`
    );
  }

  const blockTag = await provider.getBlockNumber();

  console.log("Connected to Arbitrum One.");
  console.log(`Comparison block: ${blockTag}`);

  const contracts = [
    ["WETH token", ADDRESSES.WETH],
    ["Aave V3 Pool", ADDRESSES.AAVE_POOL],
    ["Uniswap V3 Quoter", ADDRESSES.UNISWAP_QUOTER],
    ["PancakeSwap V3 Quoter", ADDRESSES.PANCAKE_QUOTER],
    ["SushiSwap V3 Quoter", ADDRESSES.SUSHI_QUOTER],
    ["Camelot Algebra Quoter", ADDRESSES.CAMELOT_QUOTER],
  ];

  for (const [label, address] of contracts) {
    await requireCode(provider, address, label);
  }

  const weth = new ethers.Contract(
    ADDRESSES.WETH,
    ERC20_ABI,
    provider
  );

  const [wethSymbol, wethDecimals] = await Promise.all([
    weth.symbol(),
    weth.decimals(),
  ]);

  if (wethSymbol !== "WETH" || Number(wethDecimals) !== 18) {
    throw new Error("WETH identity or decimals verification failed.");
  }

  console.log(`Verified borrowed asset: ${wethSymbol}`);

  for (const token of TOKENS) {
    await verifyToken(provider, token);
  }

  const aave = new ethers.Contract(
    ADDRESSES.AAVE_POOL,
    AAVE_ABI,
    provider
  );

  const [premiumBps, reserves] = await Promise.all([
    aave.FLASHLOAN_PREMIUM_TOTAL({ blockTag }),
    aave.getReservesList({ blockTag }),
  ]);

  const wethListed = reserves.some(
    (address) =>
      address.toLowerCase() === ADDRESSES.WETH.toLowerCase()
  );

  if (!wethListed) {
    throw new Error("WETH is not listed in Aave's reserve list.");
  }

  console.log(`Aave flash-loan premium: ${premiumBps} bps`);

  const legs = makeLegs();

  const stats = {
    attemptedRoutes: 0,
    completedRoutes: 0,
    failedQuotes: 0,
    positiveRoutes: 0,
    errors: [],
  };

  const pairResults = [];

  for (const token of TOKENS) {
    const result = await scanToken(
      provider,
      token,
      legs,
      blockTag,
      premiumBps,
      stats
    );

    pairResults.push({
      token: token.name,
      ...result,
    });
  }

  console.log("\n========================================");
  console.log("DISCOVERY RESULTS");
  console.log("========================================");

  console.log(`Comparison block: ${blockTag}`);
  console.log(`Trading pairs scanned: ${TOKENS.length}`);
  console.log(`Routes attempted: ${stats.attemptedRoutes}`);
  console.log(`Completed round trips: ${stats.completedRoutes}`);
  console.log(`Failed individual quotes: ${stats.failedQuotes}`);
  console.log(`Positive after Aave premium: ${stats.positiveRoutes}`);

  console.log("\nPAIR SUMMARY");

  for (const result of pairResults) {
    if (!result.bestRoute) {
      console.log(`${result.token}: no completed routes`);
      continue;
    }

    console.log(
      `${result.token}: best surplus ` +
      `${format(result.bestRoute.edge, 18)} WETH before gas`
    );
  }

  const allPositive = pairResults
    .flatMap((result) => result.positiveRoutes)
    .sort((a, b) =>
      a.edge > b.edge ? -1 : a.edge < b.edge ? 1 : 0
    );

  if (allPositive.length > 0) {
    console.log("\nTOP POSITIVE ROUTES");

    for (const route of allPositive.slice(0, 10)) {
      console.log(
        `${route.token} | ${route.size} WETH | ${route.name} | ` +
        `${format(route.edge, 18)} WETH before gas`
      );
    }
  } else {
    console.log("\nNo routes cleared the Aave premium.");
  }

  if (stats.errors.length > 0) {
    console.log("\nSAMPLE QUOTE ERRORS");

    for (const error of stats.errors) {
      console.log(`- ${error}`);
    }
  }

  console.log("\n========================================");
  console.log("Gas costs are NOT included.");
  console.log("Positive surplus is NOT guaranteed profit.");
  console.log("No wallet, signing, or transaction submission.");
  console.log("========================================");
}

main().catch((error) => {
  console.error("Discovery failed:", error.stack || error);
  process.exit(1);
});
