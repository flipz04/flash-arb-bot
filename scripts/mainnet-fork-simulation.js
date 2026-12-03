
const { ethers } = require("hardhat");
const { quoteMany } = require("../bot/prices");

const RPC = process.env.ARBITRUM_RPC_URL;
const RUN_MS = 20 * 60 * 1000;
const PAUSE_MS = 30_000;

const BPS = 10_000n;
const SLIPPAGE_BPS = 50n;
const GAS_SAFETY_BPS = 12_000n;

const AAVE_PROVIDER = "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb";
const AAVE_POOL = "0x794a61358d6845594f94dc1db02a252b5b4814ad";
const NODE_INTERFACE = "0x00000000000000000000000000000000000000C8";
const WETH = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";

const TOKENS = [
  { symbol: "WETH", address: WETH, decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "USDC", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6, sizes: ["100", "500"] },
  { symbol: "USD₮0", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6, sizes: ["100", "500"] },
  { symbol: "ARB", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", decimals: 18, sizes: ["100", "500"] },
  { symbol: "WBTC", address: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f", decimals: 8, sizes: ["0.001", "0.005"] },
  { symbol: "wstETH", address: "0x5979D7b546E38E414F7E9822514be443A4800529", decimals: 18, sizes: ["0.01", "0.05"] },
  { symbol: "GMX", address: "0xfc5a1a6eb0762c7ad06ed22c90d7e710e35ad0a", decimals: 18, sizes: ["1", "5"] },
  { symbol: "LINK", address: "0xf97f4df75117a78c1a5a0dbb814af92458539fb4", decimals: 18, sizes: ["1", "5"] },
  { symbol: "DAI", address: "0xda10009dcd5d07dd0cecc66161fc93d7c9000da1", decimals: 18, sizes: ["100", "500"] },
  { symbol: "USDC.e", address: "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8", decimals: 6, sizes: ["100", "500"] },
];

const VENUES = [
  {
    name: "Uniswap V3",
    kind: 1,
    quoteKind: "V3",
    quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    fees: [100, 500, 3000, 10000],
  },
  {
    name: "Camelot V3",
    kind: 2,
    quoteKind: "ALGEBRA",
    quoter: "0x0fc73040b26e9bc8514fa028d998e73a254fa76e",
    router: "0x1F721E2E82F6676FCE4eA07A5958cF098D339e18",
    fees: [null],
  },
];

const AAVE_ABI = [
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
];

const NODE_ABI = [
  "function gasEstimateL1Component(address to,bool contractCreation,bytes data) view returns (uint64 gasEstimateForL1,uint256 baseFee,uint256 l1BaseFeeEstimate)",
];

function allLegs() {
  return VENUES.flatMap(venue =>
    venue.fees.map(fee => ({ venue, fee }))
  );
}

function quoteRequest(leg, tokenIn, tokenOut, amountIn) {
  const request = {
    kind: leg.venue.quoteKind,
    quoter: leg.venue.quoter,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
    amountIn,
  };

  if (leg.venue.quoteKind === "V3") {
    request.fee = leg.fee;
  }

  return request;
}

function makeContractLeg(venue, tokenOut, fee, quotedOut) {
  return {
    kind: venue.kind,
    router: venue.router,
    tokenOut: tokenOut.address,
    v3Fee: fee === null ? 0 : fee,
    minAmountOut: quotedOut * (BPS - SLIPPAGE_BPS) / BPS,
  };
}

async function findBestRoute(
  provider,
  borrow,
  intermediate,
  amount,
  block,
  premiumBps
) {
  const legs = allLegs();

  const firstQuotes = await quoteMany(
    provider,
    legs.map(leg =>
      quoteRequest(leg, borrow, intermediate, amount)
    ),
    block,
    80
  );

  const bestFirstByVenue = new Map();

  for (let i = 0; i < legs.length; i++) {
    const output = firstQuotes[i];
    if (!output || output <= 0n) continue;

    const leg = legs[i];
    const previous = bestFirstByVenue.get(leg.venue.name);

    if (!previous || output > previous.output) {
      bestFirstByVenue.set(
        leg.venue.name,
        { ...leg, output }
      );
    }
  }

  const firsts = [...bestFirstByVenue.values()];
  if (firsts.length < 2) return null;

  const jobs = [];

  for (const first of firsts) {
    for (const second of legs) {
      if (first.venue.name !== second.venue.name) {
        jobs.push({ first, second });
      }
    }
  }

  const secondQuotes = await quoteMany(
    provider,
    jobs.map(job =>
      quoteRequest(
        job.second,
        intermediate,
        borrow,
        job.first.output
      )
    ),
    block,
    80
  );

  let best = null;

  for (let i = 0; i < jobs.length; i++) {
    const finalOutput = secondQuotes[i];
    if (!finalOutput || finalOutput <= 0n) continue;

    const premium =
      (amount * premiumBps + BPS / 2n) / BPS;

    const surplus = finalOutput - amount - premium;

    if (!best || surplus > best.surplus) {
      const { first, second } = jobs[i];

      best = {
        borrow,
        intermediate,
        amount,
        finalOutput,
        premium,
        surplus,
        route: `${first.venue.name} -> ${second.venue.name}`,
        leg1: makeContractLeg(
          first.venue,
          intermediate,
          first.fee,
          first.output
        ),
        leg2: makeContractLeg(
          second.venue,
          borrow,
          second.fee,
          finalOutput
        ),
      };
    }
  }

  return best;
}

async function deployExecutor(signer) {
  const factory = await ethers.getContractFactory(
    "FlashArbExecutor",
    signer
  );

  const executor = await factory.deploy(
    AAVE_PROVIDER,
    signer.address
  );

  await executor.waitForDeployment();
  return executor;
}

async function estimateFullTransaction(
  forkProvider,
  liveProvider,
  executor,
  route
) {
  const block = await forkProvider.getBlock("latest");

  const params = {
    leg1: route.leg1,
    leg2: route.leg2,
    minProfit: 0n,
    deadline: BigInt(block.timestamp + 90),
  };

  const transaction =
    await executor.startArbitrage.populateTransaction(
      route.borrow.address,
      route.amount,
      params
    );

  // Estimate the actual flash-loan callback and both swaps
  // against the local Arbitrum fork. No live transaction is sent.
  const executionGas =
    await executor.startArbitrage.estimateGas(
      route.borrow.address,
      route.amount,
      params
    );

  // Estimate the L1 data component using Arbitrum's NodeInterface.
  const node = new ethers.Contract(
    NODE_INTERFACE,
    NODE_ABI,
    liveProvider
  );

  const l1 = await node.gasEstimateL1Component(
    await executor.getAddress(),
    false,
    transaction.data
  );

  const l1GasUnits = l1.gasEstimateForL1;
  const baseFee = l1.baseFee;

  // Use the current network gas price, which can include a priority fee.
  const feeData = await liveProvider.getFeeData();
  const gasPrice = feeData.gasPrice ?? baseFee;

  if (gasPrice <= 0n) {
    throw new Error("Could not obtain a valid Arbitrum gas price.");
  }

  // Arbitrum total gas units = L2 execution + L1 data component.
  const totalGasUnits = executionGas + l1GasUnits;

  const rawL2CostWei = executionGas * gasPrice;
  const rawL1CostWei = l1GasUnits * gasPrice;
  const rawTotalCostWei = rawL2CostWei + rawL1CostWei;

  // Add a 20% estimation cushion to avoid overstating net profit.
  const bufferedTotalCostWei =
    (rawTotalCostWei * GAS_SAFETY_BPS + BPS - 1n) / BPS;

  return {
    executionGas,
    l1GasUnits,
    totalGasUnits,
    baseFee,
    gasPrice,
    rawL2CostWei,
    rawL1CostWei,
    rawTotalCostWei,
    bufferedTotalCostWei,
  };
}

async function convertGasToBorrowToken(
  provider,
  gasWei,
  borrow,
  block
) {
  if (borrow.address.toLowerCase() === WETH.toLowerCase()) {
    return gasWei;
  }

  const legs = allLegs();

  const outputs = await quoteMany(
    provider,
    legs.map(leg =>
      quoteRequest(leg, TOKENS[0], borrow, gasWei)
    ),
    block,
    80
  );

  return outputs.reduce(
    (best, value) =>
      value && value > best ? value : best,
    0n
  );
}

async function main() {
  if (!RPC) {
    throw new Error("ARBITRUM_RPC_URL is required.");
  }

  const forkProvider = ethers.provider;
  const liveProvider = new ethers.JsonRpcProvider(RPC);

  const network = await forkProvider.getNetwork();

  if (network.chainId !== 42161n) {
    throw new Error(
      "Safety stop: expected Arbitrum mainnet fork (chain ID 42161)."
    );
  }

  const [signer] = await ethers.getSigners();

  console.log("ARBITRUM FORK PAPER SIMULATION");
  console.log("20 minutes; refresh every 30 seconds.");
  console.log("No live-chain transactions.");
  console.log("No private key required.");
  console.log("Only Uniswap V3 and Camelot V3 routes are tested.");
  console.log("Gas includes L2 execution and estimated L1 data cost.");
  console.log("A 20% gas-cost safety buffer is applied.");
  console.log("Started:", new Date().toISOString());

  const started = Date.now();

  let round = 0;
  let candidates = 0;
  let simulations = 0;
  let positiveAfterGas = 0;
  let rejectedOrUnprofitable = 0;

  while (Date.now() - started < RUN_MS) {
    round++;

    try {
      // Refresh the local fork to the latest Arbitrum state.
      await forkProvider.send("hardhat_reset", [
        { forking: { jsonRpcUrl: RPC } },
      ]);

      const block = await forkProvider.getBlockNumber();
      const executor = await deployExecutor(signer);

      const aave = new ethers.Contract(
        AAVE_POOL,
        AAVE_ABI,
        forkProvider
      );

      const premiumBps =
        await aave.FLASHLOAN_PREMIUM_TOTAL();

      const requiredContracts = [
        AAVE_POOL,
        ...VENUES.flatMap(venue => [
          venue.quoter,
          venue.router,
        ]),
      ];

      for (const address of requiredContracts) {
        const code = await forkProvider.getCode(address);

        if (!code || code === "0x") {
          throw new Error(
            `Missing contract code on fork: ${address}`
          );
        }
      }

      let roundCandidates = 0;

      for (let i = 0; i < TOKENS.length; i++) {
        for (let j = i + 1; j < TOKENS.length; j++) {
          const directions = [
            [TOKENS[i], TOKENS[j]],
            [TOKENS[j], TOKENS[i]],
          ];

          for (const [borrow, intermediate] of directions) {
            for (const size of borrow.sizes) {
              const amount = ethers.parseUnits(
                size,
                borrow.decimals
              );

              const route = await findBestRoute(
                forkProvider,
                borrow,
                intermediate,
                amount,
                block,
                premiumBps
              );

              // This is only a pre-gas candidate.
              // It is never counted as net profit.
              if (!route || route.surplus <= 0n) continue;

              candidates++;
              roundCandidates++;

              try {
                const costs = await estimateFullTransaction(
                  forkProvider,
                  liveProvider,
                  executor,
                  route
                );

                const gasInBorrowToken =
                  await convertGasToBorrowToken(
                    forkProvider,
                    costs.bufferedTotalCostWei,
                    borrow,
                    block
                  );

                if (gasInBorrowToken === 0n) {
                  rejectedOrUnprofitable++;

                  console.log(
                    "GAS_CONVERSION_UNKNOWN",
                    borrow.symbol,
                    route.route
                  );

                  continue;
                }

                const net = route.surplus - gasInBorrowToken;

                simulations++;

                if (net > 0n) {
                  positiveAfterGas++;
                } else {
                  rejectedOrUnprofitable++;
                }

                console.log(JSON.stringify({
                  round,
                  block,
                  pair: `${borrow.symbol}/${intermediate.symbol}`,
                  size: `${size} ${borrow.symbol}`,
                  route: route.route,

                  surplusBeforeGas: ethers.formatUnits(
                    route.surplus,
                    borrow.decimals
                  ),

                  aavePremium: ethers.formatUnits(
                    route.premium,
                    borrow.decimals
                  ),

                  executionGasUnits:
                    costs.executionGas.toString(),

                  l1DataGasUnits:
                    costs.l1GasUnits.toString(),

                  totalGasUnits:
                    costs.totalGasUnits.toString(),

                  gasPriceGwei: ethers.formatUnits(
                    costs.gasPrice,
                    9
                  ),

                  l2ExecutionCostETH: ethers.formatEther(
                    costs.rawL2CostWei
                  ),

                  l1DataCostETH: ethers.formatEther(
                    costs.rawL1CostWei
                  ),

                  totalGasCostETHBeforeBuffer:
                    ethers.formatEther(
                      costs.rawTotalCostWei
                    ),

                  totalGasCostETHWith20PercentBuffer:
                    ethers.formatEther(
                      costs.bufferedTotalCostWei
                    ),

                  gasCostInBorrowToken: ethers.formatUnits(
                    gasInBorrowToken,
                    borrow.decimals
                  ),

                  estimatedNetAfterGas: ethers.formatUnits(
                    net,
                    borrow.decimals
                  ),

                  status: net > 0n
                    ? "POSITIVE_AFTER_BUFFERED_GAS"
                    : "NOT_PROFITABLE_AFTER_BUFFERED_GAS",
                }));
              } catch (error) {
                rejectedOrUnprofitable++;

                console.log(
                  "FORK_EXECUTION_REJECTED",
                  borrow.symbol,
                  route.route,
                  error.shortMessage ||
                    error.reason ||
                    error.message
                );
              }
            }
          }
        }
      }

      console.log(JSON.stringify({
        round,
        block,
        positiveBeforeGas: roundCandidates,
        totalCandidates: candidates,
        fullSimulations: simulations,
        positiveAfterBufferedGas: positiveAfterGas,
        rejectedOrUnprofitable,
      }));
    } catch (error) {
      console.log(
        "ROUND_ERROR",
        round,
        error.shortMessage || error.message
      );
    }

    const remaining = RUN_MS - (Date.now() - started);

    if (remaining > 0) {
      await new Promise(resolve =>
        setTimeout(
          resolve,
          Math.min(PAUSE_MS, remaining)
        )
      );
    }
  }

  console.log("SIMULATION_COMPLETE", JSON.stringify({
    rounds: round,
    positiveBeforeGas: candidates,
    fullSimulations: simulations,
    positiveAfterBufferedGas: positiveAfterGas,
    rejectedOrUnprofitable,
    durationMinutes:
      ((Date.now() - started) / 60000).toFixed(2),
  }));
}

main().catch(error => {
  console.error("FORK_SIMULATION_FAILED:", error);
  process.exitCode = 1;
});
