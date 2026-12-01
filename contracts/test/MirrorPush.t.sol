// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {ItemPrice} from "../src/Types.sol";

/// 미러 주소의 첫 가게(storeByMirror)와 웹 푸시 받을 곳(작업기록 3.62).
contract MirrorPushTest is Base {
    bytes32 constant M = keccak256("https://haneulsol.pages.dev");
    bytes constant T = bytes('{"e":"https://push.example/abc","k":"p256dh","a":"auth","v":{"x":"x","y":"y","d":"d"}}');

    function setUp() public {
        deploy(false);
    }

    function other() internal returns (uint64 id) {
        ItemPrice[] memory none = new ItemPrice[](0);
        vm.prank(bob);
        id = reg.register(bytes('{"v":1,"items":[]}'), none, none, 2818, bytes32(0), params(4));
    }

    function test_claimMirror_firstWins() public {
        vm.prank(store);
        reg.claimMirror(sid, M);
        assertEq(reg.storeByMirror(M), sid, "claimed");
        uint64 b = other();
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(StoreRegistry.MirrorTaken.selector, sid));
        reg.claimMirror(b, M);
        assertEq(reg.storeByMirror(M), sid, "first store stays");
    }

    function test_claimMirror_sameStoreIsNoop() public {
        vm.prank(store);
        reg.claimMirror(sid, M);
        vm.prank(store);
        reg.claimMirror(sid, M);
        assertEq(reg.storeByMirror(M), sid);
    }

    function test_claimMirror_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.claimMirror(sid, M);
    }

    function test_claimMirror_rejectsZeroKey() public {
        vm.prank(store);
        vm.expectRevert(abi.encodeWithSelector(StoreRegistry.MirrorTaken.selector, uint64(0)));
        reg.claimMirror(sid, bytes32(0));
    }

    function test_claimMirror_oncePerStore() public {
        vm.prank(store);
        reg.claimMirror(sid, M);
        assertEq(uint256(reg.mirrorOf(sid)), uint256(M));
        vm.prank(store);
        vm.expectRevert(StoreRegistry.MirrorAlreadyClaimed.selector);
        reg.claimMirror(sid, keccak256("https://other.pages.dev"));
    }

    function test_claimMirror_unclaimedIsZero() public view {
        assertEq(reg.storeByMirror(keccak256("https://nobody.pages.dev")), 0);
    }

    function test_pushTargets_addAndRead() public {
        vm.prank(store);
        reg.addPushTarget(sid, T);
        vm.prank(store);
        reg.addPushTarget(sid, bytes("second"));
        bytes[] memory t = reg.pushTargetsOf(sid);
        assertEq(t.length, 2);
        assertEq(uint256(keccak256(t[0])), uint256(keccak256(T)), "first");
        assertEq(uint256(keccak256(t[1])), uint256(keccak256(bytes("second"))), "second");
    }

    function test_pushTargets_capAndSize() public {
        for (uint256 i; i < 8; ++i) {
            vm.prank(store);
            reg.addPushTarget(sid, T);
        }
        vm.prank(store);
        vm.expectRevert(StoreRegistry.TooManyPushTargets.selector);
        reg.addPushTarget(sid, T);
        uint64 b = other();
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.BadPushTarget.selector);
        reg.addPushTarget(b, "");
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.BadPushTarget.selector);
        reg.addPushTarget(b, new bytes(1025));
        vm.prank(bob);
        reg.addPushTarget(b, new bytes(1024));
        assertEq(reg.pushTargetsOf(b).length, 1);
    }

    // 받을 곳 빼기(작업기록 3.72): 7일 뒤 적용, 그동안 목록에 남고 예정이 공개된다, cancelLinks로 취소, 빠진 칸은 다시 쓴다
    function test_pushTargets_removeAfterDelay() public {
        vm.prank(store);
        reg.addPushTarget(sid, T);
        vm.prank(store);
        reg.addPushTarget(sid, bytes("second"));
        vm.prank(store);
        reg.removePushTarget(sid, 0);
        (, uint64[] memory at) = reg.pushSlotsOf(sid);
        assertEq(at[0], block.timestamp + 7 days, "removal scheduled");
        assertEq(reg.pushRemovalPendingAt(sid), block.timestamp + 7 days, "pending visible");
        assertEq(reg.pushTargetsOf(sid).length, 2, "still listed during the delay");
        skip(7 days);
        bytes[] memory t = reg.pushTargetsOf(sid);
        assertEq(t.length, 1, "removed after the delay");
        assertEq(uint256(keccak256(t[0])), uint256(keccak256(bytes("second"))));
        assertEq(reg.pushRemovalPendingAt(sid), 0, "no longer pending");
        // 빠진 칸을 다시 쓴다
        vm.prank(store);
        reg.addPushTarget(sid, bytes("third"));
        (bytes[] memory all, uint64[] memory at2) = reg.pushSlotsOf(sid);
        assertEq(all.length, 2, "slot reused");
        assertEq(at2[0], 0);
        assertEq(uint256(keccak256(all[0])), uint256(keccak256(bytes("third"))));
    }

    function test_pushTargets_removalCancelledWithLinks() public {
        vm.prank(store);
        reg.addPushTarget(sid, T);
        vm.prank(store);
        reg.removePushTarget(sid, 0);
        vm.prank(store);
        reg.cancelLinks(sid);
        assertEq(reg.pushRemovalPendingAt(sid), 0, "cancelled");
        skip(8 days);
        assertEq(reg.pushTargetsOf(sid).length, 1, "kept");
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.removePushTarget(sid, 0);
        vm.prank(store);
        vm.expectRevert(StoreRegistry.BadPushTarget.selector);
        reg.removePushTarget(sid, 5);
    }

    function test_pushTargets_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.addPushTarget(sid, T);
        assertEq(reg.pushTargetsOf(sid).length, 0);
    }
}
