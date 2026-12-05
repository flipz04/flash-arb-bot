const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { ethers } = require("ethers");
const { focusedRoutes, quoteBlock } = require("./event-triggered-scan");
const { createRoundTripQuotes } = require("./round-trip-quotes");
const artifact = require("../artifacts/contracts/research/RoundTripQuoter.sol/RoundTripQuoter.json");

const modes = {
  exact: {},
  screened: { spotScreen: true },
  batched: { spotScreen: true, batchInputs: true },
};

async function measure(provider, block, mode) {
  let rpcCalls = 0;
  const counted = Object.fromEntries(["call", "send", "getBlock"].map((method) => [
    method, (...args) => { rpcCalls++; return provider[method](...args); },
  ]));
  const options = modes[mode];
  const start = performance.now();
  const quoteRoundTrips = createRoundTripQuotes(counted, artifact, options);
  try {
    const frame = await quoteBlock(counted, block, focusedRoutes(), { quoteRoundTrips, batchInputs: options.batchInputs });
    await counted.getBlock("latest");
    return { mode, rpcCalls, frame, ms: performance.now() - start };
  } catch (error) {
    return { mode, rpcCalls, error: error.shortMessage ?? error.message };
  }
}

function key(row) {
  return [row.pair.label, row.legOutFee, row.legBackFee, row.amountIn].join("/");
}

function compare(baseline, trial) {
  assert.equal(baseline.header.hash, trial.header.hash);
  assert.equal(baseline.price, trial.price);
  assert.equal(baseline.rows.length, trial.rows.length);
  const exactRows = new Map(baseline.rows.map((row) => [key(row), row]));
  for (const row of trial.rows) {
    const original = exactRows.get(key(row));
    assert(original);
    assert.equal(original.flashLoanPremiumBps, row.flashLoanPremiumBps);
    if (row.spotPruned) {
      if (!original.error) assert(original.finalOut <= original.amountIn, "Screened a positive spread");
    } else {
      for (const field of ["intermediateOut", "finalOut", "premium", "error"]) {
        assert.equal(row[field], original[field]);
      }
    }
  }
}

async function main() {
  const ws = process.env.ARBITRUM_WS_URL;
  const http = process.env.ARBITRUM_RPC_URL;
  if (!ws && !http) throw new Error("Set ARBITRUM_WS_URL or ARBITRUM_RPC_URL.");
  const provider = ws
    ? new ethers.WebSocketProvider(ws, undefined, { cacheTimeout: -1 })
    : new ethers.JsonRpcProvider(http, undefined, { cacheTimeout: -1, staticNetwork: true });
  try {
    assert.equal((await provider.getNetwork()).chainId, 42161n);
    const head = await provider.getBlockNumber();
    const blocks = process.argv.slice(2).map(Number);
    if (!blocks.length) blocks.push(...Array.from({ length: 24 }, (_, i) => head - 8 - i * 5));
    for (const [index, block] of blocks.entries()) {
      assert(Number.isSafeInteger(block) && block > 0);
      const order = Object.keys(modes);
      order.push(...order.splice(0, index % order.length));
      const trials = [];
      for (const mode of order) trials.push(await measure(provider, block, mode));
      const exact = trials.find(({ mode }) => mode === "exact").frame;
      if (exact) for (const { frame } of trials) if (frame) compare(exact, frame);
      console.log(JSON.stringify({ block, trials: trials.map(({ frame, ...trial }) => ({
        ...trial,
        quotes: frame?.rows.length,
        pruned: frame?.rows.filter((row) => row.spotPruned).length,
        positive: frame?.rows.filter((row) => row.grossProfit > 0n).length,
        quoteMs: frame?.quoteMs,
      })) }));
    }
  } finally {
    await provider.destroy();
  }
}

main().catch((error) => {
  console.error(error.shortMessage ?? error.message);
  process.exitCode = 1;
});
