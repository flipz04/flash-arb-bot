
require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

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
  if (typeof value !== "string" || !ethers.isAddress(value)) {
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
    const fees =
      leg.v3FeeTiers ||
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
  const pairsPath = path.join(__dirname, "Pairs.json");

  let parsed;

  try {
    parsed = JSON.parse(fs.readFileSync(pairsPath, "utf8"));
  } catch (err) {
    throw new Error(`Could not read bot/Pairs.json: ${err.message}`);
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("bot/Pairs.json must contain a non-empty array.");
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
      if (
        !Number.isInteger(token.decimals) ||
        token.decimals < 0 ||
        token.decimals > 36
      ) {
        throw new Error(`${label}: invalid decimals for ${token.symbol}.`);
      }

      if (typeof token.symbol !== "string" || token.symbol.length === 0) {
        throw new Error(`${label}: token symbol is missing.`);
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
        if (!Number.isFinite(Number(size)) || Number(size) <= 0) {
          throw new Error("Trade size must be a positive finite number.");
        }

        ethers.parseUnits(String(size), pair.borrowedToken.decimals);
      } catch {
        throw new Error(`${label}: invalid trade size ${size}.`);
      }
    }

    validateLeg(pair.legOut, pair.intermediateToken.address, `${label}.legOut`);
    validateLeg(pair.legBack, pair.borrowedToken.address, `${label}.legBack`);
  }

  console.log(`Configuration source: ${pairsPath}`);
  console.log(`Loaded ${parsed.length} route(s) from bot/Pairs.json.`);

  return parsed;
}

const minProfitBufferNumber = optionalNumber("MIN_PROFIT_BUFFER_BPS", 5000);
const slippageNumber = optionalNumber("SLIPPAGE_BPS", 50);
const premiumNumber = optionalNumber("AAVE_FLASH_LOAN_PREMIUM_BPS", 5);

if (
  !Number.isInteger(minProfitBufferNumber) ||
  minProfitBufferNumber < 0 ||
  minProfitBufferNumber > 10000
) {
  throw new Error("MIN_PROFIT_BUFFER_BPS must be an integer from 0 to 10000.");
}

if (
  !Number.isInteger(slippageNumber) ||
  slippageNumber < 0 ||
  slippageNumber > 10000
) {
  throw new Error("SLIPPAGE_BPS must be an integer from 0 to 10000.");
}

if (
  !Number.isInteger(premiumNumber) ||
  premiumNumber < 0 ||
  premiumNumber > 10000
) {
  throw new Error("AAVE_FLASH_LOAN_PREMIUM_BPS must be an integer from 0 to 10000.");
}

const config = {
  rpcUrl: optionalString("ARBITRUM_RPC_URL", ""),

  dryRun: optionalString("DRY_RUN", "true").toLowerCase() !== "false",

  privateKey: process.env.PRIVATE_KEY,
  contractAddress: process.env.CONTRACT_ADDRESS,

  aaveFlashLoanPremiumBps: BigInt(premiumNumber),
  minProfitUsd: optionalNumber("MIN_PROFIT_USD", 5),
  minProfitBufferBps: BigInt(minProfitBufferNumber),
  slippageBps: BigInt(slippageNumber),

  gasLimitEstimate: BigInt(optionalNumber("GAS_LIMIT_ESTIMATE", 700000)),
  gasPriceBufferPct: optionalNumber("GAS_PRICE_BUFFER_PCT", 20),

  pairs: loadPairs(),
};

if (!config.rpcUrl) {
  throw new Error("ARBITRUM_RPC_URL is required.");
}

if (config.minProfitUsd < 0 || config.gasPriceBufferPct < 0) {
  throw new Error("Profit and gas settings cannot be negative.");
}

if (config.gasLimitEstimate <= 0n) {
  throw new Error("GAS_LIMIT_ESTIMATE must be positive.");
}

module.exports = config;
