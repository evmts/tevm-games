// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Harness} from "./Harness.sol";
import {WasmGame} from "../src/WasmGame.sol";

/// @dev The publication contract stores bytes. It never runs them, so these tests use arbitrary
/// bytes with a WASM header rather than a real module.
contract WasmGameTest is Harness {
    event Published(bytes32 indexed moduleHash, bytes32 indexed initialStateHash, bytes module);

    bytes internal constant HEADER = hex"0061736d01000000";
    bytes32 internal constant INITIAL = keccak256(hex"000000000000000000");

    /// @dev `length` deterministic bytes that start with the WASM header.
    function _module(uint256 length, uint256 seed) internal pure returns (bytes memory module) {
        bytes memory header = HEADER;
        module = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            if (i < header.length) {
                module[i] = header[i];
            } else {
                uint256 word = uint256(keccak256(abi.encode(seed, i / 32)));
                module[i] = bytes1(uint8(word >> (8 * (i % 32))));
            }
        }
    }

    function _roundTrip(uint256 length) internal {
        bytes memory module = _module(length, length);
        WasmGame game = new WasmGame(module, INITIAL);
        bytes memory stored = game.wasm();
        eq(stored.length, length, "length");
        eq(game.size(), length, "size");
        eqBytes(stored, module, "bytes");
        ok(game.moduleHash() == keccak256(module), "module hash");
        ok(keccak256(stored) == game.moduleHash(), "stored bytes hash to the module hash");
    }

    function test_Publishes_ExactBytesAndHashes() public {
        bytes memory module = _module(700, 1);
        WasmGame game = new WasmGame(module, INITIAL);
        eqBytes(game.wasm(), module, "wasm");
        ok(game.moduleHash() == keccak256(module), "module hash");
        ok(game.initialStateHash() == INITIAL, "initial state hash");
        eq(game.size(), 700, "size");
    }

    function test_Publishes_EmitsModuleBytes() public {
        bytes memory module = _module(300, 2);
        vm.expectEmit(true, true, false, true);
        emit Published(keccak256(module), INITIAL, module);
        new WasmGame(module, INITIAL);
    }

    function test_Publishes_SmallestModule() public {
        _roundTrip(1);
        _roundTrip(19);
        _roundTrip(33);
    }

    function test_Publishes_ChunkBoundaries() public {
        _roundTrip(24575);
        _roundTrip(24576);
    }

    function test_Publishes_TwoChunks() public {
        _roundTrip(30000);
    }

    function test_DistinctModules_HaveDistinctIdentities() public {
        WasmGame a = new WasmGame(_module(64, 1), INITIAL);
        WasmGame b = new WasmGame(_module(64, 2), INITIAL);
        ok(a.moduleHash() != b.moduleHash(), "identity is the module bytes");
    }

    function test_SameModule_HasSameIdentityAtAnyAddress() public {
        bytes memory module = _module(64, 1);
        WasmGame a = new WasmGame(module, INITIAL);
        WasmGame b = new WasmGame(module, INITIAL);
        ok(address(a) != address(b), "two publications");
        ok(a.moduleHash() == b.moduleHash(), "one identity");
    }

    function test_Rejects_EmptyModule() public {
        vm.expectRevert(WasmGame.EmptyModule.selector);
        new WasmGame("", INITIAL);
    }

    function test_Rejects_ZeroInitialStateHash() public {
        bytes memory module = _module(64, 1);
        vm.expectRevert(WasmGame.EmptyInitialState.selector);
        new WasmGame(module, bytes32(0));
    }

    function test_HasNoWriteSurface() public {
        // No function changes the publication: unknown selectors and plain ETH both revert.
        WasmGame game = new WasmGame(_module(64, 1), INITIAL);
        vm.deal(address(this), 1 ether);
        (bool sent,) = address(game).call{value: 1}("");
        ok(!sent, "no receive function");
        (bool called,) = address(game).call(abi.encodeWithSignature("setWasm(bytes)", hex"00"));
        ok(!called, "no setter");
        eqBytes(game.wasm(), _module(64, 1), "unchanged");
    }
}
