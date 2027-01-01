// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev The `Game` record of the deployed GameLobby, as `getGame` returns it.
interface IGameLobby {
    struct Game {
        address rules;
        bytes32 rulesCodeHash;
        bytes32 initialStateHash;
        bytes32 settingsHash;
        uint8 mode;
        uint8 status;
        address verifier;
        uint256 feePerSeat;
        address[2] seats;
        uint64 joinDeadline;
        uint64 openedAt;
        uint64 settleDeadline;
        bytes32 openingHash;
    }

    function getGame(uint256 id) external view returns (Game memory);
}

/// @notice EXPERIMENT. Records the outcome of a GameLobby match from the players' own signatures.
///
/// It sits beside an unchanged lobby, holds no ETH and moves none. Fees and refunds stay in the
/// lobby. `claim` replays the signed `Move` stream that the shipped clients already produce
/// (channel/Channel.vibe) through a referee: EVM code compiled ahead of time from the module the
/// lobby pinned. It needs no hub, no prover and no new signature.
///
/// Who vouches for the referee: both seats. The lobby's `settingsHash` must equal `terms(referee)`,
/// which commits to this contract and the referee's code hash, and `openingHash` binds it. A client
/// compiles the pinned module itself and compares code hashes before it creates or joins a game.
///
/// Who orders alternative moves: nobody has to. Each move signs the previous head, so two streams
/// of one match differ first at a turn where one seat signed two moves. Those two signatures are
/// the evidence for `contest`, and that seat loses the match. A player must be online (or have
/// someone watching) during the challenge window, as in any state channel.
contract PlayerSettlement {
    struct Outcome {
        uint8 result; // 0 void, 1 seat 0 won, 2 seat 1 won, 3 draw
        uint8 equivocated; // bit per seat
        uint64 count;
        uint64 finalAt;
        bytes32 head;
        bytes32 stateHash;
    }

    /// One signed move whose head is `previous`. `dataHash` is keccak256(data).
    struct Signed {
        bytes32 dataHash;
        bytes32 stateHash;
        uint8 result;
        uint8 parity;
        bytes32 r;
        bytes32 s;
    }

    /// The EIP-712 `Move` with `data` already hashed.
    struct Move {
        bytes32 openingHash;
        uint64 turn;
        bytes32 previous;
        uint8 seat;
        bytes32 dataHash;
        bytes32 stateHash;
        uint8 result;
    }

    error NotOpened();
    error WrongTerms();
    error WrongInitialState();
    error ClaimClosed();
    error AlreadyClaimed();
    error NotClaimed();
    error Final();
    error BadStream();
    error MoveAfterEnd(uint256 turn);
    error IllegalMove(uint256 turn);
    error WrongSigner(uint256 turn);
    error NotTerminal();
    error NotEquivocation();

    event Claimed(uint256 indexed id, uint8 result, uint64 count, bytes32 head, uint64 finalAt);
    event Equivocated(uint256 indexed id, uint8 seat, uint8 result);

    bytes32 public constant TERMS_TYPEHASH = keccak256("TevmGames.PlayerSettlement.v1");
    bytes32 private constant MOVE_TYPEHASH = keccak256(
        "Move(bytes32 openingHash,uint64 turn,bytes32 previous,uint8 seat,bytes data,bytes32 stateHash,uint8 result)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant STATE_MAX = 4096;
    uint256 private constant MOVE_MAX = 1024;
    /// Gas of one referee call. The interpreter's budget is 1,000,000 fuel. Compiled loops cost 6
    /// or more gas per unit of fuel in every probe, so a call that wasmi stops for fuel should not
    /// succeed here. That is measured, not proved. The converse fails: a heavy call can be legal
    /// in wasmi and refused here, and such a match needs the hub.
    uint256 private constant CALL_GAS = 1_000_000;

    IGameLobby public immutable lobby;
    /// Seconds to contest a claim, and seconds after the lobby's settle deadline to make one.
    uint64 public immutable challengeWindow;
    uint64 public immutable claimGrace;
    bytes32 private immutable _domain;

    mapping(uint256 => Outcome) private _outcomes;

    constructor(IGameLobby lobby_, uint64 challengeWindow_, uint64 claimGrace_) {
        lobby = lobby_;
        challengeWindow = challengeWindow_;
        claimGrace = claimGrace_;
        _domain = domainOf(address(lobby_));
    }

    /// @notice The `settingsHash` both seats accept when they play a game this contract may settle.
    function terms(address referee) public view returns (bytes32) {
        return keccak256(abi.encode(TERMS_TYPEHASH, address(this), referee.codehash));
    }

    function outcome(uint256 id) external view returns (Outcome memory recorded, bool isFinal) {
        recorded = _outcomes[id];
        isFinal = recorded.finalAt != 0 && block.timestamp > recorded.finalAt;
    }

    /// @notice Records the terminal result of a complete signed stream. Anyone may send it.
    /// Events are packed: seat | parity << 1 (1 byte), data length (2), data, r (32), s (32).
    function claim(uint256 id, address referee, bytes calldata stream) external returns (uint8 result) {
        IGameLobby.Game memory g = lobby.getGame(id);
        if (g.openingHash == bytes32(0)) revert NotOpened();
        if (_outcomes[id].finalAt != 0) revert AlreadyClaimed();
        if (block.timestamp > uint256(g.settleDeadline) + claimGrace) revert ClaimClosed();
        if (g.settingsHash != terms(referee)) revert WrongTerms();

        (bytes32 head, Move memory last) =
            _replay(_domain, g.openingHash, g.seats, g.initialStateHash, referee, stream);
        result = last.result;
        uint64 finalAt = uint64(block.timestamp) + challengeWindow;
        _outcomes[id] = Outcome(result, 0, last.turn, finalAt, head, last.stateHash);
        emit Claimed(id, result, last.turn, head, finalAt);
    }

    /// @notice Shows two different moves one seat signed on the same head. That seat forfeits. If
    /// both seats did it, the match is void. The first evidence restarts the window once per seat.
    function contest(uint256 id, uint8 seat, uint64 turn, bytes32 previous, Signed calldata a, Signed calldata b)
        external
    {
        Outcome storage recorded = _outcomes[id];
        if (recorded.finalAt == 0) revert NotClaimed();
        if (block.timestamp > recorded.finalAt) revert Final();
        IGameLobby.Game memory g = lobby.getGame(id);
        if (seat > 1 || recorded.equivocated & (1 << seat) != 0) revert NotEquivocation();
        bytes32 first = _digest(_domain, Move(g.openingHash, turn, previous, seat, a.dataHash, a.stateHash, a.result));
        bytes32 second = _digest(_domain, Move(g.openingHash, turn, previous, seat, b.dataHash, b.stateHash, b.result));
        if (first == second) revert NotEquivocation();
        if (!_signed(first, a.parity, a.r, a.s, g.seats[seat]) || !_signed(second, b.parity, b.r, b.s, g.seats[seat])) {
            revert WrongSigner(turn);
        }

        recorded.equivocated |= uint8(1 << seat);
        recorded.result = recorded.equivocated == 3 ? 0 : 2 - seat;
        recorded.finalAt = uint64(block.timestamp) + challengeWindow;
        emit Equivocated(id, seat, recorded.result);
    }

    /// @notice The statement of the SP1 guest for the same inputs: (head, count, stateHash, result).
    /// Clients can call it for free before they send `claim`.
    function replay(
        address verifyingContract,
        bytes32 openingHash,
        address[2] calldata seats,
        bytes32 initialStateHash,
        address referee,
        bytes calldata stream
    ) external view returns (bytes32 head, uint64 count, bytes32 stateHash, uint8 result) {
        Move memory last;
        (head, last) = _replay(domainOf(verifyingContract), openingHash, seats, initialStateHash, referee, stream);
        (count, stateHash, result) = (last.turn, last.stateHash, last.result);
    }

    function domainOf(address verifyingContract) public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Tevm Games"), keccak256("1"), block.chainid, verifyingContract)
        );
    }

    /// @dev Returns the last move and its digest.
    function _replay(
        bytes32 domain,
        bytes32 openingHash,
        address[2] memory seats,
        bytes32 initialStateHash,
        address referee,
        bytes calldata stream
    ) private view returns (bytes32 head, Move memory move) {
        // One buffer: the referee request (4-byte header, state, move). Answers land in `state`.
        bytes memory request = new bytes(4 + STATE_MAX + MOVE_MAX);
        uint256 size = _call(referee, request, 0, 0, 0, stream[0:0]);
        move.openingHash = openingHash;
        move.stateHash = _stateHash(request, size);
        if (move.stateHash != initialStateHash) revert WrongInitialState();
        head = openingHash;

        while (stream.length != 0) {
            ++move.turn;
            if (move.result != 0) revert MoveAfterEnd(move.turn);
            if (stream.length < 67) revert BadStream();
            uint256 end = 3 + uint256(uint16(bytes2(stream[1:3])));
            if (uint8(stream[0]) > 3 || end > 3 + MOVE_MAX || stream.length < end + 64) revert BadStream();
            move.seat = uint8(stream[0]) & 1;
            move.previous = head;
            move.dataHash = keccak256(stream[3:end]);

            size = _call(referee, request, 1, move.seat, size, stream[3:end]);
            if (size == type(uint256).max) revert IllegalMove(move.turn);
            move.stateHash = _stateHash(request, size);
            move.result = _result(referee, request, size);
            if (move.result > 3) revert IllegalMove(move.turn);

            head = _digest(domain, move);
            address signer = seats[move.seat];
            if (!_signed(head, uint8(stream[0]) >> 1, bytes32(stream[end:]), bytes32(stream[end + 32:]), signer)) {
                revert WrongSigner(move.turn);
            }
            stream = stream[end + 64:];
        }
        if (move.result == 0) revert NotTerminal();
    }

    /// @dev Runs `op` on the state in `request` and writes the answer over the state. Returns its
    /// length, or the maximum when the referee refuses.
    function _call(address referee, bytes memory request, uint256 op, uint256 seat, uint256 size, bytes calldata data)
        private
        view
        returns (uint256 next)
    {
        assembly ("memory-safe") {
            let from := add(request, 32)
            // The header is written byte by byte because the state follows it directly.
            mstore8(from, op)
            mstore8(add(from, 1), seat)
            mstore8(add(from, 2), shr(8, size))
            mstore8(add(from, 3), size)
            calldatacopy(add(add(from, 4), size), data.offset, data.length)
            let ok := staticcall(CALL_GAS, referee, from, add(add(4, size), data.length), 0, 0)
            next := returndatasize()
            switch and(ok, iszero(gt(next, STATE_MAX)))
            case 0 { next := not(0) }
            default { returndatacopy(add(from, 4), 0, next) }
        }
    }

    function _result(address referee, bytes memory request, uint256 size) private view returns (uint8 code) {
        assembly ("memory-safe") {
            let from := add(request, 32)
            mstore8(from, 2)
            mstore8(add(from, 1), 0)
            mstore8(add(from, 2), shr(8, size))
            mstore8(add(from, 3), size)
            mstore(0, 0)
            code := 255
            // Yul evaluates arguments right to left, so the call is its own statement.
            let ok := staticcall(CALL_GAS, referee, from, add(4, size), 31, 1)
            if and(ok, eq(returndatasize(), 1)) { code := mload(0) }
        }
    }

    function _stateHash(bytes memory request, uint256 size) private pure returns (bytes32 hash) {
        if (size > STATE_MAX) revert WrongInitialState();
        assembly ("memory-safe") {
            hash := keccak256(add(request, 36), size)
        }
    }

    function _digest(bytes32 domain, Move memory move) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(MOVE_TYPEHASH, move))));
    }

    function _signed(bytes32 digest, uint8 parity, bytes32 r, bytes32 s, address signer) private pure returns (bool) {
        return parity < 2 && signer != address(0) && ecrecover(digest, 27 + parity, r, s) == signer;
    }
}
