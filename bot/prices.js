
const { ethers } = require("ethers");
const { V2_ROUTER_ABI, V3_QUOTER_ABI } = require("./abis");

const ALGEBRA_QUOTER_ABI = [
  "function quoteExactInputSingle(address tokenIn,address tokenOut,uint256 amountIn,uint160 limitSqrtPrice) returns (uint256 amountOut,uint16 fee)",
];

async function quoteV2(provider, routerAddress, tokenIn, tokenOut, amountIn) {
  const router = new ethers.Contract(routerAddress, V2_ROUTER_ABI, provider);
  const amounts = await router.getAmountsOut(amountIn, [tokenIn, tokenOut]);
  return amounts[amounts.length - 1];
}

async function quoteV3(provider, quoterAddress, tokenIn, tokenOut, fee, amountIn) {
  const quoter = new ethers.Contract(quoterAddress, V3_QUOTER_ABI, provider);
  const result = await quoter.quoteExactInputSingle.staticCall({
    tokenIn,
    tokenOut,
    amountIn,
    fee,
    sqrtPriceLimitX96: 0n,
  });
  return result.amountOut;
}

async function quoteAlgebra(provider, quoterAddress, tokenIn, tokenOut, amountIn) {
  const quoter = new ethers.Contract(quoterAddress, ALGEBRA_QUOTER_ABI, provider);
  const result = await quoter.quoteExactInputSingle.staticCall(
    tokenIn,
    tokenOut,
    amountIn,
    0n
  );
  return result.amountOut;
}

async function quoteLeg(provider, leg, tokenIn, amountIn) {
  if (leg.kind === "V2") {
    return quoteV2(provider, leg.router, tokenIn, leg.tokenOut, amountIn);
  }

  if (leg.kind === "V3") {
    if (!leg.quoter) {
      throw new Error(`V3 leg is missing its quoter address.`);
    }
    return quoteV3(provider, leg.quoter, tokenIn, leg.tokenOut, leg.v3Fee, amountIn);
  }

  if (leg.kind === "ALGEBRA") {
    if (!leg.quoter) {
      throw new Error(`Algebra leg is missing its quoter address.`);
    }
    return quoteAlgebra(provider, leg.quoter, tokenIn, leg.tokenOut, amountIn);
  }

  throw new Error(`Unknown leg kind: ${leg.kind}`);
}

module.exports = { quoteV2, quoteV3, quoteAlgebra, quoteLeg };

