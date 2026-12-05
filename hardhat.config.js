require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

const {
  ARBITRUM_RPC_URL,
  ARBITRUM_SEPOLIA_RPC_URL,
  PRIVATE_KEY,
  FORK_ARBITRUM,
  ARBITRUM_REPLAY_BLOCK,
} = process.env;

const accounts = PRIVATE_KEY ? [PRIVATE_KEY] : [];

const hardhatNetwork = {
  chainId: FORK_ARBITRUM === "true" ? 42161 : 31337,
};

if (FORK_ARBITRUM === "true") {
  if (!ARBITRUM_RPC_URL) {
    throw new Error("FORK_ARBITRUM=true requires ARBITRUM_RPC_URL");
  }

  hardhatNetwork.forking = {
    url: ARBITRUM_RPC_URL,
  };
  if (ARBITRUM_REPLAY_BLOCK !== undefined) {
    const blockNumber = Number(ARBITRUM_REPLAY_BLOCK);
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
      throw new Error("ARBITRUM_REPLAY_BLOCK must be a positive block number.");
    }
    hardhatNetwork.forking.blockNumber = blockNumber;
    hardhatNetwork.throwOnTransactionFailures = false;
  }
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    hardhat: hardhatNetwork,
    arbitrum: {
      url: ARBITRUM_RPC_URL || "",
      accounts,
      chainId: 42161,
    },
    arbitrumSepolia: {
      url: ARBITRUM_SEPOLIA_RPC_URL || "",
      accounts,
      chainId: 421614,
    },
  },
};
