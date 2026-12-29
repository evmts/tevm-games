// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Harness, Vm} from "./Harness.sol";
import {GameLobby} from "../src/GameLobby.sol";
import {WasmGame} from "../src/WasmGame.sol";
import {Sp1SettlementVerifier} from "../src/Sp1SettlementVerifier.sol";
import {MockSp1Verifier} from "./GameLobby.t.sol";

/// @dev Stateful fuzz handler driving valid and adversarial GameLobby flows while tracking ghost accounting.
contract GameLobbyHandler {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    bytes32 internal constant VKEY = keccak256("invariant-guest-vkey");
    bytes32 internal constant SETTINGS = keccak256("invariant-settings-v1");

    GameLobby public immutable lobby;
    WasmGame public immutable rules;
    MockSp1Verifier public immutable sp1;
    Sp1SettlementVerifier public immutable adapter;
    address public immutable hub;
    address public immutable payoutRecipient;

    address[] public players;
    uint256[] public gameIds;

    uint256 public ghostDeposited;
    uint256 public ghostWithdrawn;
    uint256 public ghostSettledFees;
    uint256 public ghostRefundedFees;
    uint256 public ghostSettledGames;
    uint256 public ghostRefundedGames;

    mapping(uint256 => GameLobby.Status) public recordedTerminalStatus;

    constructor(
        GameLobby lobby_,
        WasmGame rules_,
        MockSp1Verifier sp1_,
        Sp1SettlementVerifier adapter_,
        address hub_,
        address payoutRecipient_,
        address[] memory players_
    ) {
        lobby = lobby_;
        rules = rules_;
        sp1 = sp1_;
        adapter = adapter_;
        hub = hub_;
        payoutRecipient = payoutRecipient_;
        for (uint256 i = 0; i < players_.length; i++) {
            players.push(players_[i]);
        }
    }

    function playerCount() external view returns (uint256) {
        return players.length;
    }

    function gameIdCount() external view returns (uint256) {
        return gameIds.length;
    }

    uint256 internal constant MAX_GAMES = 24;

    function createGame(uint256 actorSeed, bool useZk, uint8 seatSeed) external {
        if (gameIds.length >= MAX_GAMES) return;
        address player = players[actorSeed % players.length];
        GameLobby.Mode mode = useZk ? GameLobby.Mode.Zk : GameLobby.Mode.TrustMeBro;
        uint8 seat = seatSeed % 2;
        uint256 fee = lobby.quote(mode);

        vm.deal(player, player.balance + fee);
        vm.prank(player);
        uint256 id = lobby.create{value: fee}(address(rules), SETTINGS, mode, seat);

        gameIds.push(id);
        ghostDeposited += fee;
    }

    function joinGame(uint256 gameSeed, uint256 actorSeed) external {
        if (gameIds.length == 0) return;
        uint256 id = gameIds[gameSeed % gameIds.length];
        GameLobby.Game memory g = lobby.getGame(id);
        if (g.status != GameLobby.Status.Open) return;
        if (block.timestamp > g.joinDeadline) return;

        address seated = g.seats[0] == address(0) ? g.seats[1] : g.seats[0];
        address joiner = players[actorSeed % players.length];
        if (joiner == seated) {
            joiner = players[(actorSeed % players.length + 1) % players.length];
        }

        vm.deal(joiner, joiner.balance + g.feePerSeat);
        vm.prank(joiner);
        lobby.join{value: g.feePerSeat}(id);
        ghostDeposited += g.feePerSeat;
    }

    function refundUnfilled(uint256 gameSeed, uint256 callerSeed) external {
        if (gameIds.length == 0) return;
        uint256 id = gameIds[gameSeed % gameIds.length];
        GameLobby.Game memory g = lobby.getGame(id);
        if (g.status != GameLobby.Status.Open) return;

        address seated = g.seats[0] == address(0) ? g.seats[1] : g.seats[0];
        address caller = block.timestamp > g.joinDeadline ? players[callerSeed % players.length] : seated;

        vm.prank(caller);
        lobby.refundUnfilled(id);

        ghostRefundedFees += g.feePerSeat;
        ghostRefundedGames++;
        recordedTerminalStatus[id] = GameLobby.Status.Refunded;
    }

    function refundExpired(uint256 gameSeed, uint256 callerSeed) external {
        if (gameIds.length == 0) return;
        uint256 id = gameIds[gameSeed % gameIds.length];
        GameLobby.Game memory g = lobby.getGame(id);
        if (g.status != GameLobby.Status.Active) return;
        if (block.timestamp <= g.settleDeadline) return;

        address caller = players[callerSeed % players.length];
        vm.prank(caller);
        lobby.refundExpired(id);

        ghostRefundedFees += g.feePerSeat * 2;
        ghostRefundedGames++;
        recordedTerminalStatus[id] = GameLobby.Status.Refunded;
    }

    function settleGame(uint256 gameSeed, uint64 eventCountSeed, uint8 resultSeed, bytes32 streamSeed) external {
        if (gameIds.length == 0) return;
        uint256 id = gameIds[gameSeed % gameIds.length];
        GameLobby.Game memory g = lobby.getGame(id);
        if (g.status != GameLobby.Status.Active) return;
        if (block.timestamp > g.settleDeadline) return;

        uint64 eventCount = (eventCountSeed % 64) + 1;
        uint8 resultCode = (resultSeed % 3) + 1;
        bytes32 stream = streamSeed == bytes32(0) ? keccak256(abi.encode(id, eventCount)) : streamSeed;
        bytes memory finalState = abi.encodePacked(id, eventCount, resultCode);
        bytes32 stateHash = keccak256(finalState);

        GameLobby.Claim memory claim = GameLobby.Claim({
            eventStreamCommitment: stream,
            eventCount: eventCount,
            finalStateHash: stateHash,
            result: resultCode
        });

        bytes memory proof;
        if (g.mode == GameLobby.Mode.Zk) {
            proof = abi.encodePacked(bytes4(0x11223344), id, eventCount);
            bytes memory pubVals = adapter.publicValues(g.openingHash, stream, eventCount, stateHash, resultCode);
            sp1.accept(VKEY, pubVals, proof);
        }

        vm.prank(hub);
        lobby.settle(id, claim, finalState, proof);

        ghostSettledFees += g.feePerSeat * 2;
        ghostSettledGames++;
        recordedTerminalStatus[id] = GameLobby.Status.Settled;
    }

    function withdrawPlayer(uint256 actorSeed) external {
        address player = players[actorSeed % players.length];
        uint256 credit = lobby.credits(player);
        if (credit == 0) return;

        uint256 beforeBal = player.balance;
        vm.prank(player);
        lobby.withdraw();
        require(player.balance - beforeBal == credit, "player withdraw delta mismatch");
        ghostWithdrawn += credit;
    }

    function withdrawServiceFees(uint256 callerSeed) external {
        uint256 credit = lobby.credits(payoutRecipient);
        if (credit == 0) return;

        uint256 beforeBal = payoutRecipient.balance;
        address caller = players[callerSeed % players.length];
        vm.prank(caller);
        lobby.withdrawServiceFees();
        require(payoutRecipient.balance - beforeBal == credit, "service fee withdraw delta mismatch");
        ghostWithdrawn += credit;
    }

    function warpTime(uint32 deltaSeed) external {
        uint256 delta = (uint256(deltaSeed) % (2 days)) + 1;
        vm.warp(block.timestamp + delta);
    }
}

/// @notice Stateful invariant tests proving ETH solvency, credit accounting, escrow conservation,
/// and terminal state-machine integrity of GameLobby across arbitrary operation sequences.
contract GameLobbyInvariantTest is Harness {
    bytes32 internal constant VKEY = keccak256("invariant-guest-vkey");
    uint256 internal constant FEE_T = 0.0001 ether;
    uint256 internal constant FEE_Z = 0.001 ether;
    uint64 internal constant JOIN_WINDOW = 1 hours;
    uint64 internal constant SETTLE_WINDOW = 1 days;

    GameLobby internal lobby;
    WasmGame internal rules;
    MockSp1Verifier internal sp1;
    Sp1SettlementVerifier internal adapter;
    GameLobbyHandler internal handler;

    address internal hub = actor("inv-hub");
    address internal payoutRecipient = actor("inv-payout");
    address[] internal _targets;

    function setUp() public {
        vm.chainId(8453);
        vm.warp(1_700_000_000);

        rules = new WasmGame(hex"0061736d01000000", keccak256("init-state"));
        sp1 = new MockSp1Verifier();
        adapter = new Sp1SettlementVerifier(address(sp1), VKEY);
        lobby = new GameLobby(
            GameLobby.Config({
                hub: hub,
                payoutRecipient: payoutRecipient,
                zkVerifier: address(adapter),
                feeTrustMeBro: FEE_T,
                feeZk: FEE_Z,
                joinWindow: JOIN_WINDOW,
                settleWindow: SETTLE_WINDOW
            })
        );

        address[] memory players = new address[](4);
        players[0] = actor("inv-alice");
        players[1] = actor("inv-bob");
        players[2] = actor("inv-carol");
        players[3] = actor("inv-dave");

        handler = new GameLobbyHandler(lobby, rules, sp1, adapter, hub, payoutRecipient, players);
        _targets.push(address(handler));
    }

    struct FuzzSelector {
        address addr;
        bytes4[] selectors;
    }

    struct FuzzArtifactSelector {
        string artifact;
        bytes4[] selectors;
    }

    struct FuzzInterface {
        address addr;
        string[] artifacts;
    }

    function targetContracts() public view returns (address[] memory) {
        return _targets;
    }

    function excludeContracts() public pure returns (address[] memory) {
        return new address[](0);
    }

    function targetArtifacts() public pure returns (string[] memory) {
        return new string[](0);
    }

    function excludeArtifacts() public pure returns (string[] memory) {
        return new string[](0);
    }

    function targetSelectors() public pure returns (FuzzSelector[] memory) {
        return new FuzzSelector[](0);
    }

    function excludeSelectors() public pure returns (FuzzSelector[] memory) {
        return new FuzzSelector[](0);
    }

    function targetArtifactSelectors() public pure returns (FuzzArtifactSelector[] memory) {
        return new FuzzArtifactSelector[](0);
    }

    function targetSenders() public pure returns (address[] memory) {
        return new address[](0);
    }

    function excludeSenders() public pure returns (address[] memory) {
        return new address[](0);
    }

    function targetInterfaces() public pure returns (FuzzInterface[] memory) {
        return new FuzzInterface[](0);
    }

    /// @notice Fuzz WasmGame round-trip across arbitrary module sizes (single and dual chunk).
    function testFuzz_WasmGameRoundTrip(bytes memory payload, bytes32 initHash) public {
        if (payload.length == 0 || payload.length > 25000 || initHash == bytes32(0)) return;
        WasmGame published = new WasmGame(payload, initHash);
        eq(published.size(), payload.length, "size mismatch");
        ok(published.moduleHash() == keccak256(payload), "moduleHash mismatch");
        ok(published.initialStateHash() == initHash, "initialStateHash mismatch");
        eqBytes(published.wasm(), payload, "wasm() round-trip mismatch");
    }

    /// @notice Contract ETH balance always equals active/open escrow plus withdrawable credits.
    function invariant_EthSolvencyAndConservation() public view {
        uint256 balance = address(lobby).balance;
        uint256 escrowed = lobby.escrowed();
        uint256 totalCredits = lobby.totalCredits();

        eq(balance, escrowed + totalCredits, "ETH balance != escrowed + totalCredits");
        eq(handler.ghostDeposited(), balance + handler.ghostWithdrawn(), "deposited != balance + withdrawn");
        eq(
            handler.ghostDeposited(),
            escrowed + handler.ghostSettledFees() + handler.ghostRefundedFees(),
            "deposited != escrowed + settled + refunded"
        );
    }

    /// @notice Sum of individual credits equals totalCredits; hub never accrues credits.
    function invariant_CreditsPartitionAndHubIsolation() public view {
        uint256 sum = lobby.credits(payoutRecipient);
        uint256 count = handler.playerCount();
        for (uint256 i = 0; i < count; i++) {
            sum += lobby.credits(handler.players(i));
        }
        eq(sum, lobby.totalCredits(), "sum(credits) != totalCredits");
        eq(lobby.credits(hub), 0, "hub must never accrue credits");
        eq(lobby.credits(address(this)), 0, "deployer must never accrue credits");
    }

    /// @notice Escrowed sum and per-game state invariants match every game in 1..gameCount.
    function invariant_EscrowAndStateMachineIntegrity() public view {
        uint256 count = lobby.gameCount();
        eq(count, handler.gameIdCount(), "gameCount != tracked gameIds");

        uint256 computedEscrow = 0;
        uint256 settledCount = 0;
        uint256 refundedCount = 0;

        for (uint256 id = 1; id <= count; id++) {
            GameLobby.Game memory g = lobby.getGame(id);
            GameLobby.Status recorded = handler.recordedTerminalStatus(id);

            if (g.status == GameLobby.Status.Open) {
                ok(recorded == GameLobby.Status.None, "Open game previously terminal");
                ok((g.seats[0] == address(0)) != (g.seats[1] == address(0)), "Open game must have exactly one seat");
                ok(g.openingHash == bytes32(0), "Open game must have zero openingHash");
                computedEscrow += g.feePerSeat;
            } else if (g.status == GameLobby.Status.Active) {
                ok(recorded == GameLobby.Status.None, "Active game previously terminal");
                ok(g.seats[0] != address(0) && g.seats[1] != address(0), "Active game must have both seats");
                ok(g.seats[0] != g.seats[1], "Active game seats must be distinct");
                ok(g.openingHash != bytes32(0), "Active game must have non-zero openingHash");
                computedEscrow += g.feePerSeat * 2;
            } else if (g.status == GameLobby.Status.Settled) {
                ok(recorded == GameLobby.Status.Settled, "Settled terminal mismatch");
                GameLobby.Settlement memory s = lobby.getSettlement(id);
                ok(s.result >= 1 && s.result <= 3, "Settled result must be terminal 1..3");
                ok(s.eventCount > 0, "Settled eventCount must be positive");
                ok(s.settlementDigest != bytes32(0), "Settled digest must be non-zero");
                settledCount++;
            } else if (g.status == GameLobby.Status.Refunded) {
                ok(recorded == GameLobby.Status.Refunded, "Refunded terminal mismatch");
                GameLobby.Settlement memory s = lobby.getSettlement(id);
                ok(s.settlementDigest == bytes32(0), "Refunded game must have no settlement");
                refundedCount++;
            } else {
                ok(false, "Invalid game status");
            }
        }

        eq(computedEscrow, lobby.escrowed(), "recomputed escrow != lobby.escrowed()");
        eq(settledCount, handler.ghostSettledGames(), "settled count mismatch");
        eq(refundedCount, handler.ghostRefundedGames(), "refunded count mismatch");
    }
}
