
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {FlashLoanSimpleReceiverBase} from "@aave/core-v3/contracts/flashloan/base/FlashLoanSimpleReceiverBase.sol";
import {IPoolAddressesProvider} from "@aave/core-v3/contracts/interfaces/IPoolAddressesProvider.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Uniswap SwapRouter02 and compatible V3 router interface.
interface ISwapRouter02Like {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// @notice Camelot Algebra router interface.
interface IAlgebraSwapRouterLike {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 limitSqrtPrice;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// @notice Standard Uniswap V2-compatible router interface.
interface IUniswapV2Router02Like {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

contract FlashArbExecutor is
    FlashLoanSimpleReceiverBase,
    Ownable,
    ReentrancyGuard
{
    using SafeERC20 for IERC20;

    enum DexKind {
        V2,
        V3,
        ALGEBRA
    }

    struct Leg {
        DexKind kind;
        address router;
        address tokenOut;
        uint24 v3Fee;
        uint256 minAmountOut;
    }

    struct ArbParams {
        Leg leg1;
        Leg leg2;
        uint256 minProfit;
        uint256 deadline;
    }

    event ArbitrageExecuted(
        address indexed initiator,
        address indexed borrowedToken,
        uint256 amountBorrowed,
        uint256 premium,
        uint256 profit
    );

    constructor(address addressesProvider, address initialOwner)
        FlashLoanSimpleReceiverBase(
            IPoolAddressesProvider(addressesProvider)
        )
        Ownable(initialOwner)
    {}

    function startArbitrage(
        address borrowedToken,
        uint256 amount,
        ArbParams calldata params
    ) external onlyOwner nonReentrant {
        require(borrowedToken != address(0), "INVALID_BORROW_TOKEN");
        require(amount > 0, "INVALID_AMOUNT");
        require(block.timestamp <= params.deadline, "EXPIRED");

        bytes memory data = abi.encode(params);

        POOL.flashLoanSimple(
            address(this),
            borrowedToken,
            amount,
            data,
            0
        );
    }

    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external override returns (bool) {
        require(msg.sender == address(POOL), "CALLER_NOT_POOL");
        require(initiator == address(this), "UNTRUSTED_INITIATOR");

        ArbParams memory arb = abi.decode(params, (ArbParams));

        require(block.timestamp <= arb.deadline, "EXPIRED");

        // Validate the complete route before performing either swap.
        require(arb.leg1.router != address(0), "INVALID_FIRST_ROUTER");
        require(arb.leg2.router != address(0), "INVALID_SECOND_ROUTER");
        require(arb.leg1.tokenOut != address(0), "INVALID_INTERMEDIATE_TOKEN");
        require(arb.leg2.tokenOut == asset, "WRONG_RETURN_TOKEN");
        require(arb.leg1.tokenOut != asset, "INVALID_INTERMEDIATE_TOKEN");

        uint256 intermediateOut = _swap(
            arb.leg1,
            asset,
            amount
        );

        uint256 finalOut = _swap(
            arb.leg2,
            arb.leg1.tokenOut,
            intermediateOut
        );

        uint256 totalOwed = amount + premium;

        require(
            finalOut >= totalOwed + arb.minProfit,
            "NOT_PROFITABLE"
        );

        uint256 profit = finalOut - totalOwed;

        // Approve Aave to collect the flash-loan principal and premium.
        IERC20(asset).forceApprove(address(POOL), totalOwed);

        // Send the remaining profit to the contract owner.
        if (profit > 0) {
            IERC20(asset).safeTransfer(owner(), profit);
        }

        emit ArbitrageExecuted(
            initiator,
            asset,
            amount,
            premium,
            profit
        );

        return true;
    }

    function _swap(
        Leg memory leg,
        address tokenIn,
        uint256 amountIn
    ) internal returns (uint256) {
        require(leg.router != address(0), "INVALID_ROUTER");
        require(leg.tokenOut != address(0), "INVALID_TOKEN_OUT");
        require(amountIn > 0, "ZERO_SWAP_AMOUNT");

        IERC20(tokenIn).forceApprove(
            leg.router,
            amountIn
        );

        if (leg.kind == DexKind.V2) {
            address[] memory path = new address[](2);

            path[0] = tokenIn;
            path[1] = leg.tokenOut;

            uint256[] memory amounts =
                IUniswapV2Router02Like(leg.router)
                    .swapExactTokensForTokens(
                        amountIn,
                        leg.minAmountOut,
                        path,
                        address(this),
                        block.timestamp
                    );

            require(amounts.length >= 2, "INVALID_V2_RESULT");

            return amounts[amounts.length - 1];
        }

        if (leg.kind == DexKind.V3) {
            ISwapRouter02Like.ExactInputSingleParams memory p =
                ISwapRouter02Like.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: leg.tokenOut,
                    fee: leg.v3Fee,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: leg.minAmountOut,
                    sqrtPriceLimitX96: 0
                });

            return ISwapRouter02Like(leg.router).exactInputSingle(p);
        }

        if (leg.kind == DexKind.ALGEBRA) {
            IAlgebraSwapRouterLike.ExactInputSingleParams memory p =
                IAlgebraSwapRouterLike.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: leg.tokenOut,
                    recipient: address(this),
                    deadline: block.timestamp,
                    amountIn: amountIn,
                    amountOutMinimum: leg.minAmountOut,
                    limitSqrtPrice: 0
                });

            return IAlgebraSwapRouterLike(leg.router).exactInputSingle(p);
        }

        revert("UNSUPPORTED_DEX_KIND");
    }

    function sweepToken(
        address token,
        address to
    ) external onlyOwner {
        require(token != address(0), "INVALID_TOKEN");
        require(to != address(0), "INVALID_RECIPIENT");

        IERC20(token).safeTransfer(
            to,
            IERC20(token).balanceOf(address(this))
        );
    }

    function sweepNative(
        address payable to
    ) external onlyOwner {
        require(to != address(0), "INVALID_RECIPIENT");

        (bool success, ) = to.call{
            value: address(this).balance
        }("");

        require(success, "NATIVE_SWEEP_FAILED");
    }

    receive() external payable {}
}
