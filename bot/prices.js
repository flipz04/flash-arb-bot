
const { ethers } = require("ethers");
const { V2_ROUTER_ABI } = require("./abis");

const MULTICALL3_ADDRESS =
  "0xca11bde05977b3631167028862be2a173976ca11";

const MULTICALL_TIMEOUT_MS = 10_000;
const INDIVIDUAL_TIMEOUT_MS = 8_000;
const FALLBACK_CONCURRENCY = 4;

const MULTICALL3_ABI = [
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
];

const V3_QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
];

const ALGEBRA_QUOTER_ABI = [
  "function quoteExactInputSingle(address tokenIn,address tokenOut,uint256 amountIn,uint160 limitSqrtPrice) returns (uint256 amountOut,uint16 fee)",
];

const V2_INTERFACE = new ethers.Interface(V2_ROUTER_ABI);
const V3_INTERFACE = new ethers.Interface(V3_QUOTER_ABI);
const ALGEBRA_INTERFACE = new ethers.Interface(ALGEBRA_QUOTER_ABI);
const MULTICALL_INTERFACE = new ethers.Interface(MULTICALL3_ABI);

const contractCaches = new WeakMap();

function withTimeout(promise, timeoutMs, label) {
  let timer;

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function cachedContract(provider, address, abi, type) {
  let cache = contractCaches.get(provider);

  if (!cache) {
    cache = new Map();
    contractCaches.set(provider, cache);
  }

  const key = `${type}:${address.toLowerCase()}`;

  if (!cache.has(key)) {
    cache.set(
      key,
      new ethers.Contract(address, abi, provider)
    );
  }

  return cache.get(key);
}

function encodeQuote(request) {
  if (request.kind === "V2") {
    return {
      target: request.router,
      allowFailure: true,
      callData: V2_INTERFACE.encodeFunctionData("getAmountsOut", [
        request.amountIn, [request.tokenIn, request.tokenOut],
      ]),
    };
  }

  if (request.kind === "V3") {
    return {
      target: request.quoter,
      allowFailure: true,
      callData: V3_INTERFACE.encodeFunctionData(
        "quoteExactInputSingle",
        [{
          tokenIn: request.tokenIn,
          tokenOut: request.tokenOut,
          amountIn: request.amountIn,
          fee: request.fee,
          sqrtPriceLimitX96: 0n,
        }]
      ),
    };
  }

  if (request.kind === "ALGEBRA") {
    return {
      target: request.quoter,
      allowFailure: true,
      callData: ALGEBRA_INTERFACE.encodeFunctionData(
        "quoteExactInputSingle",
        [
          request.tokenIn,
          request.tokenOut,
          request.amountIn,
          0n,
        ]
      ),
    };
  }

  throw new Error(`Unsupported quote kind: ${request.kind}`);
}

function decodeQuote(request, returnData) {
  if (request.kind === "V2") {
    return V2_INTERFACE.decodeFunctionResult("getAmountsOut", returnData)[0][1];
  }

  if (request.kind === "V3") {
    const decoded = V3_INTERFACE.decodeFunctionResult(
      "quoteExactInputSingle",
      returnData
    );

    return decoded.amountOut;
  }

  if (request.kind === "ALGEBRA") {
    const decoded = ALGEBRA_INTERFACE.decodeFunctionResult(
      "quoteExactInputSingle",
      returnData
    );

    return decoded.amountOut;
  }

  throw new Error(`Unsupported quote kind: ${request.kind}`);
}

async function quoteOne(provider, request, blockTag) {
  try {
    if (request.kind === "V2") {
      return await quoteLeg(provider, request, request.tokenIn, request.amountIn, blockTag);
    }

    const contract = request.kind === "V3"
      ? cachedContract(
          provider,
          request.quoter,
          V3_QUOTER_ABI,
          "v3"
        )
      : cachedContract(
          provider,
          request.quoter,
          ALGEBRA_QUOTER_ABI,
          "algebra"
        );

    let quotePromise;

    if (request.kind === "V3") {
      quotePromise =
        contract.quoteExactInputSingle.staticCall(
          {
            tokenIn: request.tokenIn,
            tokenOut: request.tokenOut,
            amountIn: request.amountIn,
            fee: request.fee,
            sqrtPriceLimitX96: 0n,
          },
          { blockTag }
        );
    } else if (request.kind === "ALGEBRA") {
      quotePromise =
        contract.quoteExactInputSingle.staticCall(
          request.tokenIn,
          request.tokenOut,
          request.amountIn,
          0n,
          { blockTag }
        );
    } else {
      return null;
    }

    const result = await withTimeout(
      quotePromise,
      INDIVIDUAL_TIMEOUT_MS,
      "Individual quote"
    );

    return result.amountOut;
  } catch (error) {
    console.warn(
      "Individual quote failed:",
      error.shortMessage || error.message
    );

    return null;
  }
}

async function mapWithLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;

  async function worker() {
    while (!failed) {
      const index = nextIndex++;

      if (index >= items.length) {
        return;
      }

      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  const workers = await Promise.allSettled(
    Array.from(
      { length: Math.min(limit, items.length) },
      () => worker()
    )
  );
  const rejection = workers.find(({ status }) => status === "rejected");
  if (rejection) throw rejection.reason;

  return results;
}

async function quoteMany(
  provider,
  requests,
  blockTag,
  batchSize = 4,
  allowFallback = true,
  batchConcurrency = 1
) {
  if (!Array.isArray(requests)) {
    throw new Error("quoteMany expects an array of requests.");
  }

  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("batchSize must be a positive integer.");
  }
  if (!Number.isInteger(batchConcurrency) || batchConcurrency < 1 || batchConcurrency > 3) {
    throw new Error("batchConcurrency must be an integer from 1 to 3.");
  }

  if (requests.length === 0) {
    return [];
  }

  const results = new Array(requests.length).fill(null);

  async function quoteBatch(batch, offset) {
    try {
      const calls = batch.map(encodeQuote);

      const callData = MULTICALL_INTERFACE.encodeFunctionData(
        "aggregate3",
        [calls]
      );

      const rawResult = await withTimeout(
        provider.call({ to: MULTICALL3_ADDRESS, data: callData, blockTag }),
        MULTICALL_TIMEOUT_MS,
        "Multicall"
      );

      const decoded = MULTICALL_INTERFACE.decodeFunctionResult(
        "aggregate3",
        rawResult
      );

      const returnData = decoded[0];

      for (let i = 0; i < batch.length; i++) {
        if (!returnData[i].success) {
          results[offset + i] = null;
          continue;
        }

        try {
          results[offset + i] = decodeQuote(
            batch[i],
            returnData[i].returnData
          );
        } catch {
          results[offset + i] = null;
        }
      }
    } catch (batchError) {
      const upstreamError = batchError.info?.error?.message ?? batchError.message;
      if (/out of gas|gas required exceeds allowance|exceeds block gas limit/i.test(upstreamError)) {
        // A heavy quoter can exhaust the aggregate call's gas allowance.
        // Split only for explicit gas exhaustion and keep every retry at the
        // source block. A single exhausted quote remains unavailable.
        if (batch.length > 1) {
          const midpoint = Math.floor(batch.length / 2);
          await quoteBatch(batch.slice(0, midpoint), offset);
          await quoteBatch(batch.slice(midpoint), offset + midpoint);
        }
        return;
      }
      if (!allowFallback) throw batchError;
      console.warn(
        "Multicall failed; using bounded individual quote fallback:",
        batchError.shortMessage || batchError.message
      );

      const fallbackResults = await mapWithLimit(
        batch,
        FALLBACK_CONCURRENCY,
        (request) => quoteOne(provider, request, blockTag)
      );

      for (let i = 0; i < fallbackResults.length; i++) {
        results[offset + i] = fallbackResults[i];
      }
    }
  }

  const offsets = Array.from({ length: Math.ceil(requests.length / batchSize) }, (_, index) => index * batchSize);
  await mapWithLimit(offsets, batchConcurrency, (offset) =>
    quoteBatch(requests.slice(offset, offset + batchSize), offset));

  return results;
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
  return quoteOne(
    provider,
    {
      kind: "V3",
      quoter: quoterAddress,
      tokenIn,
      tokenOut,
      fee,
      amountIn,
    },
    blockTag
  );
}

async function quoteAlgebra(
  provider,
  quoterAddress,
  tokenIn,
  tokenOut,
  amountIn,
  blockTag
) {
  return quoteOne(
    provider,
    {
      kind: "ALGEBRA",
      quoter: quoterAddress,
      tokenIn,
      tokenOut,
      amountIn,
    },
    blockTag
  );
}

async function quoteLeg(
  provider,
  leg,
  tokenIn,
  amountIn,
  blockTag
) {
  if (leg.kind === "V2") {
    const router = cachedContract(provider, leg.router, V2_ROUTER_ABI, "v2");
    const amounts = await withTimeout(
      router.getAmountsOut(amountIn, [tokenIn, leg.tokenOut], { blockTag }),
      INDIVIDUAL_TIMEOUT_MS,
      "Individual V2 quote"
    );
    return amounts[1];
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
  MULTICALL3_ADDRESS,
  MULTICALL_INTERFACE,
  quoteV3,
  quoteAlgebra,
  quoteLeg,
  quoteMany,
  mapWithLimit,
};
