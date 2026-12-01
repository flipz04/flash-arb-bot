require("dotenv").config();

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. Copy .env.example to .env (locally) or set it as a ` +
        "GitHub Actions secret (in CI) - see the README setup section."
    );
  }
  return value;
}

function optionalString(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function optionalNumber(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : Number(value);
}

function loadPairs() {
  const raw = required("PAIRS_CONFIG_JSON");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`PAIRS_CONFIG_JSON is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("PAIRS_CONFIG_JSON must be a non-empty array. See .env.example for the shape.");
  }
  return parsed;
}

function loadEthUsdRoute() {
  const raw = process.env.ETH_USD_ROUTE_JSON;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`ETH_USD_ROUTE_JSON is not valid JSON: ${err.message}`);
  }
}

const dryRun = optionalString("DRY_RUN", "true").toLowerCase() !== "false";

const config = {
  rpcUrl: required("ARBITRUM_SEPOLIA_RPC_URL"),
  dryRun,

  // Only needed when DRY_RUN=false - this wallet needs a small test ETH balance to pay gas.
  // It is NOT the flash loan capital: the flash loan itself always borrows with zero collateral.
  privateKey: process.env.PRIVATE_KEY,
  contractAddress: process.env.CONTRACT_ADDRESS,

  aaveFlashLoanPremiumBps: BigInt(optionalNumber("AAVE_FLASH_LOAN_PREMIUM_BPS", 5)),
  minProfitUsd: optionalNumber("MIN_PROFIT_USD", 5),
  minProfitBufferBps: BigInt(optionalNumber("MIN_PROFIT_BUFFER_BPS", 5000)),
  slippageBps: BigInt(optionalNumber("SLIPPAGE_BPS", 50)),

  gasLimitEstimate: BigInt(optionalNumber("GAS_LIMIT_ESTIMATE", 700000)),
  gasPriceBufferPct: optionalNumber("GAS_PRICE_BUFFER_PCT", 20),

  ethUsdRoute: loadEthUsdRoute(),
  pairs: loadPairs(),
};

module.exports = config;
