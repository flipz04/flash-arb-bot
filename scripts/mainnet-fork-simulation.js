
const { ethers } = require("hardhat");
const { quoteMany } = require("../bot/prices");

const RPC = process.env.ARBITRUM_RPC_URL;
const RUN_MS = 6 * 60 * 1000;
const PAUSE_MS = 5_000;
const RPC_TIMEOUT_MS = 20_000;

const BPS = 10_000n;
const SLIPPAGE_BPS = 50n;
const GAS_SAFETY_BPS = 12_000n;

const AAVE_PROVIDER = "0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb";
const AAVE_POOL = "0x794a61358d6845594f94dc1db02a252b5b4814ad";
const NODE_INTERFACE = "0x00000000000000000000000000000000000000C8";
const WETH = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";

const TOKENS = [
  { symbol: "WETH", address: WETH, decimals: 18, size: "0.01" },
  { symbol: "USDC", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6, size: "100" },
  { symbol: "USD₮0", address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", decimals: 6, size: "100" },
  { symbol: "ARB", address: "0x912ce59144191c1204e64559fe8253a0e49e6548", decimals: 18, size: "100" },
  { symbol: "WBTC", address: "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f", decimals: 8, size: "0.001" },
  { symbol: "wstETH", address: "0x5979D7b546E38E414F7E9822514be443A4800529", decimals: 18, size: "0.01" },
];

const VENUES = [
  {
    name: "Uniswap V3",
    kind: 1,
    quoteKind: "V3",
    quoter: "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    fees: [500, 3000],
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

class TimeLimitReached extends Error {
  constructor() {
    super("Six-minute simulation time limit reached.");
    this.name = "TimeLimitReached";
  }
}

function checkTime(deadline) {
  if (Date.now() >= deadline) {
    throw new TimeLimitReached();
  }
}

async function withinDeadline(promise, deadline, label) {
  checkTime(deadline);

  const remaining = deadline - Date.now();
  const timeout = Math.max(
    1,
    Math.min(RPC_TIMEOUT_MS, remaining)
  );

  let timer;

  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(
            Date.now() >= deadline
              ? new TimeLimitReached()
              : new Error(`${label} timed out after ${timeout}ms`)
          );
        }, timeout);

        if (timer.unref) timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
    minAmountOut:
      quotedOut * (BPS - SLIPPAGE_BPS) / BPS,
  };
}

async function findBestRoute(
  provider,
  borrow,
  intermediate,
  amount,
  block,
  premiumBps,
  deadline
) {
  checkTime(deadline);

  const legs = allLegs();

  const firstQuotes = await withinDeadline(
    quoteMany(
      provider,
      legs.map(leg =>
        quoteRequest(leg, borrow, intermediate, amount)
      ),
      block,
      80
    ),
    deadline,
    "First-leg quotes"
  );

  checkTime(deadline);

  const bestFirstByVenue = new Map();

  for (let i = 0; i < legs.length; i++) {
    checkTime(deadline);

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
    checkTime(deadline);

    for (const second of legs) {
      checkTime(deadline);

      if (first.venue.name !== second.venue.name) {
        jobs.push({ first, second });
      }
    }
  }

  const secondQuotes = await withinDeadline(
    quoteMany(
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
    ),
    deadline,
    "Second-leg quotes"
  );

  checkTime(deadline);

  let best = null;

  for (let i = 0; i < jobs.length; i++) {
    checkTime(deadline);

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

async function deployExecutor(signer, deadline) {
  checkTime(deadline);

  const factory = await withinDeadline(
    ethers.getContractFactory("FlashArbExecutor", signer),
    deadline,
    "Contract factory"
  );

  const executor = await withinDeadline(
    factory.deploy(AAVE_PROVIDER, signer.address),
    deadline,
    "Executor deployment"
  );

  await withinDeadline(
    executor.waitForDeployment(),
    deadline,
    "Executor deployment confirmation"
  );

  return executor;
}

async function estimateFullTransaction(
  forkProvider,
  liveProvider,
  executor,
  route,
  deadline
) {
  checkTime(deadline);

  const block = await withinDeadline(
    forkProvider.getBlock("latest"),
    deadline,
    "Latest fork block"
  );

  const params = {
    leg1: route.leg1,
    leg2: route.leg2,
    minProfit: 0n,
    deadline: BigInt(block.timestamp + 90),
  };

  const transaction = await withinDeadline(
    executor.startArbitrage.populateTransaction(
      route.borrow.address,
      route.amount,
      params
    ),
    deadline,
    "Transaction preparation"
  );

  const executionGas = await withinDeadline(
    executor.startArbitrage.estimateGas(
      route.borrow.address,
      route.amount,
      params
    ),
    deadline,
    "Fork execution gas estimate"
  );

  checkTime(deadline);

  const node = new ethers.Contract(
    NODE_INTERFACE,
    NODE_ABI,
    liveProvider
  );

  const l1 = await withinDeadline(
    node.gasEstimateL1Component(
      await executor.getAddress(),
      false,
      transaction.data
    ),
    deadline,
    "L1 data gas estimate"
  );

  const l1GasUnits = l1.gasEstimateForL1;
  const baseFee = l1.baseFee;

  const feeData = await withinDeadline(
    liveProvider.getFeeData(),
    deadline,
    "Live gas price"
  );

  const gasPrice = feeData.gasPrice ?? baseFee;

  if (gasPrice <= 0n) {
    throw new Error("Could not obtain a valid Arbitrum gas price.");
  }

  const totalGasUnits = executionGas + l1GasUnits;

  const rawL2CostWei = executionGas * gasPrice;
  const rawL1CostWei = l1GasUnits * gasPrice;
  const rawTotalCostWei = rawL2CostWei + rawL1CostWei;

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
  block,
  deadline
) {
  checkTime(deadline);

  if (borrow.address.toLowerCase() === WETH.toLowerCase()) {
    return gasWei;
  }

  const legs = allLegs();

  const outputs = await withinDeadline(
    quoteMany(
      provider,
      legs.map(leg =>
        quoteRequest(leg, TOKENS[0], borrow, gasWei)
      ),
      block,
      80
    ),
    deadline,
    "Gas conversion quotes"
  );

  checkTime(deadline);

  return outputs.reduce(
    (best, value) =>
      value && value > best ? value : best,
    0n
  );
}

async function main() {
  const started = Date.now();
  const deadline = started + RUN_MS;

  let round = 0;
  let candidates = 0;
  let simulations = 0;
  let positiveAfterGas = 0;
  let rejectedOrUnprofitable = 0;
  let stopReason = "TIME_LIMIT";

  let liveProvider;

  console.log("ARBITRUM FORK PAPER SIMULATION");
  console.log("Hard runtime limit: 6 minutes.");
  console.log("No live-chain transactions.");
  console.log("No private key required.");
  console.log("Assets: 6; one trade size per asset.");
  console.log("Venues: Uniswap V3 and Camelot V3.");
  console.log("Uniswap fee tiers: 500 and 3000.");
  console.log("Gas includes L2 execution and estimated L1 data cost.");
  console.log("A 20% gas-cost safety buffer is applied.");
  console.log("Started:", new Date(started).toISOString());

  try {
    if (!RPC) {
      throw new Error("ARBITRUM_RPC_URL is required.");
    }

    const forkProvider = ethers.provider;
    liveProvider = new ethers.JsonRpcProvider(RPC);

    const network = await withinDeadline(
      forkProvider.getNetwork(),
      deadline,
      "Fork network check"
    );

    if (network.chainId !== 42161n) {
      throw new Error(
        "Safety stop: expected Arbitrum mainnet fork (chain ID 42161)."
      );
    }

    const [signer] = await withinDeadline(
      ethers.getSigners(),
      deadline,
      "Signer setup"
    );

    while (Date.now() < deadline) {
      round++;

      try {
        checkTime(deadline);

        await withinDeadline(
          forkProvider.send("hardhat_reset", [
            { forking: { jsonRpcUrl: RPC } },
          ]),
          deadline,
          "Fork refresh"
        );

        checkTime(deadline);

        const block = await withinDeadline(
          forkProvider.getBlockNumber(),
          deadline,
          "Fork block number"
        );

        const executor = await deployExecutor(signer, deadline);

        const aave = new ethers.Contract(
          AAVE_POOL,
          AAVE_ABI,
          forkProvider
        );

        const premiumBps = await withinDeadline(
          aave.FLASHLOAN_PREMIUM_TOTAL(),
          deadline,
          "Aave flash-loan premium"
        );

        const requiredContracts = [
          AAVE_POOL,
          ...VENUES.flatMap(venue => [
            venue.quoter,
            venue.router,
          ]),
        ];

        for (const address of requiredContracts) {
          checkTime(deadline);

          const code = await withinDeadline(
            forkProvider.getCode(address),
            deadline,
            `Contract check ${address}`
          );

          if (!code || code === "0x") {
            throw new Error(
              `Missing contract code on fork: ${address}`
            );
          }
        }

        let roundCandidates = 0;

        scan:
        for (let i = 0; i < TOKENS.length; i++) {
          checkTime(deadline);

          for (let j = i + 1; j < TOKENS.length; j++) {
            checkTime(deadline);

            const directions = [
              [TOKENS[i], TOKENS[j]],
              [TOKENS[j], TOKENS[i]],
            ];

            for (const [borrow, intermediate] of directions) {
              checkTime(deadline);

              const size = borrow.size;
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
                premiumBps,
                deadline
              );

              checkTime(deadline);

              if (!route || route.surplus <= 0n) continue;

              candidates++;
              roundCandidates++;

              try {
                const costs = await estimateFullTransaction(
                  forkProvider,
                  liveProvider,
                  executor,
                  route,
                  deadline
                );

                checkTime(deadline);

                const gasInBorrowToken =
                  await convertGasToBorrowToken(
                    forkProvider,
                    costs.bufferedTotalCostWei,
                    borrow,
                    block,
                    deadline
                  );

                checkTime(deadline);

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
                    ethers.formatEther(costs.rawTotalCostWei),

                  totalGasCostETHWith20PercentBuffer:
                    ethers.formatEther(costs.bufferedTotalCostWei),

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
                if (error instanceof TimeLimitReached) {
                  throw error;
                }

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
        if (error instanceof TimeLimitReached) {
          stopReason = "TIME_LIMIT";
          break;
        }

        console.log(
          "ROUND_ERROR",
          round,
          error.shortMessage || error.message
        );

        stopReason = "ROUND_ERROR";

        // Avoid repeatedly restarting a failing fork too quickly.
        const remaining = deadline - Date.now();

        if (remaining > 0) {
          await new Promise(resolve =>
            setTimeout(resolve, Math.min(PAUSE_MS, remaining))
          );
        }
      }

      const remaining = deadline - Date.now();

      if (remaining > 0) {
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(PAUSE_MS, remaining))
        );
      }
    }

  } catch (error) {
    if (error instanceof TimeLimitReached) {
      stopReason = "TIME_LIMIT";
    } else {
      stopReason = "FATAL_ERROR";
      console.error(
        "FORK_SIMULATION_FAILED:",
        error.shortMessage || error.message
      );
      process.exitCode = 1;
    }

  } finally {
    console.log("SIMULATION_COMPLETE", JSON.stringify({
      stopReason,
      rounds: round,
      positiveBeforeGas: candidates,
      fullSimulations: simulations,
      positiveAfterBufferedGas: positiveAfterGas,
      rejectedOrUnprofitable,
      durationMinutes:
        ((Date.now() - started) / 60000).toFixed(2),
      durationSeconds:
        ((Date.now() - started) / 1000).toFixed(1),
    }));

    if (liveProvider && typeof liveProvider.destroy === "function") {
      liveProvider.destroy();
    }
  }
}

main().catch(error => {
  console.error("UNHANDLED_SIMULATION_ERROR:", error);
  process.exitCode = 1;
});
