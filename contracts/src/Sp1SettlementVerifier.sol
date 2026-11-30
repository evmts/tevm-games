// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISettlementVerifier} from "./ISettlementVerifier.sol";

/// @notice The on-chain SP1 verifier (or verifier gateway) interface. It reverts on an invalid
/// proof and returns nothing on a valid one.
interface ISP1Verifier {
    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view;
}

/// @notice Adapter from the lobby's settlement statement to an external SP1 verifier.
/// Both constructor arguments are immutable. Deploying with a zero or code-less verifier, or a
/// zero program key, yields an adapter that is permanently unconfigured and rejects everything.
contract Sp1SettlementVerifier is ISettlementVerifier {
    error VerifierUnconfigured();
    error EmptyProof();

    address public immutable sp1Verifier;
    /// @notice Verification key of the guest program that replays the pinned WASM module in wasmi
    /// over the signed event stream and commits `publicValues(...)`.
    bytes32 public immutable programVKey;

    constructor(address sp1Verifier_, bytes32 programVKey_) {
        sp1Verifier = sp1Verifier_;
        programVKey = programVKey_;
    }

    function configured() public view virtual returns (bool) {
        return sp1Verifier != address(0) && sp1Verifier.code.length != 0 && programVKey != bytes32(0);
    }

    /// @notice The exact public-values bytes the guest program must commit.
    function publicValues(
        bytes32 openingHash,
        bytes32 eventStreamCommitment,
        uint64 eventCount,
        bytes32 finalStateHash,
        uint8 result
    ) public pure returns (bytes memory) {
        return abi.encode(openingHash, eventStreamCommitment, eventCount, finalStateHash, result);
    }

    function verify(
        bytes32 openingHash,
        bytes32 eventStreamCommitment,
        uint64 eventCount,
        bytes32 finalStateHash,
        uint8 result,
        bytes calldata proof
    ) public view virtual returns (bool) {
        if (!configured()) revert VerifierUnconfigured();
        if (proof.length == 0) revert EmptyProof();
        ISP1Verifier(sp1Verifier).verifyProof(
            programVKey, publicValues(openingHash, eventStreamCommitment, eventCount, finalStateHash, result), proof
        );
        return true;
    }
}
