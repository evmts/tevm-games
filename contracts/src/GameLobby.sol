// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ISettlementVerifier} from "./ISettlementVerifier.sol";
import {IWasmGame} from "./WasmGame.sol";

/// @notice Base lobby for fixed two-seat games.
///
/// Rules: a game is a WASM module published by a `WasmGame` contract. The lobby stores no rules
/// and executes none. `create` reads the published bytes, hashes them itself, and pins that hash
/// (`rulesCodeHash`) with the published initial state hash. The publication's own `moduleHash()`
/// is never consulted.
///
/// Money: each seat escrows exactly the per-seat service fee quoted for the game's mode. There
/// are no stakes and no payouts to winners. A settled game credits both fees to the immutable payout recipient. An
/// unfilled or expired game credits each fee back to the seat that paid it. All ETH leaves
/// through pull withdrawals. Fees, hub, verifier, and windows are immutable.
///
/// Consensus: the lobby never sees moves. A settlement claims (event stream commitment, event
/// count, final state hash, result) and is bound to the game's opening hash, which binds chain,
/// this deployment, the WASM module hash, initial state, settings, mode, verifier, fee, hub,
/// seats and deadlines. The lobby checks that the revealed final state hashes to the claim and
/// that the claimed result is a terminal code. Whether the module really reaches that state is
/// not decided here:
///
/// Modes (pinned at creation, never taken from the settling caller):
///   TrustMeBro  the hub's own transaction is the only evidence. No proof bytes allowed.
///   Zk          the hub submits its canonical stream with an SP1 proof of its wasmi replay,
///               checked through the pinned ISettlementVerifier against the exact opening hash.
contract GameLobby {
    enum Mode {
        TrustMeBro,
        Zk
    }

    enum Status {
        None,
        Open,
        Active,
        Settled,
        Refunded
    }

    struct Config {
        address hub;
        address payoutRecipient;
        address zkVerifier;
        uint256 feeTrustMeBro;
        uint256 feeZk;
        uint64 joinWindow;
        uint64 settleWindow;
    }

    struct Game {
        /// The WasmGame publication contract.
        address rules;
        /// Keccak-256 of the WASM bytes `rules.wasm()` returned at creation.
        bytes32 rulesCodeHash;
        bytes32 initialStateHash;
        bytes32 settingsHash;
        Mode mode;
        Status status;
        address verifier;
        uint256 feePerSeat;
        address[2] seats;
        uint64 joinDeadline;
        uint64 openedAt;
        uint64 settleDeadline;
        bytes32 openingHash;
    }

    struct Claim {
        bytes32 eventStreamCommitment;
        uint64 eventCount;
        bytes32 finalStateHash;
        uint8 result;
    }

    struct Settlement {
        Mode mode;
        uint8 result;
        uint64 eventCount;
        bytes32 eventStreamCommitment;
        bytes32 finalStateHash;
        bytes32 settlementDigest;
    }

    error NotBase();
    error WrongChain();
    error BadConfig();
    error BadSeat();
    error RulesNotDeployed();
    error BadRules();
    error ZkUnconfigured();
    error WrongFee();
    error NotOpen();
    error NotActive();
    error AlreadySeated();
    error JoinWindowClosed();
    error JoinWindowOpen();
    error SettleWindowClosed();
    error SettleWindowOpen();
    error BadClaim();
    error FinalStateMismatch();
    error NotTerminal();
    error NotHub();
    error InvalidProof();
    error NothingToWithdraw();
    error TransferFailed();
    error Reentrancy();

    event GameCreated(
        uint256 indexed id,
        address indexed creator,
        address indexed rules,
        Mode mode,
        uint8 seat,
        uint256 feePerSeat,
        uint64 joinDeadline
    );
    event ChannelOpened(uint256 indexed id, bytes32 openingHash, address seat0, address seat1, uint64 settleDeadline);
    event Settled(
        uint256 indexed id,
        Mode mode,
        uint8 result,
        uint64 eventCount,
        bytes32 eventStreamCommitment,
        bytes32 finalStateHash,
        bytes32 settlementDigest
    );
    event Refunded(uint256 indexed id, bool expired);
    event Withdrawn(address indexed account, uint256 amount);

    uint256 public constant BASE_MAINNET = 8453;
    uint256 public constant BASE_SEPOLIA = 84532;
    /// @notice Largest module the game protocol allows, in bytes.
    uint256 public constant MAX_MODULE_BYTES = 65536;
    bytes32 public constant OPENING_TYPEHASH = keccak256("TevmGames.WasmOpening.v1");
    bytes32 public constant SETTLEMENT_TYPEHASH = keccak256("TevmGames.Settlement.v1");

    uint256 public immutable deployChainId;
    address public immutable hub;
    address public immutable payoutRecipient;
    address public immutable zkVerifier;
    uint256 public immutable feeTrustMeBro;
    uint256 public immutable feeZk;
    uint64 public immutable joinWindow;
    uint64 public immutable settleWindow;

    uint256 public gameCount;
    /// @notice Sum of fees held for games that are Open or Active.
    uint256 public escrowed;
    /// @notice Sum of all withdrawable credits.
    uint256 public totalCredits;
    mapping(address => uint256) public credits;

    mapping(uint256 => Game) private _games;
    mapping(uint256 => Settlement) private _settlements;
    uint256 private _lock = 1;

    modifier onBase() {
        if (block.chainid != deployChainId) revert WrongChain();
        _;
    }

    constructor(Config memory c) {
        if (block.chainid != BASE_MAINNET && block.chainid != BASE_SEPOLIA) revert NotBase();
        if (c.hub == address(0) || c.payoutRecipient == address(0)) revert BadConfig();
        if (c.hub == c.payoutRecipient || c.hub == msg.sender || c.payoutRecipient == msg.sender) revert BadConfig();
        if (c.joinWindow == 0 || c.settleWindow == 0) revert BadConfig();
        if (c.feeZk <= c.feeTrustMeBro) revert BadConfig();
        // A zero verifier disables Zk mode. A non-zero one must be a contract.
        if (c.zkVerifier != address(0) && c.zkVerifier.code.length == 0) revert BadConfig();

        deployChainId = block.chainid;
        hub = c.hub;
        payoutRecipient = c.payoutRecipient;
        zkVerifier = c.zkVerifier;
        feeTrustMeBro = c.feeTrustMeBro;
        feeZk = c.feeZk;
        joinWindow = c.joinWindow;
        settleWindow = c.settleWindow;
    }

    // ------------------------------------------------------------------ views

    /// @notice The immutable per-seat fee for a mode.
    function quote(Mode mode) public view returns (uint256) {
        if (mode == Mode.TrustMeBro) return feeTrustMeBro;
        return feeZk;
    }

    function getGame(uint256 id) external view returns (Game memory) {
        return _games[id];
    }

    function getSettlement(uint256 id) external view returns (Settlement memory) {
        return _settlements[id];
    }

    /// @notice The digest a settlement of game `id` with `claim` is bound to.
    function settlementDigest(uint256 id, Claim calldata claim) public view returns (bytes32) {
        Game storage g = _games[id];
        if (g.openingHash == bytes32(0)) revert NotActive();
        return _settlementDigest(g.openingHash, g.mode, claim);
    }

    // ------------------------------------------------------------ lobby flow

    /// @notice Creates a game and takes `seat` for the caller. `rules` is a WasmGame publication.
    /// Pins the hash of the bytes it serves, its initial state hash, settings, mode, verifier,
    /// and fee. `msg.value` must equal the quote.
    function create(address rules, bytes32 settingsHash, Mode mode, uint8 seat)
        external
        payable
        onBase
        returns (uint256 id)
    {
        if (seat > 1) revert BadSeat();
        if (rules.code.length == 0) revert RulesNotDeployed();
        if (msg.value != quote(mode)) revert WrongFee();

        id = ++gameCount;
        Game storage g = _games[id];
        g.rules = rules;
        (g.rulesCodeHash, g.initialStateHash) = _publication(rules);
        g.settingsHash = settingsHash;
        g.mode = mode;
        g.status = Status.Open;
        g.verifier = _verifierFor(mode);
        g.feePerSeat = msg.value;
        g.seats[seat] = msg.sender;
        g.joinDeadline = uint64(block.timestamp) + joinWindow;
        escrowed += msg.value;

        emit GameCreated(id, msg.sender, g.rules, g.mode, seat, g.feePerSeat, g.joinDeadline);
    }

    /// @notice Takes the remaining seat and opens the channel. Succeeds at most once per game.
    function join(uint256 id) external payable onBase {
        Game storage g = _games[id];
        if (g.status != Status.Open) revert NotOpen();
        if (g.mode == Mode.Zk) _verifierFor(g.mode);
        if (block.timestamp > g.joinDeadline) revert JoinWindowClosed();
        if (msg.value != g.feePerSeat) revert WrongFee();
        uint256 seat = g.seats[0] == address(0) ? 0 : 1;
        if (g.seats[1 - seat] == msg.sender) revert AlreadySeated();

        g.seats[seat] = msg.sender;
        g.status = Status.Active;
        g.openedAt = uint64(block.timestamp);
        g.settleDeadline = uint64(block.timestamp) + settleWindow;
        escrowed += msg.value;
        g.openingHash = _openingHash(id, g);

        emit ChannelOpened(id, g.openingHash, g.seats[0], g.seats[1], g.settleDeadline);
    }

    /// @notice Refunds a game whose second seat never joined. The seated player may call at any
    /// time. Anyone may call after the join deadline.
    function refundUnfilled(uint256 id) external {
        Game storage g = _games[id];
        if (g.status != Status.Open) revert NotOpen();
        address seated = g.seats[0] == address(0) ? g.seats[1] : g.seats[0];
        if (msg.sender != seated && block.timestamp <= g.joinDeadline) revert JoinWindowOpen();

        g.status = Status.Refunded;
        escrowed -= g.feePerSeat;
        _credit(seated, g.feePerSeat);
        emit Refunded(id, false);
    }

    /// @notice Refunds both seats of an opened game that was not settled by its deadline.
    function refundExpired(uint256 id) external {
        Game storage g = _games[id];
        if (g.status != Status.Active) revert NotActive();
        if (block.timestamp <= g.settleDeadline) revert SettleWindowOpen();

        g.status = Status.Refunded;
        escrowed -= g.feePerSeat * 2;
        _credit(g.seats[0], g.feePerSeat);
        _credit(g.seats[1], g.feePerSeat);
        emit Refunded(id, true);
    }

    /// @notice Settles an opened game. `finalState` must hash to `claim.finalStateHash` and
    /// `claim.result` must be a terminal code (1, 2 or 3). `proof` is empty for TrustMeBro (hub
    /// only), and verifier proof bytes for Zk. In both modes the hub selects its canonical stream.
    /// In Zk mode the proof attests that the pinned module reaches `finalState` with `claim.result`.
    function settle(uint256 id, Claim calldata claim, bytes calldata finalState, bytes calldata proof)
        external
        onBase
    {
        Game storage g = _games[id];
        if (g.status != Status.Active) revert NotActive();
        if (block.timestamp > g.settleDeadline) revert SettleWindowClosed();
        _checkClaim(claim, finalState);
        bytes32 digest = _settlementDigest(g.openingHash, g.mode, claim);
        _authorize(g, claim, proof);
        _finalize(id, g, claim, digest);
    }

    /// @notice Sends the caller's whole credit to the caller.
    function withdraw() external {
        _withdrawTo(msg.sender);
    }

    /// @notice Anyone may release fees to the immutable payout recipient.
    function withdrawServiceFees() external {
        _withdrawTo(payoutRecipient);
    }

    function _withdrawTo(address recipient) private {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        uint256 amount = credits[recipient];
        if (amount == 0) revert NothingToWithdraw();
        credits[recipient] = 0;
        totalCredits -= amount;
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert TransferFailed();
        _lock = 1;
        emit Withdrawn(recipient, amount);
    }

    // -------------------------------------------------------------- internal

    /// @dev Reads the published module and hashes the bytes here. A publication that reverts,
    /// serves no bytes, serves more than the protocol allows, or has no initial state is refused.
    function _publication(address rules) private view returns (bytes32 moduleHash, bytes32 initialStateHash) {
        try IWasmGame(rules).wasm() returns (bytes memory module) {
            if (module.length == 0 || module.length > MAX_MODULE_BYTES) revert BadRules();
            moduleHash = keccak256(module);
        } catch {
            revert BadRules();
        }
        try IWasmGame(rules).initialStateHash() returns (bytes32 hash) {
            initialStateHash = hash;
        } catch {
            revert BadRules();
        }
        if (initialStateHash == bytes32(0)) revert BadRules();
    }

    function _verifierFor(Mode mode) private view returns (address v) {
        if (mode != Mode.Zk) return address(0);
        v = zkVerifier;
        if (v == address(0) || v.code.length == 0) revert ZkUnconfigured();
        try ISettlementVerifier(v).configured() returns (bool ok) {
            if (!ok) revert ZkUnconfigured();
        } catch {
            revert ZkUnconfigured();
        }
    }

    function _openingHash(uint256 id, Game storage g) private view returns (bytes32) {
        bytes32 configHash = keccak256(
            abi.encode(
                g.rules, g.rulesCodeHash, g.initialStateHash, g.settingsHash, g.mode, g.verifier, g.feePerSeat
            )
        );
        bytes32 partiesHash =
            keccak256(abi.encode(hub, g.seats[0], g.seats[1], g.openedAt, g.settleDeadline));
        return keccak256(abi.encode(OPENING_TYPEHASH, block.chainid, address(this), id, configHash, partiesHash));
    }

    function _settlementDigest(bytes32 openingHash, Mode mode, Claim calldata claim) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                SETTLEMENT_TYPEHASH,
                openingHash,
                mode,
                claim.eventStreamCommitment,
                claim.eventCount,
                claim.finalStateHash,
                claim.result
            )
        );
    }

    function _checkClaim(Claim calldata claim, bytes calldata finalState) private pure {
        if (claim.eventCount == 0 || claim.eventStreamCommitment == bytes32(0)) revert BadClaim();
        if (keccak256(finalState) != claim.finalStateHash) revert FinalStateMismatch();
        if (claim.result == 0 || claim.result > 3) revert NotTerminal();
    }

    function _authorize(Game storage g, Claim calldata claim, bytes calldata proof) private view {
        // A seat can sign two legal moves at the same turn. Only the hub orders those candidates
        // into the canonical event log. A proof establishes execution, not which branch the hub saw.
        if (msg.sender != hub) revert NotHub();
        if (g.mode == Mode.TrustMeBro) {
            if (proof.length != 0) revert InvalidProof();
        } else {
            bool ok = ISettlementVerifier(g.verifier).verify(
                g.openingHash, claim.eventStreamCommitment, claim.eventCount, claim.finalStateHash, claim.result, proof
            );
            if (!ok) revert InvalidProof();
        }
    }

    function _finalize(uint256 id, Game storage g, Claim calldata claim, bytes32 digest) private {
        uint256 total = g.feePerSeat * 2;
        g.status = Status.Settled;
        _settlements[id] = Settlement({
            mode: g.mode,
            result: claim.result,
            eventCount: claim.eventCount,
            eventStreamCommitment: claim.eventStreamCommitment,
            finalStateHash: claim.finalStateHash,
            settlementDigest: digest
        });
        escrowed -= total;
        _credit(payoutRecipient, total);
        emit Settled(
            id, g.mode, claim.result, claim.eventCount, claim.eventStreamCommitment, claim.finalStateHash, digest
        );
    }

    function _credit(address account, uint256 amount) private {
        credits[account] += amount;
        totalCredits += amount;
    }
}
