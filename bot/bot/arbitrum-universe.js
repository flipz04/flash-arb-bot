// Arbitrum One token and DEX discovery registry.

const TOKEN_CANDIDATES = [
  { symbol: "WETH", address: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "USDC", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6, sizes: ["100", "500"] },
  { symbol: "USD₮0", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6, sizes: ["100", "500"] },
  { symbol: "ARB", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", decimals: 18, sizes: ["100", "500"] },
  { symbol: "WBTC", address: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f", decimals: 8, sizes: ["0.001", "0.005"] },
  { symbol: "wstETH", address: "0x5979D7b546E38E414F7E9822514be443A4800529", decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "GMX", address: "0xfc5a1a6eb0762c7ad06ed22c90d7e710e35ad0a", decimals: 18, sizes: ["1", "5"] },
  { symbol: "LINK", address: "0xf97f4df75117a78c1a5a0dbb814af92458539fb4", decimals: 18, sizes: ["1", "5"] },
  { symbol: "DAI", address: "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1", decimals: 18, sizes: ["100", "500"] },
  { symbol: "USDC.e", address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", decimals: 6, sizes: ["100", "500"] },
];

const VENUES = [
  {
    name: "Uniswap V3",
    type: "V3",
    quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "PancakeSwap V3",
    type: "V3",
    quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "SushiSwap V3",
    type: "V3",
    quoter: "0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "Camelot Algebra",
    type: "ALGEBRA",
    quoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
    fees: [null],
  },
];

module.exports = {
  TOKEN_CANDIDATES,
  VENUES,
};
