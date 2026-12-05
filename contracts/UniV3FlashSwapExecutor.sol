// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FlashArbExecutor} from "./FlashArbExecutor.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IUniV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IUniV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external returns (int256 amount0, int256 amount1);
}

/// @notice Uses the first pool's swap callback to settle the input after the return swap.
contract UniV3FlashSwapExecutor is FlashArbExecutor {
    using SafeERC20 for IERC20;

    uint160 private constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_RATIO_MINUS_ONE = 1461446703485210103287273052203988822378723970341;
    IUniV3Factory public immutable UNI_V3_FACTORY;

    constructor(address addressesProvider, address initialOwner, IUniV3Factory factory)
        FlashArbExecutor(addressesProvider, initialOwner)
    {
        require(address(factory).code.length != 0, "INVALID_FACTORY");
        UNI_V3_FACTORY = factory;
    }

    function startUniV3FlashSwap(address asset, uint256 amount, ArbParams calldata arb)
        external onlyOwner nonReentrant
    {
        address intermediate = arb.leg1.tokenOut;
        require(asset != address(0) && intermediate != address(0) && asset != intermediate, "INVALID_TOKEN_PAIR");
        require(amount > 0 && amount <= uint256(type(int256).max), "INVALID_AMOUNT");
        require(arb.leg1.kind == DexKind.V3 && arb.leg2.tokenOut == asset, "INVALID_ROUTE");
        require(block.timestamp <= arb.deadline, "EXPIRED");

        address pool = UNI_V3_FACTORY.getPool(asset, intermediate, arb.leg1.v3Fee);
        require(pool != address(0), "POOL_NOT_FOUND");
        bool zeroForOne = asset < intermediate;
        IUniV3Pool(pool).swap(
            address(this),
            zeroForOne,
            int256(amount),
            zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE,
            abi.encode(asset, amount, arb)
        );
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        (address asset, uint256 amount, ArbParams memory arb) = abi.decode(data, (address, uint256, ArbParams));
        address intermediate = arb.leg1.tokenOut;

        // Canonical V3 pools call back the caller of swap, never the swap recipient.
        // A caller cannot use a pool to invoke this callback on someone else's behalf.
        require(msg.sender == UNI_V3_FACTORY.getPool(asset, intermediate, arb.leg1.v3Fee), "CALLER_NOT_UNI_POOL");

        (int256 owed, int256 received) = asset < intermediate
            ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        require(owed == int256(amount) && received < 0, "PARTIAL_FIRST_SWAP");
        uint256 intermediateOut = uint256(-received);
        require(intermediateOut >= arb.leg1.minAmountOut, "INSUFFICIENT_FIRST_OUTPUT");

        uint256 finalOut = _swap(arb.leg2, intermediate, intermediateOut);
        require(finalOut >= amount + arb.minProfit, "NOT_PROFITABLE");
        uint256 profit = finalOut - amount;

        IERC20(asset).safeTransfer(msg.sender, amount);
        if (profit > 0) IERC20(asset).safeTransfer(owner(), profit);
        emit ArbitrageExecuted(address(this), asset, amount, 0, profit);
    }
}
