// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IUniV3SwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

contract MockUniV3Pool {
    using SafeERC20 for IERC20;

    address private immutable TOKEN0;
    address private immutable TOKEN1;
    bool public partialFill;

    constructor(address tokenA, address tokenB) {
        (TOKEN0, TOKEN1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
    }

    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address) {
        bool matchesPair = (tokenA == TOKEN0 && tokenB == TOKEN1) || (tokenA == TOKEN1 && tokenB == TOKEN0);
        return matchesPair && fee == 500 ? address(this) : address(0);
    }

    function setPartialFill(bool enabled) external {
        partialFill = enabled;
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data)
        external returns (int256 amount0, int256 amount1)
    {
        int256 filled = partialFill ? amountSpecified / 2 : amountSpecified;
        (address tokenIn, address tokenOut) = zeroForOne ? (TOKEN0, TOKEN1) : (TOKEN1, TOKEN0);
        IERC20(tokenOut).safeTransfer(recipient, uint256(filled));
        uint256 before = IERC20(tokenIn).balanceOf(address(this));
        (amount0, amount1) = zeroForOne ? (filled, -filled) : (-filled, filled);
        IUniV3SwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
        require(IERC20(tokenIn).balanceOf(address(this)) - before == uint256(filled), "UNPAID_SWAP");
    }
}
