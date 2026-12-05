const { ethers } = require("ethers");

// Arbitrum One deployments. Active routes use only router ABIs supported by
// FlashArbExecutor. The discovery scanner can also quote other venues.
const UNISWAP_V3 = {
  name: "Uniswap V3",
  kind: "V3",
  factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  router: "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
  quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
};
const PANCAKE_V3 = {
  name: "PancakeSwap V3",
  kind: "V3",
  router: "0x32226588378236fd0c7c4053999f88ac0e5cac77",
  quoter: "0xb048bbc1ee6b733fffcfb9e9cef7375518e25997",
  v3FeeTiers: [100, 500],
};
const CAMELOT = {
  name: "Camelot Algebra",
  kind: "ALGEBRA",
  router: "0x1f721e2e82f6676fce4ea07a5958cf098d339e18",
  quoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
};
const V2_VENUES = [
  { name: "Uniswap V2", kind: "V2", router: "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24" },
  { name: "SushiSwap V2", kind: "V2", router: "0x1b02da8cb0d097eb8d57a175b88c7d8b47997506" },
];

const WETH = {
  symbol: "WETH", address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1",
  decimals: 18, isWeth: true,
};
const WEETH = {
  symbol: "weETH", address: "0x35751007a407ca6feffe80b3cb397736d2cf4dbe",
  decimals: 18, sizes: ["0.01", "0.05"],
};
const MARKET_PAIRS = [
  [{ symbol: "USDC", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6 }, [500, 3000]],
  [{ symbol: "USD₮0", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6 }, [500, 3000]],
  [{ symbol: "ARB", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", decimals: 18 }, [500, 3000]],
  [{ symbol: "WBTC", address: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f", decimals: 8 }, [500, 3000]],
  [{ symbol: "wstETH", address: "0x5979d7b546e38e414f7e9822514be443a4800529", decimals: 18 }, [100, 500]],
  [WEETH, [100, 500]],
  [{ symbol: "LINK", address: "0xf97f4df75117a78c1a5a0dbb814af92458539fb4", decimals: 18 }, [500, 3000]],
];

function parseMainnetTradeSizes(value = "0.05,0.25,1") {
  const sizes = new Map();
  for (const rawSize of value.split(",")) {
    const size = rawSize.trim();
    let amount;
    try {
      amount = ethers.parseEther(size);
    } catch {
      throw new Error("MAINNET_TRADE_SIZES must contain positive comma-separated WETH amounts.");
    }
    if (amount <= 0n) {
      throw new Error("MAINNET_TRADE_SIZES must contain positive comma-separated WETH amounts.");
    }
    sizes.set(amount, size);
  }
  if (sizes.size > 8) throw new Error("MAINNET_TRADE_SIZES supports up to eight distinct sizes.");
  return [...sizes.values()];
}

function buildMainnetRoutes(tradeSizes = parseMainnetTradeSizes()) {
  return MARKET_PAIRS.flatMap(([intermediateToken, v3FeeTiers]) => {
    // The Sushi V2 factory has no WETH/weETH pair on Arbitrum One.
    const v2Venues = V2_VENUES.filter(({ name }) => intermediateToken !== WEETH || name !== "SushiSwap V2");
    const venues = [{ ...UNISWAP_V3, v3FeeTiers }, CAMELOT, ...v2Venues];
    if (intermediateToken.symbol === "USDC") venues.push(PANCAKE_V3);
    const venuePairs = venues.flatMap((out) => venues.filter((back) => back !== out).map((back) => [out, back]));
    if (intermediateToken.symbol === "WBTC") {
      const pancake100 = { ...PANCAKE_V3, v3FeeTiers: [100] };
      venuePairs.push([pancake100, CAMELOT], [CAMELOT, pancake100]);
    }
    return venuePairs.map(([out, back]) => ({
      label: `WETH/${intermediateToken.symbol} ${out.name} → ${back.name}`,
      borrowedToken: WETH,
      intermediateToken,
      legOut: { ...out, tokenOut: intermediateToken.address },
      legBack: { ...back, tokenOut: WETH.address },
      tradeSizes,
    }));
  });
}

module.exports = { parseMainnetTradeSizes, buildMainnetRoutes, UNISWAP_V3, CAMELOT, V2_VENUES, WEETH };
