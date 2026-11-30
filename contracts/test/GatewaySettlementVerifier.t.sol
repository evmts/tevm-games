// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Harness} from "./Harness.sol";
import {GatewaySettlementVerifier} from "../src/GatewaySettlementVerifier.sol";
import {GameLobby} from "../src/GameLobby.sol";
import {WasmGame} from "../src/WasmGame.sol";

/// Fault injection for a governor freezing a route after a player's first payment.
contract FreezableRoutes {
    bool public frozen;
    function freeze() external { frozen = true; }
    function routes(bytes4 selector) external view returns (address verifier, bool) {
        return (selector == 0xa4594c59 ? address(this) : address(0), frozen);
    }
}

contract GatewaySettlementVerifierTest is Harness {
    function test_FrozenRouteBlocksNewFeesAndPreservesTheFirstSeatsRefund() public {
        vm.chainId(8453);
        FreezableRoutes gateway = new FreezableRoutes();
        GatewaySettlementVerifier verifier = new GatewaySettlementVerifier(address(gateway),bytes32(uint256(1)),0xa4594c59);
        ok(verifier.configured(),"active before freeze");
        vm.expectRevert(GatewaySettlementVerifier.WrongProofRoute.selector);
        verifier.verify(bytes32(0),bytes32(0),1,bytes32(0),1,hex"ffffffff");
        vm.expectRevert(GatewaySettlementVerifier.WrongProofRoute.selector);
        verifier.verify(bytes32(0),bytes32(0),1,bytes32(0),1,hex"01");
        GameLobby lobby = new GameLobby(GameLobby.Config(actor("hub"),actor("recipient"),address(verifier),1,2,60,60));
        WasmGame rules = new WasmGame(hex"0061736d",keccak256(hex"01"));
        address first = actor("first");
        address second = actor("second");
        vm.deal(first,2);
        vm.deal(second,2);
        vm.prank(first);
        uint256 id = lobby.create{value:2}(address(rules),bytes32(0),GameLobby.Mode.Zk,0);
        gateway.freeze();
        ok(!verifier.configured(),"frozen");
        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(second);
        lobby.join{value:2}(id);
        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(second);
        lobby.create{value:2}(address(rules),bytes32(0),GameLobby.Mode.Zk,0);
        vm.prank(first);
        lobby.refundUnfilled(id);
        vm.prank(first);
        lobby.withdraw();
        eq(first.balance,2,"first seat refunded");
        eq(second.balance,2,"second seat was never charged");
    }
}
