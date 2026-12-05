const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { verifyExecutor } = require("../scripts/deploy-uni-v3-flash-swap");
const { abi } = require("../artifacts/contracts/UniV3FlashSwapExecutor.sol/UniV3FlashSwapExecutor.json");
const { UNISWAP_V3 } = require("../bot/mainnet-routes");

describe("Direct executor deployment verification", function () {
  it("requires matching runtime code and constructor wiring at the pinned block", async function () {
    const iface = new ethers.Interface(abi);
    const target = "0x0000000000000000000000000000000000000010";
    const owner = "0x0000000000000000000000000000000000000011";
    const expectedRuntime = "0x6000";
    let runtime = expectedRuntime;
    const values = {
      owner,
      UNI_V3_FACTORY: UNISWAP_V3.factory,
      ADDRESSES_PROVIDER: "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb",
      POOL: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
    };
    const provider = {
      async getCode(to, blockTag) {
        assert.equal(to, target);
        assert.equal(blockTag, 123);
        return runtime;
      },
      async call({ to, data, blockTag }) {
        assert.equal(to, target);
        assert.equal(blockTag, 123);
        const { name } = iface.parseTransaction({ data });
        return iface.encodeFunctionResult(name, [values[name]]);
      },
    };
    const verify = () => verifyExecutor(provider, target, 123, owner, expectedRuntime);
    await verify();
    for (const get of Object.keys(values)) {
      const original = values[get];
      values[get] = ethers.ZeroAddress;
      await assert.rejects(verify(), /differs from the expected values/);
      values[get] = original;
    }
    runtime = "0x6001";
    await assert.rejects(verify(), /runtime differs/);
  });
});
