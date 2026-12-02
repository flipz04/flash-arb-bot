const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;

const ADDRESSES = {
  WETH: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  USDC: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  AAVE_POOL: "0x794a61358d6845594f94dc1db02a252b5b4814ad",
  UNISWAP_QUOTER: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
  PANCAKE_QUOTER: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
  SUSHI_QUOTER: "0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1",
  CAMELOT_QUOTER: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
};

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

async function main() {
  const rpcUrl =
    process.env.ARBITRUM_RPC_URL ||
    "https://arb1.arbitrum.io/rpc";

  console.log("========================================");
  console.log("ARBITRUM ONE CROSS-DEX DISCOVERY");
  console.log("UNISWAP + PANCAKESWAP + SUSHISWAP + CAMELOT");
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
    ["USDC token", ADDRESSES.USDC],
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

  const usdc = new ethers.Contract(
    ADDRESSES.USDC,
    ERC20_ABI,
    provider
  );

  const [
    wethSymbol,
    wethDecimals,
    usdcSymbol,
    usdcDecimals,
  ] = await Promise.all([
    weth.symbol(),
    weth.decimals(),
    usdc.symbol(),
    usdc.decimals(),
  ]);

  if (
    wethSymbol !== "WETH" ||
    Number(wethDecimals) !== 18 ||
    usdcSymbol !== "USDC" ||
    Number(usdcDecimals) !== 6
  ) {
    throw new Error("Token identity or decimals verification failed.");
  }

  console.log(`Tokens verified: ${wethSymbol}/${usdcSymbol}`);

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

  let attemptedRoutes = 0;
  let completedRoutes = 0;
  let failedQuotes = 0;

  const positiveRoutes = [];
  const errors = [];
  let bestRoute = null;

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
      failedQuotes++;

      if (errors.length < 10) {
        errors.push(
          `${leg.label}: ${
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

    console.log(`\n========== ${size} WETH ==========`);

    // Quote every venue from WETH to USDC once.
    const firstLegQuotes = [];

    for (const leg of legs) {
      const amountOut = await safeQuote(
        leg,
        ADDRESSES.WETH,
        ADDRESSES.USDC,
        amountIn
      );

      if (amountOut !== null) {
        firstLegQuotes.push({ leg, amountOut });
      }
    }

    // Test every return venue except the venue used on leg one.
    for (const first of firstLegQuotes) {
      for (const secondLeg of legs) {
        if (first.leg.name === secondLeg.name) {
          continue;
        }

        attemptedRoutes++;

        const returned = await safeQuote(
          secondLeg,
          ADDRESSES.USDC,
          ADDRESSES.WETH,
          first.amountOut
        );

        if (returned === null) {
          continue;
        }

        completedRoutes++;

        const edge = returned - amountIn - premium;

        const route = {
          size,
          name: `${first.leg.label} -> ${secondLeg.label}`,
          returned,
          premium,
          edge,
        };

        if (edge > 0n) {
          positiveRoutes.push(route);
        }

        if (bestRoute === null || edge > bestRoute.edge) {
          bestRoute = route;
        }
      }
    }
  }

  console.log("\n========================================");
  console.log("DISCOVERY RESULTS");
  console.log("========================================");

  console.log(`Comparison block: ${blockTag}`);
  console.log(`Routes attempted: ${attemptedRoutes}`);
  console.log(`Completed round trips: ${completedRoutes}`);
  console.log(`Failed individual quotes: ${failedQuotes}`);
  console.log(`Positive after Aave premium: ${positiveRoutes.length}`);

  if (bestRoute) {
    console.log("\nBEST OBSERVED ROUTE");
    console.log(`Size: ${bestRoute.size} WETH`);
    console.log(`Route: ${bestRoute.name}`);
    console.log(`Returned: ${format(bestRoute.returned, 18)} WETH`);
    console.log(`Aave premium: ${format(bestRoute.premium, 18)} WETH`);
    console.log(
      `Surplus before gas: ${format(bestRoute.edge, 18)} WETH`
    );
  }

  if (positiveRoutes.length > 0) {
    positiveRoutes.sort((a, b) =>
      a.edge > b.edge ? -1 : a.edge < b.edge ? 1 : 0
    );

    console.log("\nPOSITIVE ROUTES");

    for (const route of positiveRoutes.slice(0, 10)) {
      console.log(
        `${route.size} WETH | ${route.name} | ` +
        `${format(route.edge, 18)} WETH before gas`
      );
    }
  } else {
    console.log("\nNo routes cleared the Aave premium.");
  }

  if (errors.length > 0) {
    console.log("\nSAMPLE QUOTE ERRORS");

    for (const error of errors) {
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
