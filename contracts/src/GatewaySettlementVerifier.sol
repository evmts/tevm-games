// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Sp1SettlementVerifier} from "./Sp1SettlementVerifier.sol";

interface ISP1Routes {
    function routes(bytes4 selector) external view returns (address verifier, bool frozen);
}

/// @notice Base production adapter. A frozen, missing or codeless SP1 route disables paid
/// ZK games, including a second player joining a lobby opened before the freeze.
contract GatewaySettlementVerifier is Sp1SettlementVerifier {
    error WrongProofRoute();

    bytes4 public immutable selector;

    constructor(address gateway, bytes32 guestKey, bytes4 selector_) Sp1SettlementVerifier(gateway, guestKey) {
        selector = selector_;
    }

    function configured() public view override returns (bool) {
        if (!super.configured() || selector == bytes4(0)) return false;
        try ISP1Routes(sp1Verifier).routes(selector) returns (address verifier, bool frozen) {
            return !frozen && verifier.code.length != 0;
        } catch {
            return false;
        }
    }

    function verify(
        bytes32 openingHash, bytes32 stream, uint64 count, bytes32 stateHash, uint8 result, bytes calldata proof
    ) public view override returns (bool) {
        if (proof.length < 4 || bytes4(proof[:4]) != selector) revert WrongProofRoute();
        return super.verify(openingHash, stream, count, stateHash, result, proof);
    }
}
