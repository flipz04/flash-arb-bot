const { ethers, network: hardhatNetwork } = require("hardhat");
const { writeFileSync } = require("node:fs");
const { quoteMany } = require("../bot/prices");
const { priceGas } = require("../bot/arbitrum-gas");
const { buildMainnetRoutes, parseMainnetTradeSizes, UNISWAP_V3 } = require("../bot/mainnet-routes");
const { scanPairs, getEthUsdPrice, readGasComponents } = require("../bot/scanner");
const { replayReceipt } = require("./replay-receipt");
const { replayNextBlock } = require("./replay-next-block");
const { replayCaptured } = require("./replay-captured");
const { createRoundTripQuotes } = require("./round-trip-quotes");

const RPC = process.env.ARBITRUM_RPC_URL;
const RUN_MS = 6 * 60 * 1000;
const PAUSE_MS = 5_000;
const RPC_TIMEOUT_MS = 25_000;
const QUOTE_BATCH_SIZE = 4;
const toJson = (_, value) => typeof value === "bigint" ? value.toString() : value;

const BPS = 10_000n;
const SLIPPAGE_BPS = 50n;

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
  const timeout = Math.max(1, Math.min(RPC_TIMEOUT_MS, remaining));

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
    minAmountOut: quotedOut * (BPS - SLIPPAGE_BPS) / BPS,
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
      QUOTE_BATCH_SIZE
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
      bestFirstByVenue.set(leg.venue.name, { ...leg, output });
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
      QUOTE_BATCH_SIZE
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

    const premium = (amount * premiumBps + BPS / 2n) / BPS;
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
  sourceBlock,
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
    minProfit: 1n,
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
      transaction.data,
      { blockTag: sourceBlock, from: await executor.runner.getAddress() }
    ),
    deadline,
    "L1 data gas estimate"
  );

  const l1GasUnits = l1.gasEstimateForL1;
  const baseFee = l1.baseFee;
  if (l1GasUnits <= 0n || l1.l1BaseFeeEstimate <= 0n) throw new Error("Posting fee unavailable.");

  const costs = priceGas({ l2GasUnits: executionGas, l1GasUnits, baseFee, bufferBps: 10000n });
  return {
    executionGas,
    l1GasUnits,
    totalGasUnits: executionGas + l1GasUnits,
    baseFee,
    gasPrice: baseFee,
    rawL2CostWei: costs.rawL2CostWei,
    rawL1CostWei: costs.rawL1CostWei,
    rawTotalCostWei: costs.rawL2CostWei + costs.rawL1CostWei,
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
      QUOTE_BATCH_SIZE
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

async function installForkExecutor(fork, signer, timestamp, uniV3FlashSwap) {
  // Simulate constructor initcode to resolve the Aave immutables. Install
  // only the returned runtime and its constructor storage on Hardhat.
  const owner = await signer.getAddress();
  const target = "0x000000000000000000000000000000000000a4b1";
  if (await fork.getCode(target) !== "0x" || await fork.getTransactionCount(target) !== 0) {
    throw new Error("Local replay fixture address is already occupied.");
  }
  // EDR cannot execute calls on the original Arbitrum historical block.
  // Mine an empty local block before simulating the constructor.
  await fork.send("evm_setNextBlockTimestamp", [timestamp + 1]);
  await fork.send("evm_mine", []);
  const contractName = uniV3FlashSwap ? "UniV3FlashSwapExecutor" : "FlashArbExecutor";
  const factory = await ethers.getContractFactory(contractName, signer);
  const args = uniV3FlashSwap ? [AAVE_PROVIDER, owner, UNISWAP_V3.factory] : [AAVE_PROVIDER, owner];
  const init = await factory.getDeployTransaction(...args);
  const runtime = await fork.call({ ...init, from: owner });
  if (runtime === "0x") throw new Error("Executor constructor simulation returned no runtime.");
  await fork.send("hardhat_setCode", [target, runtime]);
  // OpenZeppelin Ownable._owner at slot zero and ReentrancyGuard.NOT_ENTERED.
  await fork.send("hardhat_setStorageAt", [target, "0x0", ethers.zeroPadValue(owner, 32)]);
  await fork.send("hardhat_setStorageAt", [
    target, "0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00",
    ethers.zeroPadValue("0x01", 32),
  ]);
  await fork.send("evm_setNextBlockTimestamp", [timestamp + 2]);
  await fork.send("evm_mine", []);
  const fixture = factory.attach(target);
  if (await fixture.owner() !== owner || (await fixture.POOL()).toLowerCase() !== AAVE_POOL) {
    throw new Error("Fork executor storage or Aave wiring did not initialize.");
  }
  return target;
}

async function replayScannerBlock(sourceBlock) {
  if (hardhatNetwork.name !== "hardhat" || process.env.FORK_ARBITRUM !== "true") {
    throw new Error("Safety stop: scanner replay requires the in-process Hardhat fork.");
  }
  const fork = ethers.provider;
  const request = new ethers.FetchRequest(RPC);
  request.timeout = RPC_TIMEOUT_MS;
  const live = new ethers.JsonRpcProvider(request);
  try {
    const source = await live.getBlock(sourceBlock);
    const pinned = await fork.getBlock("latest");
    if ((await live.getNetwork()).chainId !== 42161n || !source || pinned.hash !== source.hash) {
      throw new Error("Fork does not match the requested Arbitrum One source block.");
    }

    let signer;
    let target = process.env.MAINNET_CONTRACT_ADDRESS;
    const existing = Boolean(target);
    const uniV3FlashSwap = process.env.ARBITRUM_REPLAY_UNI_V3_FLASH_SWAP === "true";
    if (uniV3FlashSwap) {
      if (existing || process.env.ARBITRUM_REPLAY_NEXT_BLOCK === "true") {
        throw new Error("Direct flash swaps require their isolated fork fixture.");
      }
      const quoter = new ethers.Contract(UNISWAP_V3.quoter, ["function factory() view returns (address)"], live);
      if (await quoter.factory({ blockTag: sourceBlock }) !== ethers.getAddress(UNISWAP_V3.factory)) {
        throw new Error("The direct swap factory differs from the first-leg quote factory.");
      }
    }
    if (existing) {
      if (await fork.getCode(target) === "0x") throw new Error("Executor has no code at source block.");
      const executor = await ethers.getContractAt("FlashArbExecutor", target);
      if (ethers.getAddress(await executor.POOL()) !== ethers.getAddress(AAVE_POOL)) {
        throw new Error("Executor is wired to a different Aave pool.");
      }
      const owner = await executor.owner();
      if (owner === ethers.ZeroAddress) throw new Error("Executor has no owner.");
      await fork.send("hardhat_impersonateAccount", [owner]);
      await fork.send("hardhat_setBalance", [owner, ethers.toQuantity(ethers.parseEther("10"))]);
      signer = await ethers.getSigner(owner);
    } else {
      [signer] = await ethers.getSigners();
      target = await installForkExecutor(fork, signer, source.timestamp, uniV3FlashSwap);
    }
    const quoteBlockNumber = await fork.getBlockNumber();
    const node = new ethers.Contract(NODE_INTERFACE, NODE_ABI, live);
    const gasInfo = new ethers.Contract("0x000000000000000000000000000000000000006C", [
      "function getL1BaseFeeEstimate() view returns (uint256)",
    ], live);
    const l1Price = await gasInfo.getL1BaseFeeEstimate({ blockTag: sourceBlock });
    const readL1 = async ({ to, from, data }) => {
      const fee = await node.gasEstimateL1Component(to, false, data, { from, blockTag: sourceBlock });
      if (fee.gasEstimateForL1 === 0n || fee.baseFee <= 0n || l1Price === 0n || fee.l1BaseFeeEstimate !== l1Price) {
        throw new Error("Unverified L1 posting fee at the Arbitrum source block.");
      }
      return fee;
    };
    const getGasComponents = async (_provider, transaction) => {
      if (existing) return readGasComponents(live, transaction, sourceBlock);
      const [execution, fee] = await Promise.all([fork.estimateGas(transaction), readL1(transaction)]);
      return {
        baseFee: fee.baseFee,
        l1BaseFeeEstimate: fee.l1BaseFeeEstimate,
        gasEstimateForL1: fee.gasEstimateForL1,
        gasEstimate: execution + fee.gasEstimateForL1,
      };
    };
    if (process.env.ARBITRUM_REPLAY_CAPTURE_FILE) {
      await replayCaptured({ file: process.env.ARBITRUM_REPLAY_CAPTURE_FILE, fork, live, sourceBlock, target, signer, readL1 });
      return;
    }
    if (process.env.ARBITRUM_REPLAY_NEXT_BLOCK === "true") {
      if (existing) throw new Error("Exact regression replay requires the isolated executor fixture.");
      await replayNextBlock({ fork, live, sourceBlock, target, signer, readL1 });
      return;
    }
    const ethUsdPrice = await getEthUsdPrice(live, 42161n, sourceBlock, source.timestamp);
    const selectedMarket = process.env.ARBITRUM_REPLAY_MARKET;
    const selectedRoute = process.env.ARBITRUM_REPLAY_ROUTE;
    const pairs = buildMainnetRoutes(parseMainnetTradeSizes(process.env.MAINNET_TRADE_SIZES))
      .filter(({ intermediateToken, label }) =>
        (!selectedMarket || intermediateToken.symbol === selectedMarket) &&
        (!selectedRoute || label === selectedRoute)
      );
    const eligiblePairs = uniV3FlashSwap ? pairs.filter(({ legOut }) => legOut.router === UNISWAP_V3.router) : pairs;
    if (!eligiblePairs.length) throw new Error("Replay filters must identify a configured market and route.");
    const batchQuoteInputs = process.env.ARBITRUM_REPLAY_BATCHED_QUOTES === "true";
    if (batchQuoteInputs && eligiblePairs.some(({ legOut, legBack }) =>
      legOut.kind !== "V3" || legBack.kind !== "V3")) {
      throw new Error("Batched replay requires a V3-only route.");
    }
    const quoteRoundTrips = batchQuoteInputs ? createRoundTripQuotes(
      live, require("../artifacts/contracts/research/RoundTripQuoter.sol/RoundTripQuoter.json"),
      { spotScreen: true, batchInputs: true, uniV3FlashSwap }
    ) : undefined;

    const results = await scanPairs({
      // The fixture installation does not change market state. Batch quotes
      // against the source block to avoid fetching pool storage slot by slot.
      provider: fork, quoteProvider: live, sourceQuoteBlock: sourceBlock,
      pairs: eligiblePairs, quoteBlockNumber, getGasComponents,
      quoteRoundTrips, batchQuoteInputs, quoteBlockTimestamp: source.timestamp,
      ethUsdPrice, prepareRejectingReplay: true,
      config: {
        chainId: 42161n, contractAddress: target, uniV3FlashSwap,
        slippageBps: 50n, minProfitBufferBps: 0n, transactionDeadline: source.timestamp + 300,
      },
    });
    const opportunity = results.find((result) => result.isOpportunity);
    const rejecting = results.find((result) => result.transaction && result.grossProfit < 0n);
    const exportFile = process.env.ARBITRUM_REPLAY_RESULTS_FILE;
    const qualified = results.filter((result) => result.isOpportunity);
    const captures = [];
    console.log("SCANNER_REPLAY_SCAN", JSON.stringify({
      sourceBlock, quoteBlockNumber, target, existing, uniV3FlashSwap, candidates: results.length,
      quoteErrors: results.filter((result) => result.error).length,
      bestQuotedNetUsd: opportunity?.netProfitUsd ?? null,
      positiveBeforeGas: results.filter((result) => result.grossProfit > 0n).length,
      profitableCandidates: qualified.length,
      ethUsdPrice,
      sender: await signer.getAddress(),
    }));
    const selected = exportFile && qualified.length ? qualified : [opportunity];
    for (const [kind, candidate] of [
      ...selected.map((row) => ["qualified", row]), ["rejecting", rejecting],
    ]) {
      if (!candidate) {
        console.log("SCANNER_REPLAY_SKIPPED", kind, "No matching scanner candidate.");
        continue;
      }
      if (!candidate.pair.borrowedToken.isWeth) throw new Error("Replay expects a WETH candidate.");
      const snapshot = await fork.send("evm_snapshot", []);
      try {
        const previous = await fork.getBlock("latest");
        await fork.send("evm_setNextBlockTimestamp", [previous.timestamp + 1]);
        const outcome = await replayReceipt({ candidate, signer, readL1 });
        const record = {
          kind, sourceBlock, route: candidate.pair.label, size: candidate.tradeSizeHuman,
          outFee: candidate.legOutFee, backFee: candidate.legBackFee,
          finalOut: candidate.finalOut, quotedSurplus: candidate.grossProfit, minProfit: candidate.params.minProfit,
          scannerNetUsd: candidate.netProfitUsd,
          calldataHash: ethers.keccak256(candidate.transaction.data), ...outcome,
        };
        console.log("SCANNER_REPLAY_RECEIPT", JSON.stringify(record, toJson));
        if (kind === "qualified") {
          captures.push({
            quoteBlock: sourceBlock,
            economics: { transaction: candidate.transaction, quoteHash: source.hash, profitable: true },
            receipt: record,
          });
        }
        if ((kind === "rejecting" && (outcome.status !== 0 || !outcome.rejection?.includes("NOT_PROFITABLE"))) ||
            (kind === "qualified" && (outcome.status !== 1 || outcome.estimatedNetWei <= 0n))) {
          throw new Error("Fork receipt did not meet the expected replay outcome.");
        }
      } finally {
        await fork.send("evm_revert", [snapshot]);
      }
    }
    if (exportFile) {
      writeFileSync(exportFile, JSON.stringify(captures, toJson, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
  } finally {
    live.destroy();
  }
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
  console.log("Unpinned research estimates use fork L2 gas and a separate L1 posting estimate.");
  console.log("Quote batch size:", QUOTE_BATCH_SIZE);
  console.log("Quote fallback is bounded by individual request timeouts.");
  console.log("Started:", new Date(started).toISOString());

  try {
    if (!RPC) {
      throw new Error("ARBITRUM_RPC_URL is required.");
    }

    if (hardhatNetwork.name !== "hardhat" || process.env.FORK_ARBITRUM !== "true") {
      throw new Error("Safety stop: the simulator requires the local Hardhat Arbitrum fork.");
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
          aave.FLASHLOAN_PREMIUM_TOTAL({ blockTag: block }),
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
              const amount = ethers.parseUnits(size, borrow.decimals);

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
                  block,
                  deadline
                );

                checkTime(deadline);

                const gasInBorrowToken = await convertGasToBorrowToken(
                  forkProvider,
                  costs.rawTotalCostWei,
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

                  executionGasUnits: costs.executionGas.toString(),
                  l1DataGasUnits: costs.l1GasUnits.toString(),
                  totalGasUnits: costs.totalGasUnits.toString(),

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

                  totalGasCostETH: ethers.formatEther(
                    costs.rawTotalCostWei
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
                    ? "POSITIVE_RESEARCH_ESTIMATE"
                    : "NONPOSITIVE_RESEARCH_ESTIMATE",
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
          positiveResearchEstimates: positiveAfterGas,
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
      positiveResearchEstimates: positiveAfterGas,
      rejectedOrUnprofitable,
      durationMinutes: ((Date.now() - started) / 60000).toFixed(2),
      durationSeconds: ((Date.now() - started) / 1000).toFixed(1),
    }));

    if (liveProvider && typeof liveProvider.destroy === "function") {
      liveProvider.destroy();
    }
  }
}

const replayBlock = process.env.ARBITRUM_REPLAY_BLOCK;
if (!replayBlock && process.env.ARBITRUM_REPLAY_CAPTURE_FILE) {
  throw new Error("ARBITRUM_REPLAY_CAPTURE_FILE requires a pinned ARBITRUM_REPLAY_BLOCK.");
}
(replayBlock ? replayScannerBlock(Number(replayBlock)) : main()).catch(error => {
  console.error("UNHANDLED_SIMULATION_ERROR:", error);
  process.exitCode = 1;
});
