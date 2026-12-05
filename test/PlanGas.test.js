const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI, V2_ROUTER_ABI } = require("../bot/abis");
const { priceGas } = require("../bot/arbitrum-gas");
const { maybeExecute } = require("../bot/executor");
const { scanPair, scanPairs, getEthUsdPrice } = require("../bot/scanner");
const { prepareExact } = require("../scripts/event-triggered-scan");
const { UNISWAP_V3 } = require("../bot/mainnet-routes");
const { SupersededQuote } = require("../bot/freshness");

const executorAbi = new ethers.Interface([
  ...FLASH_ARB_EXECUTOR_ABI,
  "function POOL() view returns (address)",
  "function owner() view returns (address)",
]);
const poolAbi = new ethers.Interface([
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
]);
const routerAbi = new ethers.Interface(V2_ROUTER_ABI);
const nodeAbi = new ethers.Interface([
  "function gasEstimateComponents(address to, bool contractCreation, bytes data) returns (uint64,uint64,uint256,uint256)",
]);

const multicallAbi = new ethers.Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) returns ((bool success,bytes returnData)[])",
]);

const block = 123;
const token = "0x0000000000000000000000000000000000000001";
const middle = "0x0000000000000000000000000000000000000002";
const router = "0x0000000000000000000000000000000000000003";
const pool = "0x0000000000000000000000000000000000000004";
const owner = "0x0000000000000000000000000000000000000005";
const executor = "0x0000000000000000000000000000000000000006";
const amountIn = 10000000000001000n;
const premium = 5000000000001n;
const gasCostWei = 24000000000000n;
const firstOut = 19000000n;
const gasArgs = [200000n, 50000n, 100000000n, 999999999n];

function fixture({ netWei = 10000000000000n, gas = gasArgs, gasForCalldata, missingQuote = false,
  entryPoint = "startArbitrage",
} = {}) {
  const pair = {
    borrowedToken: { address: token, decimals: 18, symbol: "WETH", isWeth: true },
    intermediateToken: { address: middle, decimals: 6 },
    legOut: { kind: "V2", router, tokenOut: middle },
    legBack: { kind: "V2", router, tokenOut: token },
    tradeSizes: [ethers.formatEther(amountIn)],
  };
  const config = {
    contractAddress: executor,
    dryRun: true,
    gasPriceBufferPct: 20,
    minProfitUsd: 0.02,
    slippageBps: 50n,
    minProfitBufferBps: 5000n,
  };
  let estimatedData;
  const counts = { batches: 0, router: 0, premium: 0, owner: 0, gas: 0 };
  const provider = {
    getBlockNumber: async () => block,
    async call({ to, from, data, blockTag }) {
      assert.equal(blockTag, block);
      if (to.toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11") {
        counts.batches++;
        const [calls] = multicallAbi.decodeFunctionData("aggregate3", data);
        const responses = await Promise.all(calls.map(async ({ target, callData }) =>
          [true, await this.call({ to: target, data: callData, blockTag })]
        ));
        return multicallAbi.encodeFunctionResult("aggregate3", [responses]);
      }
      if (to === executor) {
        const { name } = executorAbi.parseTransaction({ data });
        if (name === "POOL") return executorAbi.encodeFunctionResult(name, [pool]);
        if (name === "owner") {
          counts.owner++;
          return executorAbi.encodeFunctionResult(name, [owner]);
        }
        assert.equal(name, "startArbitrage");
        assert.equal(from, owner);
        assert.equal(data, estimatedData);
        return "0x";
      }
      if (to === pool) {
        counts.premium++;
        return poolAbi.encodeFunctionResult("FLASHLOAN_PREMIUM_TOTAL", [5n]);
      }
      if (to === router) {
        counts.router++;
        const [input, path] = routerAbi.decodeFunctionData("getAmountsOut", data);
        if (path[0] === token) {
          assert.equal(input, amountIn);
          return routerAbi.encodeFunctionResult("getAmountsOut", [[input, missingQuote ? 0n : firstOut]]);
        }
        assert.equal(input, firstOut);
        const finalOut = amountIn + premium + gasCostWei + netWei;
        return routerAbi.encodeFunctionResult("getAmountsOut", [[input, finalOut]]);
      }
      assert.equal(to.toLowerCase(), "0x00000000000000000000000000000000000000c8");
      counts.gas++;
      assert.equal(from, owner);
      const [target, creation, calldata] = nodeAbi.decodeFunctionData("gasEstimateComponents", data);
      assert.equal(target, executor);
      assert.equal(creation, false);
      estimatedData = calldata;
      const [, , params] = executorAbi.decodeFunctionData(entryPoint, calldata);
      return nodeAbi.encodeFunctionResult(
        "gasEstimateComponents", gasForCalldata ? gasForCalldata(params) : gas
      );
    },
  };
  return { provider, pair, config, ethUsdPrice: 2000, counts };
}

describe("PlanGas", function () {
  it("counts posting gas once, rounds the Aave premium up, and accepts $0.02 net", async function () {
    const options = fixture();
    const [result] = await scanPair(options);
    assert.equal(result.premium, premium);
    assert.equal(result.grossProfit, gasCostWei + 10000000000000n);
    assert.equal(result.gasCosts.l2ExecutionCostWei, 18000000000000n);
    assert.equal(result.gasCosts.l1DataCostWei, 6000000000000n);
    assert.equal(result.gasCosts.gasCostWei, gasCostWei);
    assert.equal(result.netProfitUsd, 0.02);
    assert.equal(result.params.minProfit, result.grossProfit);
    assert.equal(result.isOpportunity, true);

    const outcome = await maybeExecute({ ...options, opportunity: result });
    assert.equal(outcome.simulationPassed, true);
    assert.equal(outcome.submitted, false);
    assert.equal(options.counts.owner, 1);
  });

  it("rejects break-even and losses even with a zero threshold", async function () {
    for (const netWei of [0n, -1n]) {
      const options = fixture({ netWei });
      options.config.minProfitUsd = 0;
      const [result] = await scanPair(options);
      assert.ok(result.netProfitUsd <= 0);
      assert.equal(result.isOpportunity, false);
    }
  });

  it("batches and deduplicates both legs and shares block metadata across routes", async function () {
    const options = fixture();
    options.config.chainId = 42161n;
    const results = await scanPairs({ ...options, pairs: [options.pair, options.pair] });
    assert.ok(results.every((result) => result.isOpportunity && result.netProfitUsd === 0.028));
    assert.equal(results.length, 2);
    assert.deepEqual(options.counts, { batches: 2, router: 2, premium: 1, owner: 1, gas: 4 });
  });

  it("omits the return quote and gas work once a newer head supersedes the first-leg batch", async function () {
    const options = fixture();
    options.config.chainId = 42161n;
    await assert.rejects(scanPair({ ...options, isQuoteCurrent: () => false }), SupersededQuote);
    assert.equal(options.counts.batches, 1);
    assert.equal(options.counts.router, 1);
    assert.equal(options.counts.gas, 0);
  });

  it("supports a $0.07 floor and skips gas when gross cannot clear it", async function () {
    const below = fixture();
    below.config.minProfitUsd = 0.07;
    const [rejected] = await scanPair(below);
    assert.equal(rejected.isOpportunity, false);
    assert.equal(below.counts.gas, 0);

    const above = fixture({ netWei: 35000000000000n });
    above.config.minProfitUsd = 0.07;
    const [accepted] = await scanPair(above);
    assert.equal(accepted.netProfitUsd, 0.07);
    assert.equal(accepted.isOpportunity, true);

    const justBelow = fixture({ netWei: 34999999999999n });
    justBelow.config.minProfitUsd = 0.07;
    const [missedFloor] = await scanPair(justBelow);
    assert.equal(missedFloor.isOpportunity, false);
  });

  it("reprices the L1 fee when raising the contract floor changes calldata", async function () {
    const options = fixture({
      netWei: 11000000000000n,
      gasForCalldata: (params) => params.minProfit > 20000000000000n
        ? [200100n, 50100n, 100000000n, 999999999n]
        : gasArgs,
    });
    const [result] = await scanPair(options);
    assert.equal(options.counts.gas, 3);
    assert.equal(result.gasCosts.l1GasUnits, 50100n);
    assert.equal(result.params.minProfit, gasCostWei + 12000000000n + 10000000000000n);
    assert.equal(result.isOpportunity, true);
    assert.equal((await maybeExecute({ ...options, opportunity: result })).simulationPassed, true);
  });

  it("rounds the buffer over component costs and preserves the raw fee split", function () {
    assert.deepEqual(priceGas({
      l2GasUnits: 100n, l1GasUnits: 10n, baseFee: 1n, bufferBps: 12000n,
    }), {
      rawL2CostWei: 100n, rawL1CostWei: 10n,
      l2ExecutionCostWei: 120n, l1DataCostWei: 12n, gasCostWei: 132n,
    });
  });

  it("exports the exact scanner calldata for both qualified and losing replay candidates", async function () {
    const qualified = fixture();
    const [win] = await scanPair(qualified);
    expectTransaction(win, win.params.minProfit);
    const losing = fixture({ netWei: -gasCostWei - 1n });
    const [loss] = await scanPair({ ...losing, prepareRejectingReplay: true });
    assert.equal(loss.isOpportunity, false);
    expectTransaction(loss, 0n);

    function expectTransaction(candidate, floor) {
      assert.equal(candidate.transaction.from, owner);
      assert.equal(candidate.transaction.to, executor);
      const [, amount, params] = executorAbi.decodeFunctionData("startArbitrage", candidate.transaction.data);
      assert.equal(amount, amountIn);
      assert.equal(params.minProfit, floor);
    }
  });

  it("fails closed on missing quotes or inconsistent gas components", async function () {
    const [invalidGas] = await scanPair(fixture({ gas: [10n, 11n, 1n, 1n] }));
    assert.match(invalidGas.error, /invalid gas estimate components/);

    const [invalidQuote] = await scanPair(fixture({ missingQuote: true }));
    assert.match(invalidQuote.error, /First swap quote unavailable/);
  });

  it("flags a missing One posting estimate and allows zero posting gas on Sepolia", async function () {
    const zeroPosting = [150000n, 0n, 100000000n, 0n];
    const options = fixture({ gas: zeroPosting });
    options.config.chainId = 42161n;
    const [mainnet] = await scanPair(options);
    assert.match(mainnet.error, /posting fee could not be verified/);
    assert.equal(mainnet.isOpportunity, undefined);

    options.config.chainId = 421614n;
    const [sepolia] = await scanPair(options);
    assert.equal(sepolia.gasCosts.l1DataCostWei, 0n);
    assert.equal(sepolia.isOpportunity, true);
  });

  it("lets the event scanner fee-check cached quotes as exact executor calldata", async function () {
    const options = fixture();
    const candidate = {
      pair: options.pair, tradeSizeHuman: options.pair.tradeSizes[0], amountIn,
      intermediateOut: firstOut, finalOut: amountIn + premium + 34000000000000n,
      flashLoanPremiumBps: 5n,
    };
    const result = await prepareExact(options.provider, candidate, { number: block, timestamp: 456 },
      options.ethUsdPrice, executor);
    assert.equal(result.qualifies, true);
    assert.equal(result.netWei, 14000000000000n);
    assert.equal(options.counts.gas, 2);
    assert.equal(options.counts.owner, 1);
    assert.equal(options.counts.router, 0);
    assert.equal(result.transaction.from, owner);
    const [, , params] = executorAbi.decodeFunctionData("startArbitrage", result.transaction.data);
    assert.equal(params.deadline, 756n);
    assert.equal(params.minProfit, 25000000000000n);
  });

  it("qualifies at the one-cent mainnet floor and rejects one wei below it", async function () {
    const floorWei = 5000000000000n; // $0.01 at $2,000 per WETH
    for (const difference of [1n, 0n, -1n]) {
      const expectedNet = floorWei + difference;
      const options = fixture({ netWei: 20000000000000n - gasCostWei + expectedNet });
      options.config.chainId = 42161n;
      options.config.minProfitUsd = 0.01;
      const [result] = await scanPair(options);
      assert.equal(result.gasCosts.gasCostWei, gasArgs[0] * gasArgs[2]);
      assert.equal(result.netProfitWei, expectedNet);
      assert.equal(result.isOpportunity, difference >= 0n);
      assert.equal(result.netPnlUsd, difference > 0n ? "0.010000000000002"
        : difference < 0n ? "0.009999999999998" : "0.01");
      if (result.isOpportunity) assert.equal(result.params.minProfit, 20000000000000n + floorWei);
    }
  });

  it("prices actual direct callback calldata and encodes the full all-in guard", async function () {
    const entryPoint = "startUniV3FlashSwap";
    const options = fixture({ entryPoint });
    const candidate = {
      entryPoint, pair: { ...options.pair, legOut: { ...UNISWAP_V3, tokenOut: middle, v3Fee: 500 } },
      tradeSizeHuman: options.pair.tradeSizes[0], amountIn, intermediateOut: firstOut,
      finalOut: amountIn + 25000000000000n, flashLoanPremiumBps: 0n,
    };
    const run = () => prepareExact(options.provider, candidate, { number: block, timestamp: 456 },
      options.ethUsdPrice, executor);
    const result = await run();
    assert.equal(result.qualifies, true);
    assert.equal(result.netWei, 5000000000000n);
    assert.equal(result.costs.l1DataCostWei, 5000000000000n);
    assert.equal(result.costs.l2ExecutionCostWei, 15000000000000n);
    assert.equal(result.failedFeeWei, null);
    const [, , params] = executorAbi.decodeFunctionData(entryPoint, result.transaction.data);
    assert.equal(params.minProfit, 25000000000000n);
    assert.equal(options.counts.gas, 2);
    candidate.finalOut -= 1n;
    assert.equal((await run()).qualifies, false);
  });

  it("does not qualify a candidate with a missing USD mark", async function () {
    const options = fixture();
    options.config.chainId = 42161n;
    const [result] = await scanPair({ ...options, ethUsdPrice: NaN });
    assert.equal(result.isOpportunity, false);
    assert.equal(result.netPnlUsd, null);
    assert.equal(options.counts.gas, 0);
  });

  it("keeps repricing the guarded payload when L1 posting cost stabilizes after three estimates", async function () {
    let attempt = 0;
    const options = fixture({ gasForCalldata: () => {
      const l1 = 50000n + BigInt(Math.min(attempt++, 3));
      return [150000n + l1, l1, 100000000n, 999999999n];
    } });
    options.config.chainId = 42161n;
    const [result] = await scanPair(options);
    assert.equal(options.counts.gas, 5);
    assert.equal(result.isOpportunity, true);
    assert.equal(result.params.minProfit, result.gasCosts.gasCostWei + 10000000000000n);
  });

  it("validates the mainnet price and sequencer state at the quote block", async function () {
    const abi = new ethers.Interface([
      "function decimals() returns (uint8)",
      "function latestRoundData() returns (uint80,int256,uint256,uint256,uint80)",
    ]);
    const now = 200000n;
    const price = async ({ outage = 0n, since = 5000n, priceAge = 1n, answered = 8n } = {}) =>
      getEthUsdPrice({ async call({ to, data, blockTag }) {
        assert.equal(blockTag, block);
        const { name } = abi.parseTransaction({ data });
        if (name === "decimals") return abi.encodeFunctionResult(name, [8]);
        const sequencer = to.toLowerCase().startsWith("0xfdb631");
        return abi.encodeFunctionResult(name, sequencer
          ? [1n, outage, now - since, now - since, 1n]
          : [8n, 200099123456n, now - priceAge, now - priceAge, answered]);
      } }, 42161n, block, Number(now));
    assert.equal(await price(), 2000.99123456);
    await assert.rejects(price({ outage: 1n }), /sequencer status/);
    await assert.rejects(price({ since: 3600n }), /sequencer status/);
    await assert.rejects(price({ priceAge: 86401n }), /stale/);
    await assert.rejects(price({ answered: 7n }), /invalid ETH\/USD/);
  });
});
