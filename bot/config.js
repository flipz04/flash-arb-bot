
require("dotenv").config();

const { ethers } = require("ethers");

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function optionalString(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function optionalNumber(name, fallback) {
  const value = process.env[name];
  const result = value === undefined || value === "" ? fallback : Number(value);

  if (!Number.isFinite(result)) {
    throw new Error(`${name} must be a valid number.`);
  }

  return result;
}

function validAddress(value, name) {
  if (!ethers.isAddress(value)) {
    throw new Error(`${name} is not a valid Ethereum address: ${value}`);
  }
}

function validateLeg(leg, expectedTokenOut, label) {
  if (!leg || !["V2", "V3", "ALGEBRA"].includes(leg.kind)) {
    throw new Error(`${label}: unsupported or missing DEX kind.`);
  }

  validAddress(leg.router, `${label}.router`);
  validAddress(leg.tokenOut, `${label}.tokenOut`);

  if (leg.tokenOut.toLowerCase() !== expectedTokenOut.toLowerCase()) {
    throw new Error(`${label}.tokenOut does not match the configured route token.`);
  }

  if (leg.kind === "V3" || leg.kind === "ALGEBRA") {
    validAddress(leg.quoter, `${label}.quoter`);
  }

  if (leg.kind === "V3") {
    const fees = leg.v3FeeTiers ||
      (leg.v3Fee !== undefined ? [leg.v3Fee] : [100, 500, 3000, 10000]);

    if (!Array.isArray(fees) || fees.length === 0) {
      throw new Error(`${label} must have at least one V3 fee tier.`);
    }

    for (const fee of fees) {
      if (!Number.isInteger(fee) || fee <= 0 || fee > 1000000) {
        throw new Error(`${label} contains an invalid V3 fee tier: ${fee}`);
      }
    }
  }
}

function loadPairs() {
  let parsed;

  try {
    parsed = JSON.parse(required("PAIRS_CONFIG_JSON"));
  } catch (err) {
    throw new Error(`PAIRS_CONFIG_JSON is invalid: ${err.message}`);
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("PAIRS_CONFIG_JSON must be a non-empty array.");
  }

  const labels = new Set();

  for (const [i, pair] of parsed.entries()) {
    const label = pair.label || `Pair ${i + 1}`;

    if (labels.has(label)) {
      throw new Error(`Duplicate pair label: ${label}`);
    }
    labels.add(label);

    if (!pair.borrowedToken || !pair.intermediateToken) {
      throw new Error(`${label}: borrowedToken and intermediateToken are required.`);
    }

    validAddress(pair.borrowedToken.address, `${label}.borrowedToken.address`);
    validAddress(pair.intermediateToken.address, `${label}.intermediateToken.address`);

    for (const token of [pair.borrowedToken, pair.intermediateToken]) {
      if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
        throw new Error(`${label}: invalid decimals for ${token.symbol}.`);
      }
    }

    if (
      pair.borrowedToken.address.toLowerCase() ===
      pair.intermediateToken.address.toLowerCase()
    ) {
      throw new Error(`${label}: borrowed and intermediate tokens must differ.`);
    }

    if (!Array.isArray(pair.tradeSizes) || pair.tradeSizes.length === 0) {
      throw new Error(`${label}: tradeSizes must be a non-empty array.`);
    }

    for (const size of pair.tradeSizes) {
      try {
        if (Number(size) <= 0) throw new Error("not positive");
        ethers.parseUnits(String(size), pair.borrowedToken.decimals);
      } catch {
        throw new Error(`${label}: invalid trade size ${size}.`);
      }
    }

    validateLeg(pair.legOut, pair.intermediateToken.address, `${label}.legOut`);
    validateLeg(pair.legBack, pair.borrowedToken.address, `${label}.legBack`);
  }

  return parsed;
}

function loadEthUsdRoute() {
  const raw = process.env.ETH_USD_ROUTE_JSON;
  if (!raw) return null;

  let route;
  try {
    route = JSON.parse(raw);
  } catch (err) {
    throw new Error(`ETH_USD_ROUTE_JSON is invalid: ${err.message}`);
  }

  if (!["V2", "V3", "ALGEBRA"].includes(route.kind)) {
    throw new Error("ETH_USD_ROUTE_JSON has an unsupported kind.");
  }

  validAddress(route.router, "ETH_USD_ROUTE_JSON.router");
  validAddress(route.weth, "ETH_USD_ROUTE_JSON.weth");
  validAddress(route.usdc, "ETH_USD_ROUTE_JSON.usdc");

  if (route.kind !== "V2") {
    validAddress(route.quoter, "ETH_USD_ROUTE_JSON.quoter");
  }

  if (!Number.isInteger(route.usdcDecimals) || route.usdcDecimals < 0 || route.usdcDecimals > 36) {
    throw new Error("ETH_USD_ROUTE_JSON.usdcDecimals is invalid.");
  }

  return route;
}

const minProfitBufferBps = BigInt(optionalNumber("MIN_PROFIT_BUFFER_BPS", 5000));
const slippageBps = BigInt(optionalNumber("SLIPPAGE_BPS", 50));

if (minProfitBufferBps < 0n || minProfitBufferBps > 10000n) {
  throw new Error("MIN_PROFIT_BUFFER_BPS must be between 0 and 10000.");
}

if (slippageBps < 0n || slippageBps > 10000n) {
  throw new Error("SLIPPAGE_BPS must be between 0 and 10000.");
}

const config = {
  rpcUrl: optionalString(
    "ARBITRUM_RPC_URL",
    optionalString("ARBITRUM_SEPOLIA_RPC_URL", "")
  ),

  dryRun: optionalString("DRY_RUN", "true").toLowerCase() !== "false",

  privateKey: process.env.PRIVATE_KEY,
  contractAddress: process.env.CONTRACT_ADDRESS,

  aaveFlashLoanPremiumBps: BigInt(optionalNumber("AAVE_FLASH_LOAN_PREMIUM_BPS", 5)),
  minProfitUsd: optionalNumber("MIN_PROFIT_USD", 5),
  minProfitBufferBps,
  slippageBps,

  gasLimitEstimate: BigInt(optionalNumber("GAS_LIMIT_ESTIMATE", 700000)),
  gasPriceBufferPct: optionalNumber("GAS_PRICE_BUFFER_PCT", 20),

  ethUsdRoute: loadEthUsdRoute(),
  pairs: loadPairs(),
};

if (!config.rpcUrl) {
  throw new Error("Set ARBITRUM_RPC_URL or ARBITRUM_SEPOLIA_RPC_URL.");
}

if (config.minProfitUsd < 0 || config.gasPriceBufferPct < 0) {
  throw new Error("Profit and gas settings cannot be negative.");
}

if (config.gasLimitEstimate <= 0n) {
  throw new Error("GAS_LIMIT_ESTIMATE must be positive.");
}

module.exports = config;
