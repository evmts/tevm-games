// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Lobby-facing ZK verifier adapter. An adapter wraps one concrete external proof
/// system. It must fail closed: revert or return false for anything it cannot prove.
interface ISettlementVerifier {
    /// @return True only when the adapter has a deployed external verifier and a program key.
    function configured() external view returns (bool);

    /// @notice Verifies that `eventCount` seat-signed events, committed to by
    /// `eventStreamCommitment`, replay through the WASM module pinned in `openingHash` from the
    /// pinned initial state to a state whose hash is `finalStateHash` with outcome `result`.
    function verify(
        bytes32 openingHash,
        bytes32 eventStreamCommitment,
        uint64 eventCount,
        bytes32 finalStateHash,
        uint8 result,
        bytes calldata proof
    ) external view returns (bool);
}
