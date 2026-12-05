const assert = require("node:assert/strict");
const { artifacts, ethers } = require("hardhat");
const { createRoundTripQuotes } = require("../scripts/round-trip-quotes");
const { focusedRoutes, quoteBlock } = require("../scripts/event-triggered-scan");
const { scanPairs, mainnetQuoteInputCalls } = require("../bot/scanner");
const { MULTICALL_INTERFACE, MULTICALL3_ADDRESS } = require("../bot/prices");

describe("Single-call research quotes", function () {
  it("deduplicates the first swap and quotes each return at the exact intermediate amount", async function () {
    const artifact = await artifacts.readArtifact("RoundTripQuoter");
    const abi = new ethers.Interface(artifact.abi);
    const borrowedToken = { address: "0x0000000000000000000000000000000000000011" };
    const intermediateToken = { address: "0x0000000000000000000000000000000000000012" };
    const legOut = { kind: "V3", quoter: "0x0000000000000000000000000000000000000013", v3Fee: 500 };
    const legBack = { kind: "V3", quoter: "0x0000000000000000000000000000000000000014", v3Fee: 100 };
    const pair = { borrowedToken, intermediateToken, legOut, legBack };
    let observed;
    const provider = {
      async send(method, [{ to, data }, block, state]) {
        assert.equal(method, "eth_call");
        assert.equal(block, "0x7b");
        assert.deepEqual(state, { [to]: { code: artifact.deployedBytecode } });
        const [first, routes] = abi.decodeFunctionData("quote", data);
        assert.equal(first.length, 1);
        assert.equal(routes.length, 2);
        assert.deepEqual(routes.map(({ firstSwap }) => firstSwap), [0n, 0n]);
        assert.equal(first[0].amountIn, 100n);
        observed = await ethers.provider.send("eth_call", [
          { to, data }, "latest",
          {
            ...state,
            // At offset 0x44, the V3 quoter receives amountIn. The first mock
            // returns twice that value and the return mock returns it verbatim.
            [legOut.quoter]: { code: "0x60443560020260005260206000f3" },
            [legBack.quoter]: { code: "0x60443560005260206000f3" },
          },
        ]);
        return observed;
      },
    };
    const quote = createRoundTripQuotes(provider, artifact);
    const rows = await quote([{ pair, amountIn: 100n }, { pair, amountIn: 100n }], 123);
    assert.ok(observed);
    assert.deepEqual(rows.map(({ intermediateOut, finalOut }) => [intermediateOut, finalOut]), [
      [200n, 200n], [200n, 200n],
    ]);
  });

  function constantOutput(value) {
    return "0x7f" + ethers.toBeHex(value, 32).slice(2) + "60005260206000f3";
  }

  function poolCode(spot, fee) {
    const spotCode = constantOutput(spot).slice(2);
    const feeJump = ethers.toBeHex(15 + spotCode.length / 2, 1).slice(2);
    return "0x60003560e01c63" + ethers.id("fee()").slice(2, 10) + "1460" + feeJump +
      "57" + spotCode + "5b" + constantOutput(fee).slice(2);
  }

  const [uniOut] = focusedRoutes().filter(({ legOut }) => legOut.name === "Uniswap V3");
  const uni = "0xC6962004f452bE9203591991D15f6b388e09E8D0";
  const cake100 = "0x7fCDC35463E3770c2fB992716Cd070B63540b947";
  const cake500 = "0xd9e2a1a61B6E61b275cEc326465d417e52C1b95c";
  const q64 = 1n << 64n;
  const boundary100 = 18452280126903975945n;
  const boundary500 = 18455972059739421326n;
  const amount = ethers.parseEther("0.05");
  const middleAmount = 2000n;
  const exactOut = amount + 1n;

  function fixtureProvider(spots) {
    const premiumAbi = new ethers.Interface(["function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)"]);
    return {
      call: async ({ data, blockTag }) => {
        assert.equal(data, premiumAbi.encodeFunctionData("FLASHLOAN_PREMIUM_TOTAL"));
        assert.equal(blockTag, 123);
        return premiumAbi.encodeFunctionResult("FLASHLOAN_PREMIUM_TOTAL", [5n]);
      },
      send: async (method, [tx, block, state]) => {
        assert.equal(method, "eth_call");
        assert.equal(block, "0x7b");
        return ethers.provider.send(method, [
          tx, "latest", {
            ...state,
            [uni]: { code: poolCode(spots.uni, 500) },
            [cake100]: { code: spots.cake100 == null ? "0x60006000fd" : poolCode(spots.cake100, spots.fee100 ?? 100) },
            [cake500]: { code: poolCode(spots.cake500, 500) },
            [uniOut.legOut.quoter]: { code: constantOutput(middleAmount) },
            [uniOut.legBack.quoter]: { code: constantOutput(exactOut) },
            [ethers.ZeroAddress]: { code: "0x60006000fd" },
          },
        ]);
      },
    };
  }

  function buildJob(fee, overrides = {}) {
    return {
      pair: {
        ...uniOut, ...overrides,
        legOut: { ...uniOut.legOut, v3Fee: 500 },
        legBack: { ...uniOut.legBack, v3Fee: fee, ...overrides.legBack },
      },
      amountIn: amount,
    };
  }

  it("prunes at the conservative fee bound and retains a tiny positive exact quote", async function () {
    const artifact = await artifacts.readArtifact("RoundTripQuoter");
    const jobs = [buildJob(100), buildJob(500)];
    const provider = fixtureProvider({ uni: boundary100, cake100: q64, cake500: q64 - 10n ** 17n });
    const screen = createRoundTripQuotes(provider, artifact, { spotScreen: true });
    assert.deepEqual(await screen(jobs, 123), [
      { intermediateOut: 0n, finalOut: 0n, spotPruned: true },
      { intermediateOut: middleAmount, finalOut: exactOut, spotPruned: false },
    ]);

    for (const [fee, bound] of [[100, boundary100], [500, boundary500]]) {
      const feeProduct = 999500n * (1000000n - BigInt(fee));
      const exactBoundarySquared = 10n ** 12n * q64 ** 2n;
      assert(bound ** 2n * feeProduct <= exactBoundarySquared);
      assert((bound + 1n) ** 2n * feeProduct > exactBoundarySquared);

      const above = fixtureProvider({ uni: bound + 1n, cake100: q64, cake500: q64 });
      const [result] = await createRoundTripQuotes(above, artifact, { spotScreen: true })([buildJob(fee)], 123);
      assert.deepEqual(result, { intermediateOut: middleAmount, finalOut: exactOut, spotPruned: false });
    }
  });

  it("quotes normally if a pool is unsupported, its spot read fails, or the swap direction is reversed", async function () {
    const artifact = await artifacts.readArtifact("RoundTripQuoter");
    const provider = fixtureProvider({ uni: boundary100, cake100: null, cake500: q64 });
    const reversed = {
      ...uniOut,
      borrowedToken: uniOut.intermediateToken,
      intermediateToken: uniOut.borrowedToken,
    };
    const jobs = [buildJob(100), buildJob(3000), buildJob(500, reversed)];
    const rows = await createRoundTripQuotes(provider, artifact, { spotScreen: true })(jobs, 123);
    assert.deepEqual(rows, jobs.map(() => ({
      intermediateOut: middleAmount, finalOut: exactOut, spotPruned: false,
    })));
    const mismatchedFee = fixtureProvider({ uni: boundary100, cake100: q64, cake500: q64, fee100: 200 });
    const [mismatched] = await createRoundTripQuotes(mismatchedFee, artifact, { spotScreen: true })([buildJob(100)], 123);
    assert.equal(mismatched.spotPruned, false);
  });

  it("reports pruned rows separately from quote errors and shares retained first swaps", async function () {
    const artifact = await artifacts.readArtifact("RoundTripQuoter");
    const provider = fixtureProvider({ uni: boundary100, cake100: q64, cake500: q64 - 10n ** 17n });
    const unavailable = { ...uniOut, legBack: { ...uniOut.legBack, quoter: ethers.ZeroAddress, v3FeeTiers: [100] } };
    const rows = await scanPairs({
      provider, pairs: [uniOut, unavailable].map((pair) => ({ ...pair, tradeSizes: ["0.05"] })),
      config: { chainId: 42161n }, quoteBlockNumber: 123, ethUsdPrice: 1600,
      quoteRoundTrips: createRoundTripQuotes(provider, artifact, { spotScreen: true }),
    });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].finalOut, exactOut);
    assert.equal(rows[0].legBackFee, 500);
    assert.equal(rows[0].premium, amount * 5n / 10000n);
    assert.equal(rows[1].spotPruned, true);
    assert.equal(rows[1].error, undefined);
    assert.equal(rows[1].grossProfit, null);
    assert.match(rows[2].error, /Second swap quote unavailable/);
  });

  it("batches pinned quotes and checked oracle data with Aave or direct funding", async function () {
    const artifact = await artifacts.readArtifact("RoundTripQuoter");
    const abi = new ethers.Interface(artifact.abi);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const now = 100000;
    let oracleAge = 2;
    let calls = 0;
    let uniV3FlashSwap = false;
    const provider = {
      getBlock: async (number) => ({ number, timestamp: now }),
      async send(method, [tx, tag, state]) {
        calls++;
        assert.equal(method, "eth_call");
        assert.equal(tag, "0x7b");
        assert.equal(tx.to, MULTICALL3_ADDRESS);
        const [batch] = MULTICALL_INTERFACE.decodeFunctionData("aggregate3", tx.data);
        assert.equal(state[batch[0].target.toLowerCase()].code, artifact.deployedBytecode);
        assert.equal(abi.parseTransaction({ data: batch[0].callData }).name, "quoteScreened");
        assert.deepEqual(batch.slice(1).map(({ target, allowFailure, callData }) =>
          [target.toLowerCase(), allowFailure, callData]),
        mainnetQuoteInputCalls.slice(uniV3FlashSwap ? 1 : 0).map(([target, allowFailure, callData]) =>
          [target.toLowerCase(), allowFailure, callData]));
        const roundTypes = ["uint80", "int256", "uint256", "uint256", "uint80"];
        const outputs = [
          abi.encodeFunctionResult("quoteScreened", [[[middleAmount, exactOut], [0n, 0n]], [false, true]]),
          ...(uniV3FlashSwap ? [] : [coder.encode(["uint128"], [5])]),
          coder.encode(roundTypes, [1, 160000000000n, 0, now - oracleAge, 1]),
          coder.encode(["uint8"], [8]),
          coder.encode(roundTypes, [1, 0, now - 4000, now - 4000, 1]),
        ];
        return MULTICALL_INTERFACE.encodeFunctionResult("aggregate3", [outputs.map((output) => [true, output])]);
      },
    };
    const scan = () => {
      const quoteRoundTrips = createRoundTripQuotes(provider, artifact, {
        spotScreen: true, batchInputs: true, uniV3FlashSwap,
      });
      return quoteBlock(provider, 123, [{ ...uniOut, tradeSizes: ["0.05"] }],
        { quoteRoundTrips, batchInputs: true, uniV3FlashSwap });
    };
    const valid = await scan();
    assert.equal(calls, 1);
    assert.equal(valid.price, 1600);
    assert.equal(valid.rows[0].premium, amount * 5n / 10000n);
    assert.equal(valid.rows[1].spotPruned, true);
    uniV3FlashSwap = true;
    const direct = await scan();
    assert.equal(calls, 2);
    assert.equal(direct.price, valid.price);
    assert.equal(direct.rows[0].entryPoint, "startUniV3FlashSwap");
    assert.equal(direct.rows[0].premium, 0n);
    assert.equal(direct.rows[1].spotPruned, true);
    oracleAge = 86401;
    await assert.rejects(scan(), /price is stale/);
  });
});
