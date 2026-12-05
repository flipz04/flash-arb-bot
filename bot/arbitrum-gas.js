const MAX_GAS_GUARD_ESTIMATES = 8;

function divRoundUp(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

// Nitro expresses the L1 poster charge in L2 gas units. Convert with the
// L2 base fee from the same response. The L1 base fee is diagnostic only.
function priceGas({ l2GasUnits, l1GasUnits, baseFee, bufferBps }) {
  if (l2GasUnits <= 0n || l1GasUnits < 0n || baseFee <= 0n || bufferBps < 10000n) {
    throw new Error("Arbitrum returned invalid gas estimate components.");
  }
  const rawL2CostWei = l2GasUnits * baseFee;
  const rawL1CostWei = l1GasUnits * baseFee;
  const l2ExecutionCostWei = divRoundUp(rawL2CostWei * bufferBps, 10000n);
  const l1DataCostWei = divRoundUp(rawL1CostWei * bufferBps, 10000n);
  return {
    rawL2CostWei,
    rawL1CostWei,
    l2ExecutionCostWei,
    l1DataCostWei,
    gasCostWei: l2ExecutionCostWei + l1DataCostWei,
  };
}

module.exports = { divRoundUp, priceGas, MAX_GAS_GUARD_ESTIMATES };
