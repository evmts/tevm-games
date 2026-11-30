// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Harness} from "./Harness.sol";
import {GameLobby} from "../src/GameLobby.sol";
import {WasmGame} from "../src/WasmGame.sol";
import {ISP1Verifier, Sp1SettlementVerifier} from "../src/Sp1SettlementVerifier.sol";

/// @dev A publication that serves one module and claims the hash of another.
contract LyingGame {
    bytes internal _module;
    bytes32 public immutable moduleHash;
    bytes32 public immutable initialStateHash;

    constructor(bytes memory module, bytes32 claimedHash, bytes32 initialStateHash_) {
        _module = module;
        moduleHash = claimedHash;
        initialStateHash = initialStateHash_;
    }

    function wasm() external view returns (bytes memory) {
        return _module;
    }
}

/// @dev A publication that serves `size` zero bytes.
contract SizedGame {
    uint256 internal immutable _size;
    bytes32 public constant initialStateHash = keccak256("initial");

    constructor(uint256 size) {
        _size = size;
    }

    function wasm() external view returns (bytes memory) {
        return new bytes(_size);
    }
}

/// @dev Stands in for the deployed SP1 verifier: reverts unless the exact
/// (vkey, public values, proof) triple was registered as valid.
contract MockSp1Verifier is ISP1Verifier {
    error InvalidSp1Proof();

    mapping(bytes32 => bool) public accepted;

    function accept(bytes32 vkey, bytes calldata publicValues, bytes calldata proof) external {
        accepted[keccak256(abi.encode(vkey, publicValues, proof))] = true;
    }

    function verifyProof(bytes32 vkey, bytes calldata publicValues, bytes calldata proof) external view {
        if (!accepted[keccak256(abi.encode(vkey, publicValues, proof))]) revert InvalidSp1Proof();
    }
}

/// @dev A seat that tries to re-enter `withdraw` while being paid.
contract ReentrantSeat {
    GameLobby internal immutable lobby;
    uint256 public attempts;
    uint256 public reentries;

    constructor(GameLobby lobby_) {
        lobby = lobby_;
    }

    function join(uint256 id) external payable {
        lobby.join{value: msg.value}(id);
    }

    function withdraw() external {
        lobby.withdraw();
    }

    receive() external payable {
        attempts++;
        try lobby.withdraw() {
            reentries++;
        } catch {}
    }
}

/// @dev A seat that refuses ETH.
contract RejectingSeat {
    GameLobby internal immutable lobby;

    constructor(GameLobby lobby_) {
        lobby = lobby_;
    }

    function join(uint256 id) external payable {
        lobby.join{value: msg.value}(id);
    }

    function withdraw() external {
        lobby.withdraw();
    }

    receive() external payable {
        revert("no thanks");
    }
}

contract GameLobbyTest is Harness {
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    bytes32 internal constant VKEY = keccak256("replay-guest-vkey");
    bytes32 internal constant SETTINGS = keccak256("settings-v1");
    uint256 internal constant FEE_T = 0.0001 ether;
    uint256 internal constant FEE_Z = 0.001 ether;
    uint64 internal constant JOIN_WINDOW = 1 hours;
    uint64 internal constant SETTLE_WINDOW = 1 days;

    GameLobby.Mode internal constant TRUST = GameLobby.Mode.TrustMeBro;
    GameLobby.Mode internal constant ZK = GameLobby.Mode.Zk;

    address internal hub = actor("hub");
    address internal recipient = actor("payout");
    address internal alice = actor("alice");
    address internal bob = actor("bob");
    address internal carol = actor("carol");

    // The lobby stores and hashes module bytes. It never runs them, so any distinct bytes with
    // a WASM header stand in for the Zig-built modules here. Real modules run in the wasmi
    // hosts and in test/multiplayer.test.mjs.
    bytes internal constant LINES_WASM = hex"0061736d01000000004c696e6573";
    bytes internal constant TAKEAWAY_WASM = hex"0061736d0100000000546b617761";
    /// @dev Lines opens on nine empty cells. Takeaway opens on [13, 0].
    bytes internal constant LINES_INITIAL = hex"000000000000000000";
    bytes internal constant TAKEAWAY_INITIAL = hex"0d00";

    WasmGame internal lines;
    WasmGame internal takeaway;
    MockSp1Verifier internal sp1;
    Sp1SettlementVerifier internal adapter;
    GameLobby internal lobby;

    function setUp() public {
        vm.chainId(8453);
        lines = new WasmGame(LINES_WASM, keccak256(LINES_INITIAL));
        takeaway = new WasmGame(TAKEAWAY_WASM, keccak256(TAKEAWAY_INITIAL));
        sp1 = new MockSp1Verifier();
        adapter = new Sp1SettlementVerifier(address(sp1), VKEY);
        lobby = new GameLobby(_cfg());
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.deal(carol, 10 ether);
    }

    // ---------------------------------------------------------------- helpers

    function _cfg() internal view returns (GameLobby.Config memory) {
        return GameLobby.Config({
            hub: hub,
            payoutRecipient: recipient,
            zkVerifier: address(adapter),
            feeTrustMeBro: FEE_T,
            feeZk: FEE_Z,
            joinWindow: JOIN_WINDOW,
            settleWindow: SETTLE_WINDOW
        });
    }

    function _fee(GameLobby.Mode mode) internal pure returns (uint256) {
        if (mode == TRUST) return FEE_T;
        return FEE_Z;
    }

    /// @dev alice takes seat 0, bob takes seat 1, on Takeaway.
    function _openOn(GameLobby target, GameLobby.Mode mode) internal returns (uint256 id) {
        uint256 fee = _fee(mode);
        vm.prank(alice);
        id = target.create{value: fee}(address(takeaway), SETTINGS, mode, 0);
        vm.prank(bob);
        target.join{value: fee}(id);
    }

    function _open(GameLobby.Mode mode) internal returns (uint256) {
        return _openOn(lobby, mode);
    }

    /// @dev The claim of a full Takeaway game: seat 0 takes the last item on event 7, leaving
    /// the state [0, 1] and result 1. The hash chain stands in for the client's event stream
    /// commitment. Nothing on-chain replays these moves.
    function _playTakeaway() internal pure returns (bytes memory state, GameLobby.Claim memory claim) {
        bytes memory moves = hex"01030103010301";
        bytes32 commitment = keccak256("stream-genesis");
        for (uint256 i = 0; i < moves.length; i++) {
            commitment = keccak256(abi.encode(commitment, uint8(i % 2), moves[i]));
        }
        state = hex"0001";
        claim = GameLobby.Claim({
            eventStreamCommitment: commitment,
            eventCount: uint64(moves.length),
            finalStateHash: keccak256(state),
            result: 1
        });
    }

    /// @dev Registers `proof` with the mock SP1 verifier as valid for game `id` and `claim`.
    function _prove(uint256 id, GameLobby.Claim memory claim, bytes memory proof) internal {
        bytes32 opening = lobby.getGame(id).openingHash;
        bytes memory values = adapter.publicValues(
            opening, claim.eventStreamCommitment, claim.eventCount, claim.finalStateHash, claim.result
        );
        sp1.accept(VKEY, values, proof);
    }

    function _warpPast(uint64 deadline) internal {
        vm.warp(uint256(deadline) + 1);
    }

    function _solvent() internal view {
        eq(address(lobby).balance, lobby.escrowed() + lobby.totalCredits(), "balance == escrow + credits");
    }

    // ------------------------------------------------------------ deployment

    function test_Constructor_PinsConfig() public view {
        eq(lobby.deployChainId(), 8453, "chain");
        eqAddr(lobby.hub(), hub, "hub");
        eqAddr(lobby.zkVerifier(), address(adapter), "verifier");
        eq(lobby.joinWindow(), JOIN_WINDOW, "join window");
        eq(lobby.settleWindow(), SETTLE_WINDOW, "settle window");
    }

    function test_Constructor_AcceptsBaseSepolia() public {
        GameLobby.Config memory c = _cfg();
        vm.chainId(84532);
        GameLobby sepolia = new GameLobby(c);
        eq(sepolia.deployChainId(), 84532, "chain");
    }

    function test_Constructor_RejectsNonBaseChain() public {
        GameLobby.Config memory c = _cfg();
        vm.chainId(1);
        vm.expectRevert(GameLobby.NotBase.selector);
        new GameLobby(c);
    }

    function test_Constructor_RejectsTrustFeeEqualToZkFee() public {
        GameLobby.Config memory c = _cfg();
        c.feeTrustMeBro = c.feeZk;
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
    }

    function test_Constructor_RejectsZeroHubOrWindows() public {
        GameLobby.Config memory c = _cfg();
        c.hub = address(0);
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);


        c = _cfg();
        c.joinWindow = 0;
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);

        c = _cfg();
        c.settleWindow = 0;
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
    }

    function test_Constructor_RejectsCodelessVerifier() public {
        GameLobby.Config memory c = _cfg();
        c.zkVerifier = actor("not-a-contract");
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
    }

    function test_Quote_IsDistinctPerMode() public view {
        eq(lobby.quote(TRUST), FEE_T, "trust");
        eq(lobby.quote(ZK), FEE_Z, "zk");
        ok(lobby.quote(TRUST) != lobby.quote(ZK), "trust fee differs from zk fee");
    }

    function test_RejectsPlainEth() public {
        vm.deal(address(this), 1 ether);
        (bool sent,) = address(lobby).call{value: 1}("");
        ok(!sent, "no receive function");
    }

    // ----------------------------------------------------------------- create

    function test_Create_PinsRulesSettingsModeFeeAndSeat() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_Z}(address(lines), SETTINGS, ZK, 1);

        GameLobby.Game memory g = lobby.getGame(id);
        eq(id, 1, "id");
        eqAddr(g.rules, address(lines), "rules");
        ok(g.rulesCodeHash == keccak256(LINES_WASM), "module hash");
        ok(g.rulesCodeHash != address(lines).codehash, "identity is the module, not the publication contract");
        ok(g.initialStateHash == keccak256(new bytes(9)), "initial state hash");
        ok(g.settingsHash == SETTINGS, "settings");
        ok(g.mode == ZK, "mode");
        ok(g.status == GameLobby.Status.Open, "status");
        eqAddr(g.verifier, address(adapter), "verifier");
        eq(g.feePerSeat, FEE_Z, "fee");
        eqAddr(g.seats[0], address(0), "seat 0 empty");
        eqAddr(g.seats[1], alice, "seat 1");
        eq(g.joinDeadline, block.timestamp + JOIN_WINDOW, "join deadline");
        ok(g.openingHash == bytes32(0), "not opened");
        eq(lobby.escrowed(), FEE_Z, "escrow");
        _solvent();
    }

    function test_Create_NonZkModesPinNoVerifier() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        eqAddr(lobby.getGame(id).verifier, address(0), "no verifier");
    }

    function test_Create_RejectsUnderAndOverPayment() public {
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T - 1}(address(takeaway), SETTINGS, TRUST, 0);

        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T + 1}(address(takeaway), SETTINGS, TRUST, 0);
    }

    function test_Create_RejectsAnotherModesFee() public {
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(address(takeaway), SETTINGS, ZK, 0);
    }

    function testFuzz_Create_AcceptsOnlyExactFee(uint256 value) public {
        value = value % 1 ether;
        if (value == FEE_T) return;
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(alice);
        lobby.create{value: value}(address(takeaway), SETTINGS, TRUST, 0);
    }

    function test_Create_RejectsBadSeat() public {
        vm.expectRevert(GameLobby.BadSeat.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 2);
    }

    function test_Create_RejectsRulesWithoutCode() public {
        address nothing = actor("no-rules");
        vm.expectRevert(GameLobby.RulesNotDeployed.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(nothing, SETTINGS, TRUST, 0);
    }

    function test_Create_RejectsContractThatPublishesNoModule() public {
        // The SP1 mock is a contract without wasm().
        vm.expectRevert(GameLobby.BadRules.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(address(sp1), SETTINGS, TRUST, 0);
        eq(lobby.gameCount(), 0, "no game");
        eq(address(lobby).balance, 0, "no fee kept");
    }

    function test_Create_RejectsEmptyAndOversizedModules() public {
        address empty = address(new SizedGame(0));
        vm.expectRevert(GameLobby.BadRules.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(empty, SETTINGS, TRUST, 0);

        address oversized = address(new SizedGame(65537));
        vm.expectRevert(GameLobby.BadRules.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(oversized, SETTINGS, TRUST, 0);

        address largest = address(new SizedGame(65536));
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(largest, SETTINGS, TRUST, 0);
        ok(lobby.getGame(id).rulesCodeHash == keccak256(new bytes(65536)), "largest module pinned");
    }

    function test_Create_RejectsZeroInitialStateHash() public {
        address rules = address(new LyingGame(LINES_WASM, keccak256(LINES_WASM), bytes32(0)));
        vm.expectRevert(GameLobby.BadRules.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(rules, SETTINGS, TRUST, 0);
    }

    function test_Create_HashesServedBytesNotTheClaimedHash() public {
        // The publication serves the Takeaway module and claims to be Lines.
        LyingGame liar = new LyingGame(TAKEAWAY_WASM, keccak256(LINES_WASM), keccak256(TAKEAWAY_INITIAL));
        ok(liar.moduleHash() == keccak256(LINES_WASM), "claims Lines");

        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(liar), SETTINGS, TRUST, 0);
        GameLobby.Game memory g = lobby.getGame(id);
        ok(g.rulesCodeHash == keccak256(TAKEAWAY_WASM), "pinned the served bytes");
        ok(g.rulesCodeHash != liar.moduleHash(), "ignored the claimed hash");
    }

    function test_Create_SameModuleAtTwoAddressesPinsOneIdentity() public {
        WasmGame again = new WasmGame(LINES_WASM, keccak256(LINES_INITIAL));
        vm.prank(alice);
        uint256 a = lobby.create{value: FEE_T}(address(lines), SETTINGS, TRUST, 0);
        vm.prank(alice);
        uint256 b = lobby.create{value: FEE_T}(address(again), SETTINGS, TRUST, 0);
        ok(lobby.getGame(a).rulesCodeHash == lobby.getGame(b).rulesCodeHash, "one module hash");
        ok(lobby.getGame(a).rules != lobby.getGame(b).rules, "two publications");
    }

    function test_Create_RejectsOnWrongChain() public {
        vm.chainId(1);
        vm.expectRevert(GameLobby.WrongChain.selector);
        vm.prank(alice);
        lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
    }

    function test_Create_ZkFailsClosedWithoutVerifier() public {
        GameLobby.Config memory c = _cfg();
        c.zkVerifier = address(0);
        GameLobby noZk = new GameLobby(c);

        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(alice);
        noZk.create{value: FEE_Z}(address(takeaway), SETTINGS, ZK, 0);

        // The other modes still work on that deployment.
        vm.prank(alice);
        noZk.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
    }

    function test_Create_ZkFailsClosedWithUnconfiguredAdapter() public {
        GameLobby.Config memory c = _cfg();
        c.zkVerifier = address(new Sp1SettlementVerifier(address(0), VKEY));
        GameLobby noZk = new GameLobby(c);
        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(alice);
        noZk.create{value: FEE_Z}(address(takeaway), SETTINGS, ZK, 0);

        c.zkVerifier = address(new Sp1SettlementVerifier(address(sp1), bytes32(0)));
        noZk = new GameLobby(c);
        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(alice);
        noZk.create{value: FEE_Z}(address(takeaway), SETTINGS, ZK, 0);

        // A verifier contract that does not implement the adapter interface is also rejected.
        c.zkVerifier = address(takeaway);
        noZk = new GameLobby(c);
        vm.expectRevert(GameLobby.ZkUnconfigured.selector);
        vm.prank(alice);
        noZk.create{value: FEE_Z}(address(takeaway), SETTINGS, ZK, 0);
    }

    // ------------------------------------------------------------------- join

    function test_Join_OpensChannelAndBindsOpening() public {
        uint256 id = _open(TRUST);
        GameLobby.Game memory g = lobby.getGame(id);
        ok(g.status == GameLobby.Status.Active, "active");
        eqAddr(g.seats[0], alice, "seat 0");
        eqAddr(g.seats[1], bob, "seat 1");
        eq(g.openedAt, block.timestamp, "opened at");
        eq(g.settleDeadline, block.timestamp + SETTLE_WINDOW, "settle deadline");
        eq(lobby.escrowed(), 2 * FEE_T, "escrow");
        _solvent();

        // The opening hash is reproducible off-chain from pinned values only.
        bytes32 configHash = keccak256(
            abi.encode(g.rules, g.rulesCodeHash, g.initialStateHash, g.settingsHash, g.mode, g.verifier, g.feePerSeat)
        );
        bytes32 partiesHash = keccak256(abi.encode(hub, alice, bob, g.openedAt, g.settleDeadline));
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("TevmGames.WasmOpening.v1"), uint256(8453), address(lobby), id, configHash, partiesHash
            )
        );
        ok(g.openingHash == expected, "opening hash");
        ok(lobby.OPENING_TYPEHASH() == keccak256("TevmGames.WasmOpening.v1"), "opening type");
        ok(g.rulesCodeHash == keccak256(TAKEAWAY_WASM), "opening commits to the module bytes");
    }

    function test_Join_OpeningDiffersPerModule() public {
        // Same seats, block, settings and mode. Only the published module differs.
        vm.prank(alice);
        uint256 a = lobby.create{value: FEE_T}(address(lines), SETTINGS, TRUST, 0);
        vm.prank(alice);
        uint256 b = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        vm.prank(bob);
        lobby.join{value: FEE_T}(a);
        vm.prank(bob);
        lobby.join{value: FEE_T}(b);
        ok(lobby.getGame(a).openingHash != lobby.getGame(b).openingHash, "distinct openings");
    }

    function test_Join_FillsSeatZeroWhenCreatorTookSeatOne() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(lines), SETTINGS, TRUST, 1);
        vm.prank(bob);
        lobby.join{value: FEE_T}(id);
        GameLobby.Game memory g = lobby.getGame(id);
        eqAddr(g.seats[0], bob, "seat 0");
        eqAddr(g.seats[1], alice, "seat 1");
    }

    function test_Join_OpensOnlyOnce() public {
        uint256 id = _open(TRUST);
        bytes32 opening = lobby.getGame(id).openingHash;
        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(carol);
        lobby.join{value: FEE_T}(id);
        ok(lobby.getGame(id).openingHash == opening, "opening unchanged");
        eq(lobby.escrowed(), 2 * FEE_T, "escrow unchanged");
    }

    function test_Join_RejectsWrongFee() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(bob);
        lobby.join{value: FEE_T + 1}(id);
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(bob);
        lobby.join{value: FEE_T - 1}(id);
        vm.expectRevert(GameLobby.WrongFee.selector);
        vm.prank(bob);
        lobby.join(id);
    }

    function test_Join_RejectsSamePlayerInBothSeats() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        vm.expectRevert(GameLobby.AlreadySeated.selector);
        vm.prank(alice);
        lobby.join{value: FEE_T}(id);
    }

    function test_Join_RejectsUnknownGame() public {
        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(bob);
        lobby.join{value: FEE_T}(99);
    }

    function test_Join_RejectsAfterJoinDeadline() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        _warpPast(lobby.getGame(id).joinDeadline);
        vm.expectRevert(GameLobby.JoinWindowClosed.selector);
        vm.prank(bob);
        lobby.join{value: FEE_T}(id);
    }

    // -------------------------------------------------------- refund unfilled

    function test_RefundUnfilled_CreatorMayCancelAnyTime() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_Z}(address(takeaway), SETTINGS, ZK, 0);
        vm.prank(alice);
        lobby.refundUnfilled(id);

        ok(lobby.getGame(id).status == GameLobby.Status.Refunded, "refunded");
        eq(lobby.credits(alice), FEE_Z, "credit");
        eq(lobby.escrowed(), 0, "escrow");
        _solvent();

        uint256 beforeBalance = alice.balance;
        vm.prank(alice);
        lobby.withdraw();
        eq(alice.balance, beforeBalance + FEE_Z, "paid back in full");
        eq(address(lobby).balance, 0, "lobby empty");
    }

    function test_RefundUnfilled_StrangerMustWaitForDeadline() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 1);
        uint64 deadline = lobby.getGame(id).joinDeadline;

        vm.expectRevert(GameLobby.JoinWindowOpen.selector);
        vm.prank(carol);
        lobby.refundUnfilled(id);

        _warpPast(deadline);
        vm.prank(carol);
        lobby.refundUnfilled(id);
        eq(lobby.credits(alice), FEE_T, "credit goes to the seat that paid");
        eq(lobby.credits(carol), 0, "caller gets nothing");
        _solvent();
    }

    function test_RefundUnfilled_CannotRepeatOrJoinAfter() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        vm.prank(alice);
        lobby.refundUnfilled(id);

        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(alice);
        lobby.refundUnfilled(id);

        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(bob);
        lobby.join{value: FEE_T}(id);
        eq(lobby.credits(alice), FEE_T, "single credit");
    }

    function test_RefundUnfilled_RejectsOpenedGame() public {
        uint256 id = _open(TRUST);
        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(alice);
        lobby.refundUnfilled(id);
    }

    // ------------------------------------------------------ settle: TrustMeBro

    function test_Trust_HubSettlesAndPaysBothFeesToRecipient() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        eq(claim.result, 1, "seat 0 wins");
        bytes32 digest = lobby.settlementDigest(id, claim);

        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        ok(lobby.getGame(id).status == GameLobby.Status.Settled, "settled");
        GameLobby.Settlement memory s = lobby.getSettlement(id);
        ok(s.mode == TRUST, "recorded as TrustMeBro");
        eq(s.result, 1, "result");
        eq(s.eventCount, 7, "event count");
        ok(s.eventStreamCommitment == claim.eventStreamCommitment, "commitment");
        ok(s.finalStateHash == keccak256(state), "final state hash");
        ok(s.settlementDigest == digest, "digest");

        eq(lobby.credits(recipient), 2 * FEE_T, "service credit");
        eq(lobby.credits(alice), 0, "winner is paid nothing");
        eq(lobby.credits(bob), 0, "loser is paid nothing");
        eq(lobby.escrowed(), 0, "escrow");
        _solvent();

        vm.prank(hub);
        lobby.withdrawServiceFees();
        eq(recipient.balance, 2 * FEE_T, "recipient paid");
        eq(address(lobby).balance, 0, "lobby empty");
    }

    function test_DeployerCannotSettleOrCollectServiceFees() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.expectRevert(GameLobby.NotHub.selector);
        lobby.settle(id, claim, state, "");
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        eq(lobby.credits(recipient), 2 * FEE_T, "both fees go to recipient");
        eq(lobby.credits(hub), 0, "signer holds no service fees");
        vm.expectRevert(GameLobby.NothingToWithdraw.selector);
        vm.prank(hub);
        lobby.withdraw();
        vm.expectRevert(GameLobby.NothingToWithdraw.selector);
        lobby.withdraw();
        lobby.withdrawServiceFees();
        eq(recipient.balance, 2 * FEE_T, "permissionless trigger pays only recipient");
    }

    function test_Constructor_RequiresDistinctDeployerHubAndPayoutRecipient() public {
        GameLobby.Config memory c = _cfg();
        c.payoutRecipient = address(0);
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
        c.payoutRecipient = hub;
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
        c.payoutRecipient = address(this);
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
        c.payoutRecipient = recipient;
        c.hub = address(this);
        vm.expectRevert(GameLobby.BadConfig.selector);
        new GameLobby(c);
    }

    function test_Trust_RejectsAnyoneButHub() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();

        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(alice);
        lobby.settle(id, claim, state, "");

        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(carol);
        lobby.settle(id, claim, state, "");
        ok(lobby.getGame(id).status == GameLobby.Status.Active, "still active");
    }

    function test_Trust_SeatCannotSettleAForgedTerminalClaim() public {
        // Bob lost. He claims a terminal state in which seat 1 won. No rule runs on-chain, so
        // only the signer restriction stands between this claim and settlement.
        uint256 id = _open(TRUST);
        bytes memory forgedState = hex"0000";
        GameLobby.Claim memory forged = GameLobby.Claim({
            eventStreamCommitment: keccak256("forged stream"),
            eventCount: 7,
            finalStateHash: keccak256(forgedState),
            result: 2
        });

        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(bob);
        lobby.settle(id, forged, forgedState, "");

        // A signature, or any other bytes in the proof slot, buys nothing.
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xB0B, lobby.settlementDigest(id, forged));
        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(bob);
        lobby.settle(id, forged, forgedState, abi.encodePacked(r, s, v));

        ok(lobby.getGame(id).status == GameLobby.Status.Active, "still active");
        eq(lobby.credits(recipient), 0, "recipient unpaid");
        eq(lobby.escrowed(), 2 * FEE_T, "fees still escrowed");
        _solvent();
    }

    function test_Trust_HubOfAnotherLobbyCannotSettle() public {
        GameLobby.Config memory c = _cfg();
        c.hub = carol;
        GameLobby other = new GameLobby(c);
        uint256 id = _openOn(other, TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();

        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(hub);
        other.settle(id, claim, state, "");

        vm.prank(carol);
        other.settle(id, claim, state, "");
        eq(other.credits(recipient), 2 * FEE_T, "that lobby's recipient is credited");
    }

    function test_Trust_HubClaimIsTheOnlyEvidence() public {
        // The stated trust model: in TrustMeBro the hub's transaction decides the result. The
        // lobby records what the hub claims and pays only the hub's fee credit.
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        claim.result = 2;
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        eq(lobby.getSettlement(id).result, 2, "recorded as claimed");
        eq(lobby.credits(alice) + lobby.credits(bob), 0, "no player payout either way");
        eq(lobby.credits(recipient), 2 * FEE_T, "service credit");
        _solvent();
    }

    function test_Trust_RejectsProofBytes() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory sig = hex"01";
        vm.expectRevert(GameLobby.InvalidProof.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, sig);
    }

    function test_Trust_HubCannotSettleProvenModesWithoutProof() public {
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();

        uint256 zk = _open(ZK);
        vm.expectRevert(Sp1SettlementVerifier.EmptyProof.selector);
        vm.prank(hub);
        lobby.settle(zk, claim, state, "");
    }


    function test_Settle_CannotRepeat() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        vm.expectRevert(GameLobby.NotActive.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        eq(lobby.credits(recipient), 2 * FEE_T, "credited once");
        _solvent();
    }

    // -------------------------------------------------------------- settle: Zk

    function test_Zk_OnlyHubCanSelectTheCanonicalProvenStream() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory canonical) = _playTakeaway();
        (, GameLobby.Claim memory alternate) = _playTakeaway();
        alternate.eventStreamCommitment = keccak256("alternate seat-signed last move");
        _prove(id, alternate, hex"01");
        _prove(id, canonical, hex"02");

        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(bob);
        lobby.settle(id, alternate, state, hex"01");
        vm.expectRevert(GameLobby.NotHub.selector);
        vm.prank(carol);
        lobby.settle(id, canonical, state, hex"02");
        ok(lobby.getGame(id).status == GameLobby.Status.Active, "game still active");
        eq(lobby.credits(recipient), 0, "no premature fee credit");

        vm.prank(hub);
        lobby.settle(id, canonical, state, hex"02");
        ok(lobby.getSettlement(id).eventStreamCommitment == canonical.eventStreamCommitment, "canonical head");
        eq(lobby.credits(recipient), 2 * FEE_Z, "one fee per seat");
        _solvent();
    }

    function test_Zk_SettlesWithValidProof() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory proof = hex"c0ffee";
        _prove(id, claim, proof);

        vm.prank(hub);
        lobby.settle(id, claim, state, proof);

        ok(lobby.getSettlement(id).mode == ZK, "recorded as Zk");
        eq(lobby.credits(recipient), 2 * FEE_Z, "service credit");
        _solvent();
    }

    function test_Zk_RejectsUnknownProof() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, hex"c0ffee");
        ok(lobby.getGame(id).status == GameLobby.Status.Active, "still active");
    }

    function test_Zk_RejectsEmptyProofAndOperatorSignature() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.expectRevert(Sp1SettlementVerifier.EmptyProof.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        bytes memory sig = hex"01";
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, sig);
    }

    function test_Zk_RejectsProofForDifferentClaim() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory proof = hex"c0ffee";
        _prove(id, claim, proof);

        GameLobby.Claim memory forged = claim;
        forged.eventStreamCommitment = keccak256("another stream");
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, forged, state, proof);

        (, forged) = _playTakeaway();
        forged.eventCount = 9;
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, forged, state, proof);
    }

    function test_Zk_RejectsForgedTerminalClaim() public {
        // A valid proof exists for the real outcome. It does not carry a different result, a
        // different final state, or the hub's word.
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory proof = hex"c0ffee";
        _prove(id, claim, proof);

        // A fresh copy: assigning `claim` would alias it.
        (, GameLobby.Claim memory forged) = _playTakeaway();
        forged.result = 2;
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, forged, state, proof);

        bytes memory forgedState = hex"0000";
        forged.finalStateHash = keccak256(forgedState);
        forged.result = 2;
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(id, forged, forgedState, proof);

        // The hub has no override in Zk mode.
        vm.expectRevert(Sp1SettlementVerifier.EmptyProof.selector);
        vm.prank(hub);
        lobby.settle(id, forged, forgedState, "");

        ok(lobby.getGame(id).status == GameLobby.Status.Active, "still active");
        vm.prank(hub);
        lobby.settle(id, claim, state, proof);
        eq(lobby.getSettlement(id).result, 1, "the proven result settles");
    }

    function test_Zk_ProofIsBoundToTheOpeningOfItsModule() public {
        // Same claim and proof bytes, but the game pins a different module, so the opening hash
        // and therefore the public values differ.
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory proof = hex"c0ffee";
        _prove(id, claim, proof);

        vm.prank(alice);
        uint256 other = lobby.create{value: FEE_Z}(address(lines), SETTINGS, ZK, 0);
        vm.prank(bob);
        lobby.join{value: FEE_Z}(other);
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(other, claim, state, proof);
    }

    function test_Zk_RejectsProofReplayOnAnotherGame() public {
        uint256 first = _open(ZK);
        uint256 second = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        bytes memory proof = hex"c0ffee";
        _prove(first, claim, proof);

        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        vm.prank(hub);
        lobby.settle(second, claim, state, proof);
    }

    function test_ZkAdapter_FailsClosedWhenUnconfigured() public {
        Sp1SettlementVerifier noVerifier = new Sp1SettlementVerifier(address(0), VKEY);
        Sp1SettlementVerifier noCode = new Sp1SettlementVerifier(actor("not-a-contract"), VKEY);
        Sp1SettlementVerifier noKey = new Sp1SettlementVerifier(address(sp1), bytes32(0));
        ok(adapter.configured(), "configured");
        ok(!noVerifier.configured(), "zero verifier");
        ok(!noCode.configured(), "code-less verifier");
        ok(!noKey.configured(), "zero key");

        vm.expectRevert(Sp1SettlementVerifier.VerifierUnconfigured.selector);
        noVerifier.verify(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1, hex"01");
        vm.expectRevert(Sp1SettlementVerifier.VerifierUnconfigured.selector);
        noCode.verify(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1, hex"01");
        vm.expectRevert(Sp1SettlementVerifier.VerifierUnconfigured.selector);
        noKey.verify(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1, hex"01");
    }

    function test_ZkAdapter_BindsProgramKey() public {
        // A proof registered under another program key does not verify through this adapter.
        bytes memory values = adapter.publicValues(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1);
        sp1.accept(keccak256("other-program"), values, hex"01");
        vm.expectRevert(MockSp1Verifier.InvalidSp1Proof.selector);
        adapter.verify(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1, hex"01");

        sp1.accept(VKEY, values, hex"01");
        ok(adapter.verify(bytes32(uint256(1)), bytes32(uint256(2)), 1, bytes32(uint256(3)), 1, hex"01"), "verifies");
    }

    // ------------------------------------------------- settle: claim checking

    function test_Settle_RejectsFinalStateThatDoesNotMatchHash() public {
        uint256 id = _open(TRUST);
        (, GameLobby.Claim memory claim) = _playTakeaway();
        vm.expectRevert(GameLobby.FinalStateMismatch.selector);
        vm.prank(hub);
        lobby.settle(id, claim, hex"0000", "");
    }

    function test_Settle_RejectsNonTerminalResultCodes() public {
        // Even the hub cannot settle "ongoing" (0) or a code outside 1..3.
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        claim.result = 0;
        vm.expectRevert(GameLobby.NotTerminal.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        claim.result = 4;
        vm.expectRevert(GameLobby.NotTerminal.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        claim.result = 255;
        vm.expectRevert(GameLobby.NotTerminal.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        ok(lobby.getGame(id).status == GameLobby.Status.Active, "still active");
    }

    function testFuzz_Settle_AcceptsOnlyTerminalResultCodes(uint8 result) public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        claim.result = result;
        if (result == 0 || result > 3) vm.expectRevert(GameLobby.NotTerminal.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
    }

    function test_Settle_ZkRejectsNonTerminalResultBeforeTheVerifier() public {
        uint256 id = _open(ZK);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        claim.result = 0;
        bytes memory proof = hex"c0ffee";
        _prove(id, claim, proof);
        vm.expectRevert(GameLobby.NotTerminal.selector);
        lobby.settle(id, claim, state, proof);
    }

    function test_Settle_RejectsEmptyStream() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();

        GameLobby.Claim memory forged = claim;
        forged.eventCount = 0;
        vm.expectRevert(GameLobby.BadClaim.selector);
        vm.prank(hub);
        lobby.settle(id, forged, state, "");

        (, forged) = _playTakeaway();
        forged.eventStreamCommitment = bytes32(0);
        vm.expectRevert(GameLobby.BadClaim.selector);
        vm.prank(hub);
        lobby.settle(id, forged, state, "");
    }

    function test_Settle_RejectsUnopenedGame() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.expectRevert(GameLobby.NotActive.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        vm.expectRevert(GameLobby.NotActive.selector);
        lobby.settlementDigest(id, claim);
    }

    function test_Settle_RejectsOnWrongChain() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.chainId(1);
        vm.expectRevert(GameLobby.WrongChain.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
    }

    function test_Settle_LinesDrawThroughLobby() public {
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(lines), SETTINGS, TRUST, 0);
        vm.prank(bob);
        lobby.join{value: FEE_T}(id);

        // Cells 0,1,2,4,3,5,7,6,8 in turn fill the board with no line.
        bytes memory moves = hex"000102040305070608";
        bytes memory state = hex"010201010202020101";
        GameLobby.Claim memory claim = GameLobby.Claim({
            eventStreamCommitment: keccak256(moves),
            eventCount: 9,
            finalStateHash: keccak256(state),
            result: 3
        });
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        eq(lobby.getSettlement(id).result, 3, "draw");
        // A draw pays nobody but the hub. There is no stake to split.
        eq(lobby.credits(alice) + lobby.credits(bob), 0, "no player payout");
        eq(lobby.credits(recipient), 2 * FEE_T, "service credit");
    }

    // ---------------------------------------------------------------- timeout

    function test_Timeout_SettleRejectedAfterDeadline() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        uint64 deadline = lobby.getGame(id).settleDeadline;

        _warpPast(deadline);
        vm.expectRevert(GameLobby.SettleWindowClosed.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
    }

    function test_Timeout_SettleAcceptedAtDeadline() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.warp(lobby.getGame(id).settleDeadline);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
        ok(lobby.getGame(id).status == GameLobby.Status.Settled, "settled");
    }

    function test_Timeout_RefundRejectedBeforeDeadline() public {
        uint256 id = _open(TRUST);
        uint64 deadline = lobby.getGame(id).settleDeadline;
        vm.expectRevert(GameLobby.SettleWindowOpen.selector);
        lobby.refundExpired(id);
        vm.warp(deadline);
        vm.expectRevert(GameLobby.SettleWindowOpen.selector);
        lobby.refundExpired(id);
    }

    function test_Timeout_RefundsBothSeatsAndBlocksSettlement() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        _warpPast(lobby.getGame(id).settleDeadline);

        vm.prank(carol);
        lobby.refundExpired(id);
        ok(lobby.getGame(id).status == GameLobby.Status.Refunded, "refunded");
        eq(lobby.credits(alice), FEE_T, "seat 0 credit");
        eq(lobby.credits(bob), FEE_T, "seat 1 credit");
        eq(lobby.credits(recipient), 0, "recipient unpaid");
        eq(lobby.credits(carol), 0, "caller gets nothing");
        _solvent();

        vm.expectRevert(GameLobby.NotActive.selector);
        lobby.refundExpired(id);
        vm.expectRevert(GameLobby.NotActive.selector);
        vm.prank(hub);
        lobby.settle(id, claim, state, "");
    }

    function test_Timeout_SettledGameCannotBeRefunded() public {
        uint256 id = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        uint64 deadline = lobby.getGame(id).settleDeadline;
        vm.prank(hub);
        lobby.settle(id, claim, state, "");

        _warpPast(deadline);
        vm.expectRevert(GameLobby.NotActive.selector);
        lobby.refundExpired(id);
        vm.expectRevert(GameLobby.NotOpen.selector);
        vm.prank(alice);
        lobby.refundUnfilled(id);
        eq(lobby.credits(alice) + lobby.credits(bob), 0, "no refund after settlement");
    }

    // ------------------------------------------------------------ withdrawals

    function test_Withdraw_RejectsZeroCreditAndRepeat() public {
        vm.expectRevert(GameLobby.NothingToWithdraw.selector);
        vm.prank(carol);
        lobby.withdraw();

        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        vm.prank(alice);
        lobby.refundUnfilled(id);
        vm.prank(alice);
        lobby.withdraw();
        vm.expectRevert(GameLobby.NothingToWithdraw.selector);
        vm.prank(alice);
        lobby.withdraw();
    }

    function test_Withdraw_ReentrantReceiverGetsOnlyItsOwnCredit() public {
        ReentrantSeat mal = new ReentrantSeat(lobby);
        vm.deal(address(this), 1 ether);

        // Two expired games so the lobby holds other people's money during the attack.
        uint256 other = _open(ZK);
        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        mal.join{value: FEE_T}(id);
        _warpPast(lobby.getGame(id).settleDeadline);
        lobby.refundExpired(id);
        lobby.refundExpired(other);
        uint256 held = address(lobby).balance;
        eq(held, 2 * FEE_T + 2 * FEE_Z, "held");

        mal.withdraw();

        eq(mal.attempts(), 1, "tried to re-enter");
        eq(mal.reentries(), 0, "re-entry failed");
        eq(address(mal).balance, FEE_T, "exactly its own refund");
        eq(address(lobby).balance, held - FEE_T, "nothing else left");
        eq(lobby.credits(address(mal)), 0, "credit cleared");
        eq(lobby.credits(alice), FEE_T + FEE_Z, "alice intact");
        eq(lobby.credits(bob), FEE_Z, "bob intact");
        _solvent();

        vm.expectRevert(GameLobby.NothingToWithdraw.selector);
        mal.withdraw();
    }

    function test_Withdraw_RejectingReceiverBlocksOnlyItself() public {
        RejectingSeat rej = new RejectingSeat(lobby);
        vm.deal(address(this), 1 ether);

        vm.prank(alice);
        uint256 id = lobby.create{value: FEE_T}(address(takeaway), SETTINGS, TRUST, 0);
        rej.join{value: FEE_T}(id);
        _warpPast(lobby.getGame(id).settleDeadline);
        lobby.refundExpired(id);

        vm.expectRevert(GameLobby.TransferFailed.selector);
        rej.withdraw();
        eq(lobby.credits(address(rej)), FEE_T, "credit kept");
        _solvent();

        uint256 beforeBalance = alice.balance;
        vm.prank(alice);
        lobby.withdraw();
        eq(alice.balance, beforeBalance + FEE_T, "alice paid");
        eq(address(lobby).balance, FEE_T, "only the rejected credit remains");
        _solvent();
    }

    function test_Withdraw_RejectingRecipientCannotBlockPlayers() public {
        // A recipient that rejects its funds cannot block other accounts' refunds.
        RejectingSeat badRecipient = new RejectingSeat(lobby);
        GameLobby.Config memory c = _cfg();
        c.payoutRecipient = address(badRecipient);
        GameLobby l = new GameLobby(c);

        uint256 id = _openOn(l, TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.prank(hub);
        l.settle(id, claim, state, "");
        eq(l.credits(address(badRecipient)), 2 * FEE_T, "service credit");
        vm.expectRevert(GameLobby.TransferFailed.selector);
        l.withdrawServiceFees();

        uint256 second = _openOn(l, TRUST);
        _warpPast(l.getGame(second).settleDeadline);
        l.refundExpired(second);
        uint256 beforeBalance = bob.balance;
        vm.prank(bob);
        l.withdraw();
        eq(bob.balance, beforeBalance + FEE_T, "bob paid");
    }

    // ----------------------------------------------------------- conservation

    function test_Conservation_AcrossSettledUnfilledAndExpiredGames() public {
        uint256 total = alice.balance + bob.balance + carol.balance + recipient.balance;

        // A: TrustMeBro, settled.
        uint256 a = _open(TRUST);
        (bytes memory state, GameLobby.Claim memory claim) = _playTakeaway();
        vm.prank(hub);
        lobby.settle(a, claim, state, "");
        _solvent();

        // B: Zk, never filled, cancelled by its creator.
        vm.prank(carol);
        uint256 b = lobby.create{value: FEE_Z}(address(lines), SETTINGS, ZK, 1);
        _solvent();
        vm.prank(carol);
        lobby.refundUnfilled(b);
        _solvent();

        // C: a second hosted game settles.
        uint256 c = _open(TRUST);
        vm.prank(hub);
        lobby.settle(c, claim, state, "");
        _solvent();

        // D: Zk, opened, never settled.
        uint256 d = _open(ZK);
        eq(lobby.escrowed(), 2 * FEE_Z, "only D is escrowed");
        _warpPast(lobby.getGame(d).settleDeadline);
        lobby.refundExpired(d);
        _solvent();

        eq(lobby.escrowed(), 0, "nothing escrowed");
        eq(lobby.totalCredits(), 2 * FEE_T + FEE_Z + 2 * FEE_T + 2 * FEE_Z, "credits");
        eq(lobby.credits(recipient), 2 * FEE_T + 2 * FEE_T, "only settled fees accrue");
        eq(lobby.credits(alice), FEE_Z, "alice refund");
        eq(lobby.credits(bob), FEE_Z, "bob refund");
        eq(lobby.credits(carol), FEE_Z, "carol refund");

        vm.prank(alice);
        lobby.withdraw();
        vm.prank(bob);
        lobby.withdraw();
        vm.prank(carol);
        lobby.withdraw();
        vm.prank(hub);
        lobby.withdrawServiceFees();

        eq(address(lobby).balance, 0, "lobby empty");
        eq(lobby.totalCredits(), 0, "no credits left");
        eq(alice.balance + bob.balance + carol.balance + recipient.balance, total, "ETH conserved");
        eq(recipient.balance, 2 * FEE_T + 2 * FEE_T, "recipient total");
    }

    function testFuzz_Conservation_RefundPaths(uint8 modeSeed, bool fill) public {
        GameLobby.Mode mode = GameLobby.Mode(modeSeed % 2);
        uint256 fee = _fee(mode);
        uint256 total = alice.balance + bob.balance;

        vm.prank(alice);
        uint256 id = lobby.create{value: fee}(address(takeaway), SETTINGS, mode, 0);
        if (fill) {
            vm.prank(bob);
            lobby.join{value: fee}(id);
            _warpPast(lobby.getGame(id).settleDeadline);
            lobby.refundExpired(id);
            vm.prank(bob);
            lobby.withdraw();
        } else {
            _warpPast(lobby.getGame(id).joinDeadline);
            lobby.refundUnfilled(id);
        }
        _solvent();
        vm.prank(alice);
        lobby.withdraw();

        eq(address(lobby).balance, 0, "lobby empty");
        eq(alice.balance + bob.balance, total, "refunds are exact");
    }
}
