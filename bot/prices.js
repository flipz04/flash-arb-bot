
const { ethers } = require("ethers");
const { V2_ROUTER_ABI, V3_QUOTER_ABI } = require("./abis");

const ALGEBRA_QUOTER_ABI = [
  "function quoteExactInputSingle(address tokenIn,address tokenOut,uint256 amountIn,uint160 limitSqrtPrice) returns (uint256 amountOut,uint16 fee)",
];

async function quoteV2(
  provider,
  routerAddress,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag
) {
  const router = new ethers.Contract(
    routerAddress,
    V2_ROUTER_ABI,
    provider
  );

  const amounts = await router.getAmountsOut.staticCall(
    amountIn,
    [tokenIn, tokenOut],
    { blockTag }
  );

  return amounts[amounts.length - 1];
}

async function quoteV3(
  provider,
  quoterAddress,
  tokenIn,
  tokenOut,
  fee,
  amountIn,
  blockTag
) {
  const quoter = new ethers.Contract(
    quoterAddress,
    V3_QUOTER_ABI,
    provider
  );

  const result = await quoter.quoteExactInputSingle.staticCall(
    {
      tokenIn,
      tokenOut,
      amountIn,
      fee,
      sqrtPriceLimitX96: 0n,
    },
    { blockTag }
  );

  return result.amountOut;
}

async function quoteAlgebra(
  provider,
  quoterAddress,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag
) {
  const quoter = new ethers.Contract(
    quoterAddress,
    ALGEBRA_QUOTER_ABI,
    provider
  );

  const result = await quoter.quoteExactInputSingle.staticCall(
    tokenIn,
    tokenOut,
    amountIn,
    0n,
    { blockTag }
  );

  return result.amountOut;
}

async function quoteLeg(
  provider,
  leg,
  tokenIn,
  amountIn,
  blockTag
) {
  if (leg.kind === "V2") {
    return quoteV2(
      provider,
      leg.router,
      tokenIn,
      leg.tokenOut,
      amountIn,
      blockTag
    );
  }

  if (leg.kind === "V3") {
    if (!leg.quoter) {
      throw new Error("V3 leg is missing its quoter address.");
    }

    return quoteV3(
      provider,
      leg.quoter,
      tokenIn,
      leg.tokenOut,
      leg.v3Fee,
      amountIn,
      blockTag
    );
  }

  if (leg.kind === "ALGEBRA") {
    if (!leg.quoter) {
      throw new Error("Algebra leg is missing its quoter address.");
    }

    return quoteAlgebra(
      provider,
      leg.quoter,
      tokenIn,
      leg.tokenOut,
      amountIn,
      blockTag
    );
  }

  throw new Error(`Unknown leg kind: ${leg.kind}`);
}

module.exports = {
  quoteV2,
  quoteV3,
  quoteAlgebra,
  quoteLeg,
};
