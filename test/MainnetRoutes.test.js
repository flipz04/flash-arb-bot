const assert = require("node:assert/strict");
const { buildMainnetRoutes, parseMainnetTradeSizes } = require("../bot/mainnet-routes");
const { buildDiscoveryPairs, TOKEN_CANDIDATES, VENUES } = require("../bot/mainnet-discovery");

describe("Mainnet scanner coverage", function () {
  it("builds both directions across distinct pools on five venues for seven WETH markets", function () {
    const routes = buildMainnetRoutes();
    assert.equal(routes.length, 88);
    assert.ok(routes.filter(({ intermediateToken }) => intermediateToken.symbol === "weETH")
      .every(({ legOut, legBack }) => ![legOut.name, legBack.name].includes("SushiSwap V2")));
    assert.equal(new Set(routes.map((route) => route.intermediateToken.address)).size, 7);
    assert.equal(new Set(routes.map((route) => route.legOut.name)).size, 5);
    for (const route of routes) {
      assert.notEqual(route.legOut.router, route.legBack.router);
      assert.equal(route.legOut.tokenOut, route.intermediateToken.address);
      assert.equal(route.legBack.tokenOut, route.borrowedToken.address);
      assert.ok(routes.some((other) =>
        other.intermediateToken === route.intermediateToken &&
        other.legOut.router === route.legBack.router && other.legBack.router === route.legOut.router
      ));
    }
  });

  it("limits PancakeSwap V3 to the existing USDC routes and the WBTC tier 100 route", function () {
    const routes = buildMainnetRoutes().filter(({ label }) => label.includes("PancakeSwap"));
    const usdc = routes.filter(({ intermediateToken }) => intermediateToken.symbol === "USDC");
    const wbtc = routes.filter(({ intermediateToken }) => intermediateToken.symbol === "WBTC");
    assert.equal(routes.length, 10);
    assert.equal(usdc.length, 8);
    for (const route of usdc) {
      const leg = [route.legOut, route.legBack].find(({ name }) => name === "PancakeSwap V3");
      assert.deepEqual(leg.v3FeeTiers, [100, 500]);
      assert.equal(leg.kind, "V3");
    }
    assert.equal(wbtc.length, 2);
    for (const route of wbtc) {
      const legs = [route.legOut, route.legBack];
      assert.ok(legs.some(({ name, kind }) => name === "Camelot Algebra" && kind === "ALGEBRA"));
      assert.deepEqual(legs.find(({ name }) => name === "PancakeSwap V3").v3FeeTiers, [100]);
      assert.deepEqual(route.tradeSizes, ["0.05", "0.25", "1"]);
    }
  });

  it("validates and deduplicates a custom grid in WETH base units", function () {
    const sizes = parseMainnetTradeSizes("0.01, 0.10, 0.1, 0.50, 2");
    assert.equal(sizes.length, 4);
    assert.ok(buildMainnetRoutes(sizes).every((route) => route.tradeSizes === sizes));
    for (const value of ["", "0.1,", "0", "-1", "1e-3", "1,2,3,4,5,6,7,8,9"]) {
      assert.throws(() => parseMainnetTradeSizes(value), /MAINNET_TRADE_SIZES/);
    }
  });

  it("uses PancakeSwap's 0.25 percent tier", function () {
    const venue = VENUES.find(({ name }) => name === "PancakeSwap V3");
    assert.deepEqual(venue.fees, [100, 500, 2500, 10000]);
  });

  it("retains discovery's original market grid and adds two targeted weETH markets", function () {
    assert.equal(VENUES.length, 6);
    const original = TOKEN_CANDIDATES.filter((token) => token.symbol !== "weETH");
    assert.equal(buildDiscoveryPairs(original).length, 45);
    const pairs = buildDiscoveryPairs(TOKEN_CANDIDATES);
    assert.equal(pairs.length, 47);
    assert.deepEqual(
      pairs.filter(([, token]) => token.symbol === "weETH").map(([token]) => token.symbol),
      ["WETH", "USDC"]
    );
  });
});
