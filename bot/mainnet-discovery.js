const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;

const ADDRESSES = {
  WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
  USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",

  AAVE_POOL: "0x794a61358D6845594F94c1DB02A252b5b4814aD",

  UNISWAP_ROUTER: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  UNISWAP_QUOTER: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",

  CAMELOT_ROUTER: "0x1F721E2E82F6676FCE4eA07A5958cF098D339e18",
  CAMELOT_QUOTER: "0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E",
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
const BPS = 10000n;

async function requireCode(provider, address, label) {
  const code = await provider.getCode(address);

  if (!code || code === "0x") {
    throw new Error(`${label} has no contract code: ${address}`);
  }

  console.log(`Verified ${label}: ${address}`);
}

async function quoteSafely(label, callback) {
  try {
    const amount = await callback();

    if (amount <= 0n) {
      throw new Error("Quote returned zero.");
    }

    return amount;
  } catch (error) {
    console.log(
      `    ${label}: unavailable (${error.shortMessage || error.message})`
    );
    return null;
  }
}

function showAmount(amount, decimals) {
  return ethers.formatUnits(amount, decimals);
}

async function main() {
  const rpcUrl = process.env.ARBITRUM_RPC_URL;

  if (!rpcUrl) {
    throw new Error("ARBITRUM_RPC_URL secret is missing.");
  }

  console.log("========================================");
  console.log("ARBITRUM ONE CROSS-DEX DISCOVERY");
  console.log("READ ONLY - NO TRANSACTIONS");
  console.log("========================================");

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
    ["Uniswap router", ADDRESSES.UNISWAP_ROUTER],
    ["Uniswap Quoter V2", ADDRESSES.UNISWAP_QUOTER],
    ["Camelot router", ADDRESSES.CAMELOT_ROUTER],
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

  const [wethSymbol, wethDecimals, usdcSymbol, usdcDecimals] =
    await Promise.all([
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

  if (
    !reserves.some(
      (address) =>
        address.toLowerCase() === ADDRESSES.WETH.toLowerCase()
    )
  ) {
    throw new Error("WETH is not listed in Aave's reserve list.");
  }

  console.log(`Aave flash-loan premium: ${premiumBps} bps`);

  let successfulRoutes = 0;

  for (const size of SIZES) {
    const amountIn = ethers.parseUnits(size, 18);

    const premium =
      (amountIn * premiumBps + 5000n) / BPS;

    console.log(`\n========== ${size} WETH ==========`);

    const uniswapOut = await quoteSafely(
      "Uniswap WETH -> USDC",
      () =>
        quoteV3(
          provider,
          ADDRESSES.UNISWAP_QUOTER,
          ADDRESSES.WETH,
          ADDRESSES.USDC,
          500,
          amountIn,
          blockTag
        )
    );

    const camelotOut = await quoteSafely(
      "Camelot WETH -> USDC",
      () =>
        quoteAlgebra(
          provider,
          ADDRESSES.CAMELOT_QUOTER,
          ADDRESSES.WETH,
          ADDRESSES.USDC,
          amountIn,
          blockTag
        )
    );

    if (uniswapOut !== null) {
      console.log(
        `  Uniswap output: ${showAmount(uniswapOut, 6)} USDC`
      );
    }

    if (camelotOut !== null) {
      console.log(
        `  Camelot output: ${showAmount(camelotOut, 6)} USDC`
      );
    }

    if (uniswapOut !== null) {
      const returned = await quoteSafely(
        "Camelot USDC -> WETH",
        () =>
          quoteAlgebra(
            provider,
            ADDRESSES.CAMELOT_QUOTER,
            ADDRESSES.USDC,
            ADDRESSES.WETH,
            uniswapOut,
            blockTag
          )
      );

      if (returned !== null) {
        const edge = returned - amountIn - premium;
        successfulRoutes++;

        console.log("  ROUTE: Uniswap -> Camelot");
        console.log(`  Returned: ${showAmount(returned, 18)} WETH`);
        console.log(`  Aave premium: ${showAmount(premium, 18)} WETH`);
        console.log(
          `  Quoted surplus after premium, before gas: ${showAmount(edge, 18)} WETH`
        );
      }
    }

    if (camelotOut !== null) {
      const returned = await quoteSafely(
        "Uniswap USDC -> WETH",
        () =>
          quoteV3(
            provider,
            ADDRESSES.UNISWAP_QUOTER,
            ADDRESSES.USDC,
            ADDRESSES.WETH,
            500,
            camelotOut,
            blockTag
          )
      );

      if (returned !== null) {
        const edge = returned - amountIn - premium;
        successfulRoutes++;

        console.log("  ROUTE: Camelot -> Uniswap");
        console.log(`  Returned: ${showAmount(returned, 18)} WETH`);
        console.log(`  Aave premium: ${showAmount(premium, 18)} WETH`);
        console.log(
          `  Quoted surplus after premium, before gas: ${showAmount(edge, 18)} WETH`
        );
      }
    }
  }

  console.log("\n========================================");
  console.log(
    `Completed. Successful round-trip quotes: ${successfulRoutes}`
  );
  console.log("Gas costs are NOT included.");
  console.log("Quotes are NOT guaranteed executable profits.");
  console.log("No wallet, signing, or transaction submission was used.");
  console.log("========================================");
}

main().catch((error) => {
  console.error("Discovery failed:", error.stack || error);
  process.exit(1);
});
