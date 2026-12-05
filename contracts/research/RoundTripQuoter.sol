// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Runtime for an eth_call state override on V3 research routes.
contract RoundTripQuoter {
    struct Swap {
        address quoter;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint256 amountIn;
    }

    struct Route {
        uint256 firstSwap;
        Swap returnSwap;
    }

    struct Quote {
        uint256 intermediateOut;
        uint256 finalOut;
    }

    bytes4 private constant QUOTE_EXACT_INPUT_SINGLE =
        bytes4(keccak256("quoteExactInputSingle((address,address,uint256,uint24,uint160))"));

    address private constant WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;
    address private constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address private constant UNI_QUOTER = 0x61fFE014bA17989E743c5F6cB21bF9697530B21e;
    address private constant CAKE_QUOTER = 0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997;
    address private constant UNI_500 = 0xC6962004f452bE9203591991D15f6b388e09E8D0;
    address private constant CAKE_100 = 0x7fCDC35463E3770c2fB992716Cd070B63540b947;
    address private constant CAKE_500 = 0xd9e2a1a61B6E61b275cEc326465d417e52C1b95c;
    bytes4 private constant SLOT0 = bytes4(keccak256("slot0()"));
    bytes4 private constant FEE = bytes4(keccak256("fee()"));

    function quote(Swap[] calldata firstSwaps, Route[] calldata routes)
        external
        returns (Quote[] memory quotes)
    {
        return _quoteRoutes(firstSwaps, routes, new bool[](0));
    }

    function quoteScreened(Swap[] calldata firstSwaps, Route[] calldata routes)
        external
        returns (Quote[] memory quotes, bool[] memory pruned)
    {
        uint256[3] memory spots = [_spot(UNI_500, 500), _spot(CAKE_100, 100), _spot(CAKE_500, 500)];
        pruned = new bool[](routes.length);
        for (uint256 i; i < routes.length; ++i) {
            Route calldata route = routes[i];
            pruned[i] = _cannotProfit(firstSwaps[route.firstSwap], route.returnSwap, spots);
        }
        return (_quoteRoutes(firstSwaps, routes, pruned), pruned);
    }

    function _quoteRoutes(Swap[] calldata firstSwaps, Route[] calldata routes, bool[] memory pruned)
        private
        returns (Quote[] memory quotes)
    {
        bool screened = pruned.length != 0;
        bool[] memory needed = new bool[](firstSwaps.length);
        if (screened) {
            for (uint256 i; i < routes.length; ++i) {
                if (!pruned[i]) needed[routes[i].firstSwap] = true;
            }
        }
        uint256[] memory outputs = new uint256[](firstSwaps.length);
        for (uint256 i; i < firstSwaps.length; ++i) {
            if (!screened || needed[i]) outputs[i] = _quote(firstSwaps[i]);
        }

        quotes = new Quote[](routes.length);
        for (uint256 i; i < routes.length; ++i) {
            if (screened && pruned[i]) continue;
            uint256 intermediateOut = outputs[routes[i].firstSwap];
            if (intermediateOut == 0) continue;
            Swap memory returnSwap = routes[i].returnSwap;
            returnSwap.amountIn = intermediateOut;
            quotes[i] = Quote(intermediateOut, _quote(returnSwap));
        }
    }

    function _spot(address pool, uint24 expectedFee) private view returns (uint256) {
        (bool feeOk, bytes memory feeData) = pool.staticcall(abi.encodeWithSelector(FEE));
        if (!feeOk || feeData.length != 32 || abi.decode(feeData, (uint256)) != expectedFee) return 0;
        (bool ok, bytes memory data) = pool.staticcall(abi.encodeWithSelector(SLOT0));
        if (!ok || data.length < 32) return 0;
        uint256 sqrtPrice = abi.decode(data, (uint256));
        return sqrtPrice <= type(uint160).max ? sqrtPrice : 0;
    }

    function _poolIndex(Swap calldata swap) private pure returns (uint256) {
        if (swap.quoter == UNI_QUOTER && swap.fee == 500) return 0;
        if (swap.quoter == CAKE_QUOTER && swap.fee == 100) return 1;
        if (swap.quoter == CAKE_QUOTER && swap.fee == 500) return 2;
        return 3;
    }

    function _cannotProfit(Swap calldata first, Swap calldata second, uint256[3] memory spots)
        private
        pure
        returns (bool)
    {
        // WETH is token0 in these pools. Only screen WETH round trips across
        // the distinct, verified Uniswap and Pancake pools with fixed fees.
        if (first.tokenIn != WETH || first.tokenOut != USDC ||
            second.tokenIn != USDC || second.tokenOut != WETH) return false;
        uint256 outIndex = _poolIndex(first);
        uint256 backIndex = _poolIndex(second);
        if (outIndex >= spots.length || backIndex >= spots.length ||
            (outIndex == 0) == (backIndex == 0) || spots[outIndex] == 0 || spots[backIndex] == 0) return false;

        // Marginal round-trip output/input is at most (outSpot / backSpot)^2
        // times both fee factors. Price impact in distinct pools can only
        // reduce it. Floor the sqrt of the inverse fee factor in Q64 so even
        // borderline profitable routes still get exact quotes.
        uint256 threshold = outIndex == 1 || backIndex == 1
            ? 18452280126903975945  // sqrt(10^12 / (999500 * 999900)) * 2^64
            : 18455972059739421326; // sqrt(10^12 / (999500 * 999500)) * 2^64
        return (spots[outIndex] << 64) <= spots[backIndex] * threshold;
    }

    function _quote(Swap memory swap) private returns (uint256) {
        (bool ok, bytes memory data) = swap.quoter.call(abi.encodeWithSelector(
            QUOTE_EXACT_INPUT_SINGLE,
            swap.tokenIn,
            swap.tokenOut,
            swap.amountIn,
            swap.fee,
            uint160(0)
        ));
        return ok && data.length >= 32 ? abi.decode(data, (uint256)) : 0;
    }
}
