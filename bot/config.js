
require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const EXPECTED_CHAIN_ID = 42161n;

function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === ""
    ? fallback
    : Number(raw);

  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a valid number.`);
  }

  return value;
}

function requireAddress(value, name) {
  if (typeof value !== "string" || !ethers.isAddress(value)) {
    throw new Error(`${name} is not a valid address: ${value}`);
  }
}

function validateToken(token, label) {
  if (!token || typeof token !== "object") {
    throw new Error(`${label} is missing.`);
  }

  requireAddress(token.address, `${label}.address`);

  if (
    !Number.isInteger(token.decimals) ||
    token.decimals < 0 ||
    token.decimals > 36
  ) {
    throw new Error(`${label} has invalid decimals.`);
  }

  if (typeof token.symbol !== "string" || !token.symbol.trim()) {
    throw new Error(`${label} has no symbol.`);
  }
}

function validateLeg(leg, expectedTokenOut, label) {
  if (!leg || !["V2", "V3", "ALGEBRA"].includes(leg.kind)) {
    throw new Error(`${label} has an unsupported DEX kind.`);
  }

  requireAddress(leg.router, `${label}.router`);
  requireAddress(leg.tokenOut, `${label}.tokenOut`);

  if (
    leg.tokenOut.toLowerCase() !== expectedTokenOut.toLowerCase()
  ) {
    throw new Error(`${label}.tokenOut does not match the route.`);
  }

  if (leg.kind !== "V2") {
    requireAddress(leg.quoter, `${label}.quoter`);
  }

  if (leg.kind === "V3") {
    const fees = leg.v3FeeTiers ||
      (leg.v3Fee !== undefined
        ? [leg.v3Fee]
        : [100, 500, 3000, 10000]);

    if (!Array.isArray(fees) || fees.length === 0) {
      throw new Error(`${label} needs at least one V3 fee tier.`);
    }

    for (const fee of fees) {
      if (!Number.isInteger(fee) || fee <= 0 || fee > 1000000) {
        throw new Error(`${label} has an invalid V3 fee tier.`);
      }
    }
  }
}

function loadPairs() {
  const file = path.join(__dirname, "Pairs.json");

  let pairs;

  try {
    pairs = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not read bot/Pairs.json: ${error.message}`);
  }

  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error("bot/Pairs.json must contain at least one route.");
  }

  const labels = new Set();

  for (const [index, pair] of pairs.entries()) {
    const label = pair.label || `Route ${index + 1}`;

    if (labels.has(label)) {
      throw new Error(`Duplicate route label: ${label}`);
    }

    labels.add(label);

    validateToken(pair.borrowedToken, `${label}.borrowedToken`);
    validateToken(pair.intermediateToken, `${label}.intermediateToken`);

    if (
      pair.borrowedToken.address.toLowerCase() ===
      pair.intermediateToken.address.toLowerCase()
    ) {
      throw new Error(`${label}: route tokens must be different.`);
    }

    if (!Array.isArray(pair.tradeSizes) || pair.tradeSizes.length === 0) {
      throw new Error(`${label} needs at least one trade size.`);
    }

    for (const size of pair.tradeSizes) {
      try {
        const parsed = ethers.parseUnits(
          String(size),
          pair.borrowedToken.decimals
        );

        if (parsed <= 0n) throw new Error("Trade size must be positive.");
      } catch {
        throw new Error(`${label} has an invalid trade size: ${size}`);
      }
    }

    validateLeg(
      pair.legOut,
      pair.intermediateToken.address,
      `${label}.legOut`
    );

    validateLeg(
      pair.legBack,
      pair.borrowedToken.address,
      `${label}.legBack`
    );
  }

  console.log(`Loaded ${pairs.length} route(s) from bot/Pairs.json.`);

  return pairs;
}

const rpcUrl = process.env.ARBITRUM_RPC_URL || "";

if (!rpcUrl) {
  throw new Error("ARBITRUM_RPC_URL is required for Arbitrum One.");
}

// Live execution remains disabled during the rebuild.
const dryRun = true;

const minProfitUsd = numberFromEnv("MIN_PROFIT_USD", 0.01);
const minProfitBuffer = numberFromEnv("MIN_PROFIT_BUFFER_BPS", 5000);
const slippage = numberFromEnv("SLIPPAGE_BPS", 50);
const gasBuffer = numberFromEnv("GAS_PRICE_BUFFER_PCT", 20);

for (const [name, value] of [
  ["MIN_PROFIT_BUFFER_BPS", minProfitBuffer],
  ["SLIPPAGE_BPS", slippage],
]) {
  if (!Number.isInteger(value) || value < 0 || value > 10000) {
    throw new Error(`${name} must be an integer from 0 to 10000.`);
  }
}

if (minProfitUsd < 0 || gasBuffer < 0) {
  throw new Error("Profit and gas settings cannot be negative.");
}

const config = {
  expectedChainId: EXPECTED_CHAIN_ID,
  rpcUrl,

  dryRun,
  privateKey: undefined,
  contractAddress: process.env.CONTRACT_ADDRESS || "",

  minProfitUsd,
  minProfitBufferBps: BigInt(minProfitBuffer),
  slippageBps: BigInt(slippage),

  gasLimitEstimate: BigInt(
    numberFromEnv("GAS_LIMIT_ESTIMATE", 700000)
  ),
  gasPriceBufferPct: gasBuffer,

  pairs: loadPairs(),
};

if (config.gasLimitEstimate <= 0n) {
  throw new Error("GAS_LIMIT_ESTIMATE must be positive.");
}

console.log("Network configuration: Arbitrum One (42161)");
console.log("Live transactions: DISABLED during rebuild");

module.exports = config;
