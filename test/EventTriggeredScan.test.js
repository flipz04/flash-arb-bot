const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { buildWatcherRoutes, UNISWAP_V3 } = require("../bot/mainnet-routes");
const { evaluateDelay, focusedRoutes, affectedRoutes, matchesHead, rankCandidatesByNet } = require("../scripts/event-triggered-scan");
const { simulateWhileFresh } = require("../bot/freshness");

describe("Read-only event scan", function () {
  it("focuses on the two replay directions and keeps the deployed catalog's sizes", function () {
    const routes = focusedRoutes();
    assert.equal(routes.length, 2);
    assert.equal(routes.reduce((count, route) =>
      count + route.legOut.v3FeeTiers.length * route.legBack.v3FeeTiers.length * route.tradeSizes.length, 0), 12);
    for (const route of routes) {
      assert.deepEqual(route.tradeSizes, ["0.05", "0.25", "1"]);
      assert.equal(route.intermediateToken.symbol, "USDC");
    }
  });

  it("scopes PancakeSwap events to the affected tier in both directions", function () {
    const primary = "0xC6962004f452bE9203591991D15f6b388e09E8D0";
    const pancake100 = "0x7fCDC35463E3770c2fB992716Cd070B63540b947";
    const pancake500 = "0xd9e2a1a61B6E61b275cEc326465d417e52C1b95c";
    const routes = focusedRoutes();
    const only100 = affectedRoutes(routes, [pancake100]);
    assert.equal(only100.length, 2);
    assert.deepEqual(only100.map(({ legOut, legBack }) =>
      [legOut, legBack].find((leg) => leg.name === "PancakeSwap V3").v3FeeTiers), [[100], [100]]);
    assert.deepEqual(affectedRoutes(routes, [pancake100, pancake500]), routes);
    assert.deepEqual(affectedRoutes(routes, [pancake100, primary]), routes);
    assert.deepEqual(affectedRoutes(routes, [ethers.ZeroAddress]), []);
  });

  it("funds each expanded market from Uniswap and isolates affected markets", function () {
    const routes = buildWatcherRoutes(true);
    assert.deepEqual(routes.map(({ intermediateToken }) => intermediateToken.symbol), ["USDC", "WBTC", "USD₮0"]);
    assert.ok(routes.every(({ legOut }) => legOut.factory === UNISWAP_V3.factory));
    const [, btc, usdt] = routes;
    assert.deepEqual(affectedRoutes(routes, [btc.legBack.pools[100]]), [btc]);
    assert.deepEqual(affectedRoutes(routes, [btc.legOut.pools[500], usdt.legBack.pools[100]]), [btc, usdt]);
    const aave = buildWatcherRoutes();
    assert.equal(affectedRoutes(aave, [btc.legBack.pools[100]]).length, 2);
  });

  it("rejects stale heads and a same-height reorg", function () {
    const quote = { number: 8, hash: "0xabc" };
    assert.equal(matchesHead(quote, { ...quote }), true);
    assert.equal(matchesHead(quote, { ...quote, number: 9 }), false);
    assert.equal(matchesHead(quote, { ...quote, hash: "0xdef" }), false);
    assert.equal(matchesHead(quote, null), false);
    assert.equal(matchesHead(quote, { ...quote }, 9), false);
  });

  it("skips stale simulations and discards a success if the head moves during eth_call", async function () {
    const quoted = { number: 12, hash: "0xabc", timestamp: Math.floor(Date.now() / 1000) };
    const advanced = { number: 13, hash: "0xdef" };
    const reverted = { number: 12, hash: "0x123" };
    const passing = { simulationPassed: true };
    const simulate = async () => passing;
    const check = (heads, invoke = simulate) => simulateWhileFresh({
      quoted, simulate: invoke,
      provider: { getBlock: async (tag) => {
        assert.equal(tag, "latest");
        return heads.shift();
      } },
    });
    assert.deepEqual(await check([advanced], () => assert.fail()), { outcome: null, fresh: false });
    assert.deepEqual(await check([quoted, reverted]), { outcome: passing, fresh: false });
    assert.deepEqual(await check([quoted, quoted]), { outcome: passing, fresh: true });
    const old = { ...quoted, timestamp: quoted.timestamp - 31 };
    assert.deepEqual(await simulateWhileFresh({
      quoted: old, provider: { getBlock: async () => old }, simulate: () => assert.fail("stale block simulated"),
    }), { outcome: null, fresh: false });
  });

  it("retains the original slippage bounds and prices delayed failures separately", function () {
    const params = { leg1: { minAmountOut: 20n }, leg2: { minAmountOut: 10n }, minProfit: 5n };
    const fee = ethers.parseEther("0.00001");
    const failedFee = ethers.parseEther("0.00002");
    const initial = { intermediateOut: 20n, finalOut: 10n, grossProfit: ethers.parseEther("0.001") };
    const success = evaluateDelay(initial, params, fee, failedFee, 1000);
    assert.deepEqual(success, { status: "passes-guards", netUsd: 0.99, qualifies: true });
    for (const moved of [
      { ...initial, intermediateOut: 19n },
      { ...initial, finalOut: 9n },
      { ...initial, grossProfit: 4n },
    ]) {
      const fail = evaluateDelay(moved, params, fee, failedFee, 1000);
      assert.deepEqual(fail, { status: "estimated-revert", netUsd: -0.02, qualifies: false });
    }
    assert.deepEqual(evaluateDelay(null, params, fee, failedFee, 1000),
      { status: "unavailable", netUsd: null });
  });

  it("ranks by net, skips provably inferior routes, and retains fee errors", async function () {
    const candidates = [
      { id: "large fee", grossProfit: 100n, grossProfitUsd: 0.1 },
      { id: "missing fee", grossProfit: 90n, grossProfitUsd: 0.09 },
      { id: "small fee", grossProfit: 80n, grossProfitUsd: 0.08 },
      { id: "cannot beat", grossProfit: 60n, grossProfitUsd: 0.06 },
    ];
    const price = async ({ id }) => {
      if (id === "missing fee") throw Error("fee RPC failed");
      if (id === "large fee") return { netWei: 50n, qualifies: true };
      if (id === "small fee") return { netWei: 70n, qualifies: true };
      assert.fail("Unnecessary gas RPC");
    };
    const result = await rankCandidatesByNet(candidates.slice().reverse(), price, () => true);
    assert.equal(result.best.candidate.id, "small fee");
    assert.equal(result.attempted, 3);
    assert.equal(result.contenders, 4);
    assert.deepEqual(result.errors, ["fee RPC failed"]);
  });

  it("does not issue further fee requests after the quoted head is superseded", async function () {
    const candidates = [{ grossProfit: 8n, grossProfitUsd: 0.08 }, { grossProfit: 5n, grossProfitUsd: 0.05 }];
    let current = true;
    const result = await rankCandidatesByNet(candidates, async () => {
      assert.equal(current, true);
      current = false;
      return { netWei: 1n };
    }, () => current);
    assert.equal(result.attempted, 1);
  });
});
