
require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { buildMainnetRoutes, parseMainnetTradeSizes } = require("./mainnet-routes");
const { MAINNET_QUOTE_BATCH_SIZE, MAINNET_MIN_PROFIT_USD } = require("./scanner");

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

  if (leg.kind === "V2" || leg.kind === "V3" || leg.kind === "ALGEBRA") {
    if (leg.kind !== "V2") {
      validAddress(leg.quoter, `${label}.quoter`);
    }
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

function loadPairs(mainnet) {
  const pairsPath = path.join(__dirname, "Pairs.json");
  const parsed = mainnet
    ? buildMainnetRoutes(parseMainnetTradeSizes(process.env.MAINNET_TRADE_SIZES))
    : JSON.parse(fs.readFileSync(pairsPath, "utf8"));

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
      if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
        throw new Error(`${label}: invalid decimals for ${token.symbol}.`);
      }

      if (typeof token.symbol !== "string" || token.symbol.length === 0) {
        throw new Error(`${label}: token symbol is missing.`);
      }
    }

    if (pair.borrowedToken.address.toLowerCase() === pair.intermediateToken.address.toLowerCase()) {
      throw new Error(`${label}: borrowed and intermediate tokens must differ.`);
    }

    if (!Array.isArray(pair.tradeSizes) || pair.tradeSizes.length === 0) {
      throw new Error(`${label}: tradeSizes must be a non-empty array.`);
    }

    for (const size of pair.tradeSizes) {
      try {
        if (!Number.isFinite(Number(size)) || Number(size) <= 0) {
          throw new Error("Trade size must be positive.");
        }
        ethers.parseUnits(String(size), pair.borrowedToken.decimals);
      } catch {
        throw new Error(`${label}: invalid trade size ${size}.`);
      }
    }

    validateLeg(pair.legOut, pair.intermediateToken.address, `${label}.legOut`);
    validateLeg(pair.legBack, pair.borrowedToken.address, `${label}.legBack`);
  }

  console.log(`Loaded ${parsed.length} routes from ${mainnet ? "bot/mainnet-routes.js" : pairsPath}.`);

  return parsed;
}

const dryRunValue = (process.env.DRY_RUN ?? "true").toLowerCase();

if (dryRunValue !== "true") {
  throw new Error("Safety stop: this scanner requires DRY_RUN=true.");
}

const minProfitBufferNumber = optionalNumber("MIN_PROFIT_BUFFER_BPS", 5000);
const slippageNumber = optionalNumber("SLIPPAGE_BPS", 50);

if (!Number.isInteger(minProfitBufferNumber) || minProfitBufferNumber < 0 || minProfitBufferNumber > 10000) {
  throw new Error("MIN_PROFIT_BUFFER_BPS must be an integer from 0 to 10000.");
}

if (!Number.isInteger(slippageNumber) || slippageNumber < 0 || slippageNumber > 10000) {
  throw new Error("SLIPPAGE_BPS must be an integer from 0 to 10000.");
}

const scanNetwork = process.env.SCAN_NETWORK || "sepolia";
if (!["sepolia", "mainnet"].includes(scanNetwork)) {
  throw new Error("SCAN_NETWORK must be sepolia or mainnet.");
}
const mainnet = scanNetwork === "mainnet";
const rpcEnv = mainnet ? "ARBITRUM_RPC_URL" : "ARBITRUM_SEPOLIA_RPC_URL";

const config = {
  rpcUrl: process.env[rpcEnv] || "",
  chainId: mainnet ? 42161n : 421614n,
  dryRun: true,
  privateKey: undefined,
  contractAddress: (mainnet ? process.env.MAINNET_CONTRACT_ADDRESS : process.env.CONTRACT_ADDRESS) || undefined,

  minProfitUsd: mainnet ? MAINNET_MIN_PROFIT_USD : optionalNumber("MIN_PROFIT_USD", 0.02),
  minProfitBufferBps: BigInt(minProfitBufferNumber),
  slippageBps: BigInt(slippageNumber),

  gasPriceBufferPct: optionalNumber("GAS_PRICE_BUFFER_PCT", 20),

  scanConcurrency: optionalNumber("SCAN_CONCURRENCY", 3),
  scanQuoteBatchSize: optionalNumber("SCAN_QUOTE_BATCH_SIZE", MAINNET_QUOTE_BATCH_SIZE),
  scanQuoteBatchConcurrency: optionalNumber("SCAN_QUOTE_BATCH_CONCURRENCY", 2),
  pairs: loadPairs(mainnet),
};

if (!config.rpcUrl) {
  throw new Error(`${rpcEnv} is required.`);
}

if (config.minProfitUsd < 0) {
  throw new Error("MIN_PROFIT_USD cannot be negative.");
}

if (!Number.isSafeInteger(config.gasPriceBufferPct) || config.gasPriceBufferPct < 0) {
  throw new Error("GAS_PRICE_BUFFER_PCT must be a nonnegative integer.");
}

if (!Number.isInteger(config.scanConcurrency) || config.scanConcurrency < 1 || config.scanConcurrency > 6) {
  throw new Error("SCAN_CONCURRENCY must be an integer from 1 to 6.");
}

if (!Number.isInteger(config.scanQuoteBatchConcurrency) ||
  config.scanQuoteBatchConcurrency < 1 || config.scanQuoteBatchConcurrency > 3) {
  throw new Error("SCAN_QUOTE_BATCH_CONCURRENCY must be an integer from 1 to 3.");
}

if (!Number.isInteger(config.scanQuoteBatchSize) || config.scanQuoteBatchSize < 4 ||
    config.scanQuoteBatchSize > MAINNET_QUOTE_BATCH_SIZE) {
  throw new Error(`SCAN_QUOTE_BATCH_SIZE must be an integer from 4 to ${MAINNET_QUOTE_BATCH_SIZE}.`);
}

module.exports = config;
