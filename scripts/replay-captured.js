const fs = require("node:fs");
const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI } = require("../bot/abis");
const { getAaveFlashLoanPremiumBps, getEthUsdPrice } = require("../bot/scanner");
const { replayReceipt } = require("./replay-receipt");

const WETH = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";
const abi = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);

async function replayCaptured({ file, fork, live, sourceBlock, target, signer, readL1 }) {
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const candidates = Array.isArray(saved) ? saved : [saved];
  for (const candidate of candidates) {
    const snapshot = await fork.send("evm_snapshot", []);
    try {
      await replayCandidate({ candidate, fork, live, sourceBlock, target, signer, readL1 });
    } finally {
      await fork.send("evm_revert", [snapshot]);
    }
  }
}

async function replayCandidate({ candidate, fork, live, sourceBlock, target, signer, readL1 }) {
  const { quoteBlock, economics } = candidate;
  const tx = economics?.transaction ?? economics?.forkPayload;
  if (!tx || !economics.quoteHash || !Number.isSafeInteger(quoteBlock) ||
    (!economics.profitable && !economics.modeledLead) ||
    (sourceBlock !== quoteBlock && sourceBlock !== quoteBlock + 1)) {
    throw new Error("Expected a captured candidate and its source block or immediate successor.");
  }
  const [quoted, state] = await Promise.all([live.getBlock(quoteBlock), live.getBlock(sourceBlock)]);
  if (!quoted || !state || quoted.hash !== economics.quoteHash ||
    (sourceBlock !== quoteBlock && state.parentHash !== quoted.hash)) {
    throw new Error("Canonical replay state does not match the recorded quote.");
  }
  const sender = await signer.getAddress();
  if (tx.to.toLowerCase() !== target.toLowerCase() || tx.from.toLowerCase() !== sender.toLowerCase()) {
    throw new Error("Captured executor or sender differs from the local replay fixture.");
  }
  const entryPoint = abi.parseTransaction(tx);
  if (!entryPoint) throw new Error("Unrecognized captured calldata.");
  const [asset, amount] = entryPoint.args;
  if (asset.toLowerCase() !== WETH) throw new Error("Receipt fee reconciliation requires a WETH loan.");
  const head = await fork.getBlock("latest");
  const [premiumBps, price] = await Promise.all([
    entryPoint.name === "startArbitrage" ? getAaveFlashLoanPremiumBps(live, sourceBlock, null, 42161n) : 0n,
    getEthUsdPrice(live, 42161n, sourceBlock, state.timestamp),
  ]);
  const premium = (amount * premiumBps + 5000n) / 10000n;
  await fork.send("evm_setNextBlockTimestamp", [head.timestamp + 1]);
  const receipt = await replayReceipt({
    candidate: { transaction: { to: target, from: sender, data: tx.data }, premium },
    signer, readL1,
  });
  const mark = ethers.parseUnits(price.toFixed(12), 12);
  console.log("CAPTURE_REPLAY_RECEIPT", JSON.stringify({
    quoteBlock, sourceBlock, sourceHash: quoted.hash, stateHash: state.hash, calldataHash: ethers.keccak256(tx.data),
    netPnlUsd: ethers.formatUnits(receipt.estimatedNetWei * mark, 30),
    positiveNet: receipt.status === 1 && receipt.estimatedNetWei > 0n,
    ...receipt,
  }, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

module.exports = { replayCaptured };
