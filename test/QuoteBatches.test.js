const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { V2_ROUTER_ABI } = require("../bot/abis");
const { quoteMany } = require("../bot/prices");

const multicall = new ethers.Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) returns ((bool success,bytes returnData)[])",
]);
const router = new ethers.Interface(V2_ROUTER_ABI);
const requests = [1n, 2n, 3n, 4n].map((amountIn) => ({
  kind: "V2", router: "0x0000000000000000000000000000000000000001",
  tokenIn: "0x0000000000000000000000000000000000000002",
  tokenOut: "0x0000000000000000000000000000000000000003", amountIn,
}));

describe("Multicall gas limits", function () {
  it("splits exhausted batches in order and isolates an exhausted singleton", async function () {
    const attempts = [];
    const provider = {
      async call({ data, blockTag }) {
        assert.equal(blockTag, 456);
        const [calls] = multicall.decodeFunctionData("aggregate3", data);
        const amounts = calls.map(({ callData }) => router.decodeFunctionData("getAmountsOut", callData)[0]);
        attempts.push(amounts);
        if (amounts.length > 2 || amounts.includes(3n)) {
          throw Object.assign(Error("missing revert data"), { info: { error: { message: "out of gas" } } });
        }
        return multicall.encodeFunctionResult("aggregate3", [
          amounts.map((amount) => [true, router.encodeFunctionResult("getAmountsOut", [[amount, amount * 2n]])]),
        ]);
      },
    };
    const result = await quoteMany(provider, requests, 456, 4, false);
    assert.deepEqual(result, [2n, 4n, null, 8n]);
    assert.deepEqual(attempts, [[1n, 2n, 3n, 4n], [1n, 2n], [3n, 4n], [3n], [4n]]);
  });

  it("keeps historical-state failure distinct from a missing liquidity quote", async function () {
    let calls = 0;
    const provider = { async call() { calls++; throw Error("historical state is not available"); } };
    await assert.rejects(quoteMany(provider, requests, 456, 4, false), /historical state/);
    assert.equal(calls, 1);
  });

  it("limits independent batches and preserves their original result order", async function () {
    const release = new Map();
    const provider = {
      async call({ data, blockTag }) {
        assert.equal(blockTag, 456);
        const [[{ callData }]] = multicall.decodeFunctionData("aggregate3", data);
        const [amount] = router.decodeFunctionData("getAmountsOut", callData);
        await new Promise((resolve) => release.set(amount, resolve));
        return multicall.encodeFunctionResult("aggregate3", [[
          [true, router.encodeFunctionResult("getAmountsOut", [[amount, amount * 2n]])],
        ]]);
      },
    };
    const result = quoteMany(provider, requests, 456, 1, false, 2);
    assert.deepEqual([...release.keys()], [1n, 2n]);
    release.get(2n)();
    await new Promise(setImmediate);
    assert.deepEqual([...release.keys()], [1n, 2n, 3n]);
    release.get(3n)();
    await new Promise(setImmediate);
    release.get(4n)();
    release.get(1n)();
    assert.deepEqual(await result, [2n, 4n, 6n, 8n]);
  });
});
