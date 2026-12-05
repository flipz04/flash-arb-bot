const { ethers } = require("ethers");
const { buildMainnetRoutes, parseMainnetTradeSizes } = require("../bot/mainnet-routes");
const { buildParams } = require("../bot/executor");
const { getEthUsdPrice, scanPairs } = require("../bot/scanner");
const { FLASH_ARB_EXECUTOR_ABI } = require("../bot/abis");
const { replayReceipt } = require("./replay-receipt");

const executor = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);
const cases = new Map([
  [529730891, [{
    buy: "PancakeSwap V3", sell: "Uniswap V3", fee: 500, size: "1",
    hash: "0xf4f21ab36041e1fd89ddbbcb9860c4657dd883601cce7ff55c22d29a2106c759",
  }, {
    buy: "PancakeSwap V3", sell: "Uniswap V3", fee: 500, size: "1.25",
    hash: "0x5a6f99ef13b206ce13a7adc84d310a40c4b8e3e615e92a62033546ac71ec3c3b",
  }]],
  [529730892, [{
    buy: "Uniswap V3", sell: "PancakeSwap V3", fee: 100, size: "0.05",
    hash: "0x48841a4437ed1bbee2a38e85c0d7468d0323a6cfd911e969aed3d11d92a4592c",
  }, {
    buy: "Uniswap V3", sell: "PancakeSwap V3", fee: 100, size: "0.1",
    hash: "0xfdf8fe247e422ef028f5426f4fa89704e729772f979cc591165e73f8965feacd",
  }]],
]);

async function replayNextBlock({ fork, live, sourceBlock, target, signer, readL1 }) {
  const originalBlock = sourceBlock - 1;
  const matches = cases.get(originalBlock);
  if (!matches) throw new Error("Next-block replay requires source block 529730892 or 529730893.");
  const sizeOverride = process.env.MAINNET_TRADE_SIZES;
  const sizes = sizeOverride ? parseMainnetTradeSizes(sizeOverride) : [matches[0].size];
  const sample = matches.find(({ size }) => sizes.length === 1 &&
    ethers.parseEther(sizes[0]) === ethers.parseEther(size));
  if (!sample) throw new Error(`Available exact replay sizes: ${matches.map(({ size }) => size).join(", ")}.`);
  const pair = buildMainnetRoutes().find((route) =>
    route.intermediateToken.symbol === "USDC" &&
    route.legOut.name === sample.buy && route.legBack.name === sample.sell);
  const exact = {
    ...pair, tradeSizes: [sample.size],
    legOut: { ...pair.legOut, v3FeeTiers: [500] },
    legBack: { ...pair.legBack, v3FeeTiers: [sample.fee] },
  };
  const init = await live.getBlock(originalBlock);
  const price = await getEthUsdPrice(live, 42161n, originalBlock, init.timestamp);
  const config = {
    chainId: 42161n, minProfitUsd: 0.02, slippageBps: 50n, minProfitBufferBps: 5000n,
    transactionDeadline: init.timestamp + 300,
  };
  const [candidate] = await scanPairs({
    provider: live, pairs: [exact], quoteBlockNumber: originalBlock, config, ethUsdPrice: price,
  });
  if (candidate.error) throw new Error(candidate.error);
  const data = executor.encodeFunctionData("startArbitrage", [
    candidate.pair.borrowedToken.address, candidate.amountIn, buildParams(candidate, config),
  ]);
  const calldataHash = ethers.keccak256(data);
  if (calldataHash !== sample.hash) throw new Error("Original replay calldata hash did not match.");

  candidate.transaction = { to: target, from: await signer.getAddress(), data };
  const head = await fork.getBlock("latest");
  await fork.send("evm_setNextBlockTimestamp", [head.timestamp + 1]);
  const outcome = await replayReceipt({ candidate, signer, readL1 });
  console.log("DELAY_RECEIPT", JSON.stringify({
    originalBlock, sourceBlock, size: sample.size, calldataHash, ...outcome,
  }, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

module.exports = { replayNextBlock };
