const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { FLASH_ARB_EXECUTOR_ABI } = require("../bot/abis");
const { UNISWAP_V3 } = require("../bot/mainnet-routes");
const { scanTradeSize } = require("../bot/scanner");
const { replayReceipt } = require("../scripts/replay-receipt");

const amount = ethers.parseEther("1");
const payout = ethers.parseEther("0.01");
const abi = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

describe("Uniswap V3 direct flash swap", function () {
  async function setup() {
    const [owner, other] = await ethers.getSigners();
    const asset = await ethers.deployContract("MockERC20", ["Borrow", "BOR"]);
    const intermediate = await ethers.deployContract("MockERC20", ["Middle", "MID"]);
    const aavePool = await ethers.deployContract("MockPool");
    const addresses = await ethers.deployContract("MockPoolAddressesProvider", [await aavePool.getAddress()]);
    const pool = await ethers.deployContract("MockUniV3Pool", [await asset.getAddress(), await intermediate.getAddress()]);
    const router = await ethers.deployContract("MockRouter");
    const executor = await ethers.deployContract("UniV3FlashSwapExecutor", [
      await addresses.getAddress(), owner.address, await pool.getAddress(),
    ]);

    await intermediate.mint(await pool.getAddress(), amount);
    await asset.mint(await pool.getAddress(), amount);
    await router.setRate(await intermediate.getAddress(), await asset.getAddress(), amount + payout);
    await router.setRate(await asset.getAddress(), await intermediate.getAddress(), amount + payout);
    const params = {
      leg1: { kind: 1, router: UNISWAP_V3.router, tokenOut: await intermediate.getAddress(), v3Fee: 500, minAmountOut: amount },
      leg2: { kind: 1, router: await router.getAddress(), tokenOut: await asset.getAddress(), v3Fee: 100, minAmountOut: amount },
      minProfit: payout,
      deadline: (await ethers.provider.getBlock("latest")).timestamp + 60,
    };
    return { owner, other, asset, intermediate, aavePool, pool, executor, params };
  }

  it("settles both token directions at the pool and reconciles the receipt with zero Aave premium", async function () {
    const { owner, asset, intermediate, aavePool, pool, executor, params } = await loadFixture(setup);
    const target = await executor.getAddress();
    const borrowed = await asset.getAddress();
    const tx = {
      to: target, from: owner.address,
      data: abi.encodeFunctionData("startUniV3FlashSwap", [borrowed, amount, params]),
    };
    const result = await replayReceipt({
      candidate: { transaction: tx, premium: 0n },
      signer: owner,
      readL1: async () => ({ gasEstimateForL1: 200n, baseFee: 100n }),
    });
    expect(result.measuredPayout).to.equal(payout);
    expect(result.premium).to.equal(0n);
    expect(result.estimatedNetWei).to.equal(payout - result.totalFeesWei);
    expect(await asset.balanceOf(await pool.getAddress())).to.equal(amount * 2n);
    expect(await asset.balanceOf(await aavePool.getAddress())).to.equal(0n);

    const reverse = {
      ...params, leg1: { ...params.leg1, tokenOut: borrowed },
      leg2: { ...params.leg2, tokenOut: await intermediate.getAddress() },
    };
    await expect(executor.startUniV3FlashSwap(await intermediate.getAddress(), amount, reverse))
      .to.changeTokenBalance(intermediate, owner, payout);
  });

  it("rejects unauthorized calls, invalid pools, partial fills, and insufficient output atomically", async function () {
    const { other, asset, intermediate, owner, pool, executor, params } = await loadFixture(setup);
    const borrowed = await asset.getAddress();
    const payload = "0x" + abi.encodeFunctionData("startUniV3FlashSwap", [borrowed, amount, params]).slice(10);
    await expect(executor.connect(other).startUniV3FlashSwap(borrowed, amount, params))
      .to.be.revertedWithCustomError(executor, "OwnableUnauthorizedAccount");
    await expect(executor.uniswapV3SwapCallback(amount, -amount, payload)).to.be.revertedWith("CALLER_NOT_UNI_POOL");
    await expect(executor.startUniV3FlashSwap(borrowed, amount, {
      ...params, leg1: { ...params.leg1, v3Fee: 100 },
    })).to.be.revertedWith("POOL_NOT_FOUND");
    await pool.setPartialFill(true);
    await expect(executor.startUniV3FlashSwap(borrowed, amount, params)).to.be.revertedWith("PARTIAL_FIRST_SWAP");
    await pool.setPartialFill(false);
    await expect(executor.startUniV3FlashSwap(borrowed, amount, {
      ...params, leg1: { ...params.leg1, minAmountOut: amount + 1n },
    })).to.be.revertedWith("INSUFFICIENT_FIRST_OUTPUT");
    await expect(executor.startUniV3FlashSwap(borrowed, amount, { ...params, minProfit: payout + 1n }))
      .to.be.revertedWith("NOT_PROFITABLE");
    expect(await asset.balanceOf(owner.address)).to.equal(0n);
    expect(await intermediate.balanceOf(await pool.getAddress())).to.equal(amount);
  });

  it("only qualifies the direct calldata when the post-swap surplus also covers its all-in fee", async function () {
    const pair = {
      borrowedToken: { address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", decimals: 18, isWeth: true },
      legOut: { ...UNISWAP_V3, tokenOut: ethers.ZeroAddress, v3Fee: 500 },
      intermediateToken: { address: ethers.ZeroAddress },
      legBack: { ...UNISWAP_V3, tokenOut: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", v3Fee: 100 },
    };
    const options = {
      config: {
        chainId: 42161n, contractAddress: UNISWAP_V3.router, slippageBps: 50n,
        transactionDeadline: 1234, minProfitUsd: 0,
      },
      pair, amountIn: amount, ethUsdPrice: 1600, flashLoanPremiumBps: 5n,
      executor: null, getOwner: async () => UNISWAP_V3.quoter,
      quote: async (leg) => leg === pair.legOut ? amount : amount + 101n,
      getGasComponents: async () => ({
        gasEstimate: 100n, gasEstimateForL1: 20n, baseFee: 1n, l1BaseFeeEstimate: 1n,
      }),
    };
    const aave = await scanTradeSize(options);
    expect(aave.isOpportunity).to.equal(false);
    expect(aave.premium).to.equal(amount * 5n / 10000n);
    const config = { ...options.config, uniV3FlashSwap: true };
    const direct = await scanTradeSize({ ...options, config });
    expect(direct.isOpportunity).to.equal(true);
    expect(direct.premium).to.equal(0n);
    expect(direct.netProfitWei).to.equal(1n);
    const method = abi.parseTransaction(direct.transaction);
    expect(method.name).to.equal("startUniV3FlashSwap");
    expect(method.args[2].minProfit).to.equal(101n);
    const breakEven = await scanTradeSize({ ...options, config, quote: async () => amount + 100n });
    expect(breakEven.isOpportunity).to.equal(false);
    expect(breakEven.netProfitWei).to.equal(0n);
    await expect(scanTradeSize({ ...options, config, pair: {
      ...pair, legOut: { ...pair.legOut, quoter: ethers.ZeroAddress },
    } })).to.be.rejectedWith("Direct flash swaps require a Uniswap V3 first leg");
  });
});
