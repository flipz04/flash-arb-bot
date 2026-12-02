
const { ethers } = require("ethers");
const { quoteV3, quoteAlgebra } = require("./prices");

const CHAIN_ID = 42161n;

const ADDRESSES = {
  WETH: "0x82aF49447D8A07e3bd95BD0d56f35241523fBab1",
  USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  AAVE_POOL: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  UNISWAP_QUOTER: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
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
const UNISWAP_FEES = [500, 3000, 10000];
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
      `  ${label}: unavailable (${error.shortMessage || error.message})`
    );
    return null;
  }
}

function showAmount(amount, decimals) {
  return ethers.formatUnits(amount, decimals);
}

async function main() {
  const rpcUrl =
    process.env.ARBITRUM_RPC_URL || "https://arb1.arbitrum.io/rpc";

  console.log("========================================");
  console.log("ARBITRUM ONE CROSS-DEX DISCOVERY");
  console.log("READ ONLY - NO TRANSACTIONS");
  console.log("========================================");
  console.log(
    `RPC endpoint: ${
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
    ["Uniswap Quoter V2", ADDRESSES.UNISWAP_QUOTER],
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

    // Round the flash-loan premium up to avoid understating the fee.
    const premium = (amountIn * premiumBps + BPS - 1n) / BPS;

    console.log(`\n========== ${size} WETH ==========`);

    for (const fee of UNISWAP_FEES) {
      const uniswapOut = await quoteSafely(
        `Uniswap fee ${fee}: WETH -> USDC`,
        () =>
          quoteV3(
            provider,
            ADDRESSES.UNISWAP_QUOTER,
            ADDRESSES.WETH,
            ADDRESSES.USDC,
            fee,
            amountIn,
            blockTag
          )
      );

      if (uniswapOut !== null) {
        console.log(
          `  Uniswap ${fee}: ${showAmount(uniswapOut, 6)} USDC`
        );

        const returned = await quoteSafely(
          `Camelot return after Uniswap ${fee}`,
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

          console.log(`  ROUTE: Uniswap ${fee} -> Camelot`);
          console.log(`  Returned: ${showAmount(returned, 18)} WETH`);
          console.log(`  Aave premium: ${showAmount(premium, 18)} WETH`);
          console.log(
            `  Surplus after premium, before gas: ${showAmount(edge, 18)} WETH`
          );
        }
      }
    }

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

    if (camelotOut !== null) {
      console.log(
        `  Camelot output: ${showAmount(camelotOut, 6)} USDC`
      );

      for (const fee of UNISWAP_FEES) {
        const returned = await quoteSafely(
          `Uniswap ${fee} return after Camelot`,
          () =>
            quoteV3(
              provider,
              ADDRESSES.UNISWAP_QUOTER,
              ADDRESSES.USDC,
              ADDRESSES.WETH,
              fee,
              camelotOut,
              blockTag
            )
        );

        if (returned !== null) {
          const edge = returned - amountIn - premium;
          successfulRoutes++;

          console.log(`  ROUTE: Camelot -> Uniswap ${fee}`);
          console.log(`  Returned: ${showAmount(returned, 18)} WETH`);
          console.log(`  Aave premium: ${showAmount(premium, 18)} WETH`);
          console.log(
            `  Surplus after premium, before gas: ${showAmount(edge, 18)} WETH`
          );
        }
      }
    }
  }

  console.log("\n========================================");
  console.log(`Successful round-trip quotes: ${successfulRoutes}`);
  console.log("Gas costs are NOT included.");
  console.log("Quotes are NOT guaranteed executable profits.");
  console.log("No wallet, signing, or transaction submission was used.");
  console.log("========================================");
}

main().catch((error) => {
  console.error("Discovery failed:", error.stack || error);
  process.exit(1);
});
