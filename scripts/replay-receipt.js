const { ethers } = require("ethers");
const { FLASH_ARB_EXECUTOR_ABI } = require("../bot/abis");
const { priceGas } = require("../bot/arbitrum-gas");

const executorAbi = new ethers.Interface(FLASH_ARB_EXECUTOR_ABI);
const balanceAbi = ["function balanceOf(address) view returns (uint256)"];

async function replayReceipt({ candidate, signer, readL1 }) {
  const { transaction } = candidate;
  const owner = await signer.getAddress();
  if (transaction.from.toLowerCase() !== owner.toLowerCase()) {
    throw new Error("Fork signer does not match the scanner transaction sender.");
  }
  // This helper also runs in regression fixtures. Require a local Hardhat
  // provider before broadcasting so it cannot submit through a live RPC.
  const client = await signer.provider.send("web3_clientVersion", []);
  if (!client.startsWith("HardhatNetwork/")) {
    throw new Error("Receipt replay requires a local Hardhat provider.");
  }
  const entryPoint = executorAbi.parseTransaction(transaction);
  if (!entryPoint) throw new Error("Unrecognized replay calldata.");
  const [asset, amount, params] = entryPoint.args;
  const token = new ethers.Contract(asset, balanceAbi, signer.provider);
  const before = await token.balanceOf(owner);
  const l1 = await readL1(transaction);
  // Explicit gas limit lets intentionally losing controls be mined locally.
  const gasLimit = candidate.gasCosts ? candidate.gasCosts.l2GasUnits * 2n : 2_000_000n;
  const sent = await signer.sendTransaction({ ...transaction, gasLimit });
  const receipt = await sent.wait().catch((error) => {
    if (error.receipt?.status === 0) return error.receipt;
    throw error;
  });
  const measuredPayout = await token.balanceOf(owner) - before;

  let premium = null;
  let rejection = null;
  if (receipt.status === 1) {
    const events = receipt.logs
      .filter((log) => log.address.toLowerCase() === transaction.to.toLowerCase())
      .map((log) => executorAbi.parseLog(log))
      .filter((event) => event?.name === "ArbitrageExecuted");
    const event = events[0]?.args;
    if (events.length !== 1 || event.borrowedToken !== asset ||
        event.initiator.toLowerCase() !== transaction.to.toLowerCase() ||
        event.amountBorrowed !== amount || event.premium !== candidate.premium ||
        event.profit !== measuredPayout || measuredPayout < params.minProfit) {
      throw new Error("Fork payout, premium or profit floor did not reconcile with the receipt.");
    }
    premium = event.premium;
  } else {
    if (measuredPayout !== 0n) throw new Error("Rejected fork transaction changed the owner token balance.");
    try {
      await signer.provider.call({ ...transaction, blockTag: receipt.blockNumber });
    } catch (error) {
      rejection = error.reason ?? error.shortMessage ?? error.message;
    }
  }

  // Hardhat measures EVM execution only. Price those units at the historical
  // Nitro base fee, then add the separately priced posting fee exactly once.
  const fees = priceGas({
    l2GasUnits: receipt.gasUsed, l1GasUnits: l1.gasEstimateForL1,
    baseFee: l1.baseFee, bufferBps: 10000n,
  });
  return {
    status: receipt.status, rejection, transactionHash: receipt.hash, measuredPayout, premium,
    executionGas: receipt.gasUsed, l1GasUnits: l1.gasEstimateForL1,
    l2FeeWei: fees.rawL2CostWei, l1FeeWei: fees.rawL1CostWei, totalFeesWei: fees.gasCostWei,
    // The replay harness only accepts WETH borrowing (1 WETH = 1 ETH).
    estimatedNetWei: measuredPayout - fees.gasCostWei,
  };
}

module.exports = { replayReceipt };
