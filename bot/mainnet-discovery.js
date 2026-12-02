
require("dotenv").config();

const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;
const BPS = 10000n;
const MAX_ERROR_LOGS = 15;

const AAVE_POOL = "0x794a61358d6845594f94dc1db02a252b5b4814ad";

const TOKEN_CANDIDATES = [
  {
    symbol: "WETH",
    address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
    decimals: 18,
    sizes: ["0.01", "0.05"],
  },
  {
    symbol: "USDC",
    address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    decimals: 6,
    sizes: ["100", "500"],
  },
  {
    symbol: "ARB",
    address: "0x912ce59144191c1204e64559fe8253a0e49e6548",
    decimals: 18,
    sizes: ["100", "500"],
  },
  {
    symbol: "USDC.e",
    address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8",
    decimals: 6,
    sizes: ["100", "500"],
  },
];

const VENUES = [
  {
    name: "Uniswap V3",
    type: "V3",
    quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    fees: [500, 3000, 10000],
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

async function requireCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(`${label} has no contract code: ${address}`);
  }
}

async function verifyToken(provider, candidate) {
  await requireCode(
    provider,
    candidate.address,
    candidate.symbol
  );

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
      `${candidate.symbol}: expected symbol ${candidate.symbol}, got ${symbol}`
    );
  }

  if (Number(decimals) !== candidate.decimals) {
    throw new Error(
      `${candidate.symbol}: expected ${candidate.decimals} decimals, got ${decimals}`
    );
  }

  console.log(
    `Verified ${symbol}: ${decimals} decimals at ${candidate.address}`
  );

  return candidate;
}

function buildLegs() {
  return VENUES.flatMap((venue) =>
    venue.fees.map((fee) => ({
      venue,
      fee,
    }))
  );
}

async function quoteLeg(
  provider,
  leg,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag
) {
  let amountOut;

  if (leg.venue.type === "V3") {
    amountOut = await quoteV3(
      provider,
      leg.venue.quoter,
      tokenIn.address,
      tokenOut.address,
      leg.fee,
      amountIn,
      blockTag
    );
  } else if (leg.venue.type === "ALGEBRA") {
    amountOut = await quoteAlgebra(
      provider,
      leg.venue.quoter,
      tokenIn.address,
      tokenOut.address,
      amountIn,
      blockTag
    );
  } else {
    throw new Error(`Unsupported venue: ${leg.venue.type}`);
  }

  if (amountOut <= 0n) {
    throw new Error("DEX returned zero output.");
  }

  return amountOut;
}

function calculatePremium(amount, premiumBps) {
  // Aave PercentageMath.percentMul uses half-up rounding.
  return (
    amount * premiumBps + 5000n
  ) / BPS;
}

function formatAmount(amount, token) {
  return ethers.formatUnits(amount, token.decimals);
}

function describeLeg(leg) {
  const fee =
    leg.fee === null
      ? "Algebra"
      : `fee ${leg.fee}`;

  return `${leg.venue.name} (${fee})`;
}

async function scanDirection({
  provider,
  borrowToken,
  intermediateToken,
  legs,
  blockTag,
  premiumBps,
  stats,
}) {
  let bestRoute = null;

  for (const sizeText of borrowToken.sizes) {
    const amountIn = ethers.parseUnits(
      sizeText,
      borrowToken.decimals
    );

    const premium = calculatePremium(
      amountIn,
      premiumBps
    );

    for (const firstLeg of legs) {
      let intermediateOut;

      try {
        stats.quoteAttempts++;

        intermediateOut = await quoteLeg(
          provider,
          firstLeg,
          borrowToken,
          intermediateToken,
          amountIn,
          blockTag
        );

        stats.successfulQuotes++;
      } catch (error) {
        stats.failedQuotes++;

        if (stats.failedQuotes <= MAX_ERROR_LOGS) {
          console.log(
            `Quote failed: ${borrowToken.symbol}->${intermediateToken.symbol}, ` +
            `${describeLeg(firstLeg)}: ` +
            `${error.shortMessage || error.message}`
          );
        }

        continue;
      }

      for (const secondLeg of legs) {
        let finalOut;

        try {
          stats.quoteAttempts++;

          finalOut = await quoteLeg(
            provider,
            secondLeg,
            intermediateToken,
            borrowToken,
            intermediateOut,
            blockTag
          );

          stats.successfulQuotes++;
        } catch (error) {
          stats.failedQuotes++;

          if (stats.failedQuotes <= MAX_ERROR_LOGS) {
            console.log(
              `Quote failed: ${intermediateToken.symbol}->${borrowToken.symbol}, ` +
              `${describeLeg(secondLeg)}: ` +
              `${error.shortMessage || error.message}`
            );
          }

          continue;
        }

        stats.completedRoutes++;

        const surplus =
          finalOut - amountIn - premium;

        const result = {
          borrowToken,
          intermediateToken,
          sizeText,
          amountIn,
          intermediateOut,
          finalOut,
          premium,
          surplus,
          firstLeg,
          secondLeg,
        };

        if (
          bestRoute === null ||
          result.surplus > bestRoute.surplus
        ) {
          bestRoute = result;
        }

        if (surplus > 0n) {
          stats.positiveBeforeGas++;
        }
      }
    }
  }

  if (!bestRoute) {
    console.log(
      `No completed routes for ${borrowToken.symbol}->${intermediateToken.symbol}`
    );
    return;
  }

  printBestRoute(bestRoute);
}

function printBestRoute(route) {
  const token = route.borrowToken;

  console.log("\n----------------------------------------");
  console.log(
    `BEST ROUTE: ${token.symbol}->${route.intermediateToken.symbol}->${token.symbol}`
  );

  console.log(
    `Borrow amount: ${route.sizeText} ${token.symbol}`
  );

  console.log(
    `First leg: ${describeLeg(route.firstLeg)}`
  );

  console.log(
    `Second leg: ${describeLeg(route.secondLeg)}`
  );

  console.log(
    `Intermediate received: ${formatAmount(
      route.intermediateOut,
      route.intermediateToken
    )} ${route.intermediateToken.symbol}`
  );

  console.log(
    `Final returned: ${formatAmount(
      route.finalOut,
      token
    )} ${token.symbol}`
  );

  console.log(
    `Aave premium: ${formatAmount(
      route.premium,
      token
    )} ${token.symbol}`
  );

  console.log(
    `Surplus before gas: ${formatAmount(
      route.surplus,
      token
    )} ${token.symbol}`
  );

  console.log(
    route.surplus > 0n
      ? "STATUS: POSITIVE BEFORE GAS"
      : "STATUS: NOT PROFITABLE BEFORE GAS"
  );

  console.log("----------------------------------------");
}

async function main() {
  const startedAt = Date.now();

  console.log("========================================");
  console.log("ARBITRUM ONE READ-ONLY ROUTE DISCOVERY");
  console.log("========================================");
  console.log("Chain ID required: 42161");
  console.log("No wallet or private key is used.");
  console.log("No transactions will be submitted.");

  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error(
      "ARBITRUM_RPC_URL is missing from your environment."
    );
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);

  try {
    const network = await provider.getNetwork();

    if (network.chainId !== CHAIN_ID) {
      throw new Error(
        `Wrong network. Expected 42161, received ${network.chainId}.`
      );
    }

    console.log("\nConnected to Arbitrum One.");

    const blockTag = await provider.getBlockNumber();

    console.log(`Pinned quote block: ${blockTag}`);

    console.log("\nVerifying Aave V3 Pool...");

    await requireCode(
      provider,
      AAVE_POOL,
      "Aave V3 Pool"
    );

    const aave = new ethers.Contract(
      AAVE_POOL,
      AAVE_ABI,
      provider
    );

    const premiumBps =
      await aave.FLASHLOAN_PREMIUM_TOTAL({
        blockTag,
      });

    console.log(
      `Aave flash-loan premium: ${premiumBps} bps`
    );

    console.log("\nVerifying DEX quoters...");

    for (const venue of VENUES) {
      await requireCode(
        provider,
        venue.quoter,
        `${venue.name} quoter`
      );

      console.log(
        `${venue.name} quoter verified: ${venue.quoter}`
      );
    }

    console.log("\nVerifying tokens...");

    const verifiedTokens = [];

    for (const candidate of TOKEN_CANDIDATES) {
      try {
        const token = await verifyToken(
          provider,
          candidate
        );

        verifiedTokens.push(token);
      } catch (error) {
        console.log(
          `Skipping ${candidate.symbol}: ${error.shortMessage || error.message}`
        );
      }
    }

    const weth = verifiedTokens.find(
      (token) => token.symbol === "WETH"
    );

    if (!weth) {
      throw new Error(
        "WETH verification failed. Cannot continue."
      );
    }

    const otherTokens = verifiedTokens.filter(
      (token) => token.address.toLowerCase() !== weth.address.toLowerCase()
    );

    if (otherTokens.length === 0) {
      throw new Error(
        "No other tokens passed verification."
      );
    }

    const legs = buildLegs();

    const stats = {
      quoteAttempts: 0,
      successfulQuotes: 0,
      failedQuotes: 0,
      completedRoutes: 0,
      positiveBeforeGas: 0,
    };

    console.log("\n========================================");
    console.log("STARTING WETH-BASED ROUTE SCANS");
    console.log("========================================");

    for (const token of otherTokens) {
      console.log(
        `\nScanning WETH / ${token.symbol}...`
      );

      await scanDirection({
        provider,
        borrowToken: weth,
        intermediateToken: token,
        legs,
        blockTag,
        premiumBps,
        stats,
      });

      await scanDirection({
        provider,
        borrowToken: token,
        intermediateToken: weth,
        legs,
        blockTag,
        premiumBps,
        stats,
      });
    }

    console.log("\n========================================");
    console.log("SCAN SUMMARY");
    console.log("========================================");

    console.log(
      `Verified tokens: ${verifiedTokens.length}`
    );

    console.log(
      `Quote attempts: ${stats.quoteAttempts}`
    );

    console.log(
      `Successful quotes: ${stats.successfulQuotes}`
    );

    console.log(
      `Failed quotes: ${stats.failedQuotes}`
    );

    console.log(
      `Completed round-trip routes: ${stats.completedRoutes}`
    );

    console.log(
      `Positive after Aave premium, before gas: ${stats.positiveBeforeGas}`
    );

    console.log(
      `Duration: ${((Date.now() - startedAt) / 1000).toFixed(1)} seconds`
    );

    console.log("\nIMPORTANT:");
    console.log(
      "Positive surplus is not proof of net profitability."
    );
    console.log(
      "This discovery scan does not subtract Arbitrum transaction gas."
    );
    console.log(
      "It does not test execution, slippage under changing market conditions, or Aave reserve eligibility."
    );
    console.log(
      "No transaction was signed or submitted."
    );
  } finally {
    provider.destroy();
  }
}

main().catch((error) => {
  console.error(
    "\nDiscovery scan failed:",
    error.shortMessage || error.stack || error
  );

  process.exitCode = 1;
});
