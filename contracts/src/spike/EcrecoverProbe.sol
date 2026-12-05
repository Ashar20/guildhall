// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Spike: does the ecrecover precompile work on Tachi? (scripts/spike/tachi.ts)
contract EcrecoverProbe {
    function recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) external pure returns (address) {
        return ecrecover(digest, v, r, s);
    }
}
