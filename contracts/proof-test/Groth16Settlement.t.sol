// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {GameLobby} from "../src/GameLobby.sol";
import {WasmGame} from "../src/WasmGame.sol";
import {GatewaySettlementVerifier} from "../src/GatewaySettlementVerifier.sol";
import {Sp1SettlementVerifier} from "../src/Sp1SettlementVerifier.sol";
import {SP1Verifier} from "./sp1/v6.1.0/SP1VerifierGroth16.sol";

interface ProofInput {
    function envAddress(string calldata name) external view returns (address);
    function envBytes(string calldata name) external view returns (bytes memory);
    function envBytes32(string calldata name) external view returns (bytes32);
    function chainId(uint256 id) external;
    function warp(uint256 time) external;
    function deal(address who, uint256 amount) external;
    function prank(address who) external;
    function cloneAccount(address source, address target) external;
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
}

contract Groth16SettlementTest {
    ProofInput private constant vm = ProofInput(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    function settlementVerifier(bytes32 program) private returns (Sp1SettlementVerifier) {
        address gateway = vm.envAddress("ARCADE_TEST_GATEWAY");
        if (gateway != address(0)) {
            require(block.chainid == 8453 && gateway.code.length > 0, "missing Base gateway");
            return new GatewaySettlementVerifier(gateway, program, 0x4388a21c);
        }
        return new Sp1SettlementVerifier(address(new SP1Verifier()), program);
    }

    struct Claim {
        bytes32 opening;
        bytes32 head;
        uint64 count;
        bytes32 state;
        uint8 result;
    }

    function test_RealProofVerifiesAndRejectsChangedFinalStateAndProgram() public {
        bytes memory proof = vm.envBytes("ARCADE_TEST_GROTH16_PROOF");
        bytes memory committed = vm.envBytes("ARCADE_TEST_GROTH16_PUBLIC");
        bytes32 program = vm.envBytes32("ARCADE_TEST_GROTH16_VKEY");
        require(committed.length == 160 && proof.length == 356 && program != 0, "invalid SP1 fixture");
        Claim memory c = abi.decode(committed, (Claim));
        require(c.count > 0 && c.result >= 1 && c.result <= 3, "expected a terminal game");

        Sp1SettlementVerifier verifier = settlementVerifier(program);
        require(keccak256(verifier.publicValues(c.opening, c.head, c.count, c.state, c.result)) == keccak256(committed));
        require(verifier.verify(c.opening, c.head, c.count, c.state, c.result, proof));

        vm.expectRevert();
        verifier.verify(c.opening, c.head, c.count, bytes32(uint256(c.state) ^ 1), c.result, proof);

        Sp1SettlementVerifier otherProgram = settlementVerifier(bytes32(uint256(program) ^ 1));
        vm.expectRevert();
        otherProgram.verify(c.opening, c.head, c.count, c.state, c.result, proof);
    }

    address private constant RULES = 0x3333333333333333333333333333333333333333;
    address private constant ADAPTER = 0x5555555555555555555555555555555555555555;
    address private constant PAYOUT = 0x6666666666666666666666666666666666666666;
    address private constant HUB = 0x4444444444444444444444444444444444444444;
    address private constant FIRST = 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf;
    address private constant SECOND = 0x2222222222222222222222222222222222222222;
    GameLobby private constant lobby = GameLobby(0x1111111111111111111111111111111111111111);

    function testSettlesSignedTakeawayAndPaysTheRecipient() external {
        vm.chainId(8453);
        vm.warp(100);
        Claim memory c = abi.decode(vm.envBytes("ARCADE_TEST_GROTH16_PUBLIC"), (Claim));
        vm.cloneAccount(address(new WasmGame(vm.envBytes("ARCADE_TEST_GAME_MODULE"), keccak256(hex"0100"))), RULES);
        vm.cloneAccount(address(settlementVerifier(vm.envBytes32("ARCADE_TEST_GROTH16_VKEY"))), ADAPTER);
        vm.cloneAccount(address(new GameLobby(GameLobby.Config(HUB, PAYOUT, ADAPTER, 1, 10, 600, 3600))), address(lobby));
        vm.deal(FIRST, 10);
        vm.deal(SECOND, 10);
        vm.prank(FIRST);
        uint256 matchId = lobby.create{value: 10}(RULES, bytes32(0), GameLobby.Mode.Zk, 0);
        vm.prank(SECOND);
        lobby.join{value: 10}(matchId);
        require(lobby.getGame(matchId).openingHash == c.opening, "opening mismatch");
        GameLobby.Claim memory claim = GameLobby.Claim(
            c.head, c.count, c.state, c.result
        );
        bytes memory proof = vm.envBytes("ARCADE_TEST_GROTH16_PROOF");
        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(FIRST);
        lobby.settle(matchId, claim, hex"0001", proof);
        vm.prank(HUB);
        lobby.settle(matchId, claim, hex"0001", proof);
        require(lobby.getGame(matchId).status == GameLobby.Status.Settled, "unsettled");
        require(lobby.escrowed() == 0 && lobby.credits(PAYOUT) == 20 && lobby.credits(HUB) == 0, "fee mismatch");
        uint256 startingBalance = PAYOUT.balance;
        vm.prank(HUB);
        lobby.withdrawServiceFees();
        require(PAYOUT.balance == startingBalance + 20 && lobby.credits(PAYOUT) == 0, "unpaid");
    }
}
