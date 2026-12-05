const { ethers } = require("ethers");
const { UNISWAP_V3 } = require("../bot/mainnet-routes");
const artifact = require("../artifacts/contracts/UniV3FlashSwapExecutor.sol/UniV3FlashSwapExecutor.json");

const CHAIN_ID = 42161n;
const AAVE_PROVIDER = "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb";
const AAVE_POOL = "0x794a61358D6845594F94dc1DB02A252b5b4814aD";
const NODE_INTERFACE = "0x00000000000000000000000000000000000000C8";
const NODE_ABI = [
  "function gasEstimateComponents(address to,bool contractCreation,bytes data) payable returns(uint64 gasEstimate,uint64 gasEstimateForL1,uint256 baseFee,uint256 l1BaseFeeEstimate)",
];

function address(value, label) {
  if (!value || !ethers.isAddress(value) || ethers.getAddress(value) === ethers.ZeroAddress) {
    throw new Error(`${label} must be a valid nonzero address.`);
  }
  return ethers.getAddress(value);
}

async function verifyExecutor(provider, target, blockTag, owner, expectedRuntime) {
  const code = await provider.getCode(target, blockTag);
  if (code === "0x" || code !== expectedRuntime) throw new Error("Executor runtime differs from the artifact.");
  const executor = new ethers.Contract(target, artifact.abi, provider);
  const options = { blockTag };
  const [actualOwner, factory, aaveProvider, pool] = await Promise.all([
    executor.owner(options), executor.UNI_V3_FACTORY(options),
    executor.ADDRESSES_PROVIDER(options), executor.POOL(options),
  ]);
  if (actualOwner !== owner || factory !== UNISWAP_V3.factory || aaveProvider !== AAVE_PROVIDER || pool !== AAVE_POOL) {
    throw new Error("Executor owner, Uniswap factory, or Aave wiring differs from the expected values.");
  }
}

async function main() {
  require("dotenv").config();
  const args = process.argv.slice(2);
  const deploy = args.length === 1 && args[0] === "--deploy";
  const verify = args.length === 2 && args[0] === "--verify";
  if (args.length && !deploy && !verify) {
    throw new Error("Usage: npm run deploy:direct -- [--deploy | --verify ADDRESS]");
  }
  if (!process.env.ARBITRUM_RPC_URL) throw new Error("Set ARBITRUM_RPC_URL to an Arbitrum One endpoint.");
  const signerKey = process.env.PRIVATE_KEY;
  const localSigner = (deploy || verify) && signerKey ? new ethers.Wallet(signerKey) : null;
  const owner = address(process.env.DIRECT_EXECUTOR_OWNER ?? localSigner?.address, "DIRECT_EXECUTOR_OWNER");
  const request = new ethers.FetchRequest(process.env.ARBITRUM_RPC_URL);
  request.timeout = 12000;
  const provider = new ethers.JsonRpcProvider(request);
  try {
    const { chainId } = await provider.getNetwork();
    if (chainId !== CHAIN_ID) throw new Error(`Expected Arbitrum One (42161), got ${chainId}.`);
    const blockTag = await provider.getBlockNumber();
    const [providerCode, factoryCode, poolCode] = await Promise.all(
      [AAVE_PROVIDER, UNISWAP_V3.factory, AAVE_POOL].map((target) => provider.getCode(target, blockTag))
    );
    const aaveProvider = new ethers.Contract(AAVE_PROVIDER, ["function getPool() view returns (address)"], provider);
    if ([providerCode, factoryCode, poolCode].includes("0x") || await aaveProvider.getPool({ blockTag }) !== AAVE_POOL) {
      throw new Error("Canonical constructor dependencies are missing or the Aave pool has changed.");
    }

    if (deploy && !process.env.PRIVATE_KEY) throw new Error("Set PRIVATE_KEY for the deployment signer.");
    const signer = deploy ? localSigner.connect(provider) : null;
    const configuredDeployer = process.env.DIRECT_EXECUTOR_DEPLOYER;
    const from = configuredDeployer ? address(configuredDeployer, "DIRECT_EXECUTOR_DEPLOYER") : signer?.address ?? owner;
    if (signer && signer.address !== from) throw new Error("PRIVATE_KEY does not match DIRECT_EXECUTOR_DEPLOYER.");

    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode);
    const { data } = await factory.getDeployTransaction(AAVE_PROVIDER, owner, UNISWAP_V3.factory);
    // Simulates contract creation without persisting code. This resolves the
    // immutable addresses before an exact comparison with deployed bytecode.
    const expectedRuntime = await provider.call({ from, data, blockTag });
    if (expectedRuntime === "0x") throw new Error("Constructor simulation returned no runtime code.");

    if (verify) {
      const target = address(args[1], "Executor address");
      await verifyExecutor(provider, target, blockTag, owner, expectedRuntime);
      console.log(`Verified executor ${target} on Arbitrum One.\nMAINNET_CONTRACT_ADDRESS=${target}`);
      return;
    }

    const node = new ethers.Contract(NODE_INTERFACE, NODE_ABI, provider);
    let { gasEstimate, gasEstimateForL1, baseFee, l1BaseFeeEstimate } =
      await node.gasEstimateComponents.staticCall(ethers.ZeroAddress, true, data, { from, blockTag });
    if (gasEstimate <= gasEstimateForL1 || gasEstimateForL1 <= 0n || baseFee <= 0n || l1BaseFeeEstimate <= 0n) {
      // Nitro's standard creation estimate includes the L1 posting charge.
      // Some endpoints return zero component fields through NodeInterface.
      const [estimate, latest] = await Promise.all([
        provider.estimateGas({ from, data }), provider.getBlock("latest"),
      ]);
      gasEstimate = estimate;
      baseFee = latest?.baseFeePerGas;
      gasEstimateForL1 = null;
      if (gasEstimate <= 0n || !baseFee || baseFee <= 0n) {
        throw new Error("Invalid all-in Arbitrum deployment gas estimate.");
      }
    }
    const estimateWei = gasEstimate * baseFee;
    console.log(`Arbitrum One block ${blockTag}. Deployer ${from}. Owner ${owner}.`);
    console.log(gasEstimateForL1 === null
      ? `Gas ${gasEstimate} total (Arbitrum eth_estimateGas; posting included).`
      : `Gas ${gasEstimate} total (${gasEstimateForL1} L1 posting, ${gasEstimate - gasEstimateForL1} L2).`);
    console.log(`Estimated deployment fee ${ethers.formatEther(estimateWei)} ETH.`);
    if (!deploy) return;

    const gasLimit = (gasEstimate * 12n + 9n) / 10n;
    const maxFeePerGas = baseFee * 2n;
    const maxCost = gasLimit * maxFeePerGas;
    if (await provider.getBalance(from, "pending") < maxCost) {
      throw new Error(`Deployment signer needs at least ${ethers.formatEther(maxCost)} ETH for the fee cap.`);
    }
    console.log(`Maximum deployment fee ${ethers.formatEther(maxCost)} ETH.`);
    const tx = await signer.sendTransaction({ data, chainId: CHAIN_ID, gasLimit, maxFeePerGas, maxPriorityFeePerGas: 0n });
    console.log(`Deployment transaction ${tx.hash}`);
    const receipt = await tx.wait();
    if (receipt?.status !== 1 || !receipt.contractAddress) {
      throw new Error("Deployment receipt did not confirm contract creation.");
    }
    await verifyExecutor(provider, receipt.contractAddress, receipt.blockNumber, owner, expectedRuntime);
    console.log(`Verified executor ${receipt.contractAddress}.\nMAINNET_CONTRACT_ADDRESS=${receipt.contractAddress}`);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(process.env.PRIVATE_KEY ? "Deployment preflight or verification failed." : error.shortMessage ?? error.message);
    process.exitCode = 1;
  });
}

module.exports = { verifyExecutor };
