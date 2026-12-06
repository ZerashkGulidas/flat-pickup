// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {Bounds} from "../src/Types.sol";

/// 리허설판처럼 unfavorableDelay를 0으로 배포하면 손님에게 불리한 변경도 바로 적용된다(2026-12-03 사용자 결정, 작업기록 3.89).
/// 본판은 7일 그대로다(Base.sol).
contract ZeroDelayTest is Base {
    function bounds() internal pure override returns (Bounds memory b) {
        b = super.bounds();
        b.unfavorableDelay = 0;
    }

    function setUp() public {
        deploy(false);
    }

    function test_links_changeAppliesImmediately() public {
        bytes memory a = bytes('{"mirrors":["https://a.example"]}');
        bytes memory b = bytes('{"mirrors":["https://b.example"]}');
        vm.startPrank(store);
        reg.setLinks(sid, a);
        reg.setLinks(sid, b);
        vm.stopPrank();
        (bytes memory active,,) = reg.linksOf(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(b)), "second change active now");
    }

    function test_pageHash_changeAppliesImmediately() public {
        vm.startPrank(store);
        reg.setPageHash(sid, keccak256("build-1"));
        reg.setPageHash(sid, keccak256("build-2"));
        vm.stopPrank();
        (bytes32 cur,,,) = reg.pageHashOf(sid);
        assertEq(uint256(cur), uint256(keccak256("build-2")), "new page version active now");
        vm.prank(store);
        reg.setPageHash(sid, keccak256("build-3"));
        (cur,,,) = reg.pageHashOf(sid);
        assertEq(uint256(cur), uint256(keccak256("build-3")), "third too");
    }

    function test_pushRemoval_appliesImmediately() public {
        vm.startPrank(store);
        reg.addPushTarget(sid, bytes("one"));
        reg.addPushTarget(sid, bytes("two"));
        reg.removePushTarget(sid, 0);
        vm.stopPrank();
        bytes[] memory t = reg.pushTargetsOf(sid);
        assertEq(t.length, 1, "removed now");
        assertEq(uint256(keccak256(t[0])), uint256(keccak256(bytes("two"))));
    }

    function test_unfavorableParams_applyImmediately() public {
        vm.prank(store);
        reg.updateParams(sid, params(4)); // 같은 값도 통과
        assertEq(reg.getBounds().unfavorableDelay, 0);
    }
}
