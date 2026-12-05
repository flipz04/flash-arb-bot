const { ethers } = require("ethers");
const { MULTICALL3_ADDRESS, MULTICALL_INTERFACE } = require("../bot/prices");
const { mainnetQuoteInputCalls } = require("../bot/scanner");

const OVERRIDE_ADDRESS = "0x000000000000000000000000000000000000a4b2";

function createRoundTripQuotes(provider, artifact, { spotScreen = false, batchInputs = false, uniV3FlashSwap = false } = {}) {
  const quoter = new ethers.Interface(artifact.abi);
  const method = spotScreen ? "quoteScreened" : "quote";
  const inputCalls = uniV3FlashSwap ? mainnetQuoteInputCalls.slice(1) : mainnetQuoteInputCalls;

  return async (jobs, blockNumber) => {
    const firstSwaps = [];
    const firstSwapIndexes = new Map();
    const routes = jobs.map(({ pair, amountIn }) => {
      const { legOut, legBack, borrowedToken, intermediateToken } = pair;
      if (legOut.kind !== "V3" || legBack.kind !== "V3") {
        throw new Error("Round-trip quotes require V3 legs.");
      }
      const tokenIn = borrowedToken.address;
      const tokenOut = intermediateToken.address;
      const key = [legOut.quoter, tokenIn, tokenOut, legOut.v3Fee, amountIn].join(":").toLowerCase();
      if (!firstSwapIndexes.has(key)) {
        firstSwapIndexes.set(key, firstSwaps.length);
        firstSwaps.push([legOut.quoter, tokenIn, tokenOut, legOut.v3Fee, amountIn]);
      }
      return [firstSwapIndexes.get(key), [legBack.quoter, tokenOut, tokenIn, legBack.v3Fee, 0n]];
    });
    if (!jobs.length && !batchInputs) return [];

    const callData = quoter.encodeFunctionData(method, [firstSwaps, routes]);
    const tx = batchInputs
      ? { to: MULTICALL3_ADDRESS, data: MULTICALL_INTERFACE.encodeFunctionData("aggregate3", [
        [[OVERRIDE_ADDRESS, false, callData], ...inputCalls],
      ]) }
      : { to: OVERRIDE_ADDRESS, data: callData };
    let response = await provider.send("eth_call", [
      tx,
      ethers.toQuantity(blockNumber),
      { [OVERRIDE_ADDRESS]: { code: artifact.deployedBytecode } },
    ]);
    let inputs;
    if (batchInputs) {
      const [results] = MULTICALL_INTERFACE.decodeFunctionResult("aggregate3", response);
      if (results.length !== 1 + inputCalls.length || results.some(({ success }) => !success)) {
        throw new Error("Pinned round-trip quotes or fee inputs unavailable.");
      }
      [response, ...inputs] = results.map(({ returnData }) => returnData);
    }
    const [quotes, pruned] = quoter.decodeFunctionResult(method, response);
    if (quotes.length !== jobs.length || (spotScreen && pruned.length !== jobs.length)) {
      throw new Error("Round-trip quote count differs from requested routes.");
    }
    const rows = spotScreen ? quotes.map(({ intermediateOut, finalOut }, index) => ({
      intermediateOut, finalOut, spotPruned: pruned[index],
    })) : quotes;
    return batchInputs ? { rows, inputs } : rows;
  };
}

module.exports = { createRoundTripQuotes };
