// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {Params, ItemPrice} from "../src/Types.sol";

/// 보안 칸(links) 7일 지연과 취소, 선결제 끄기 즉시 적용(작업기록 3.40, 명세 2.7).
contract LinksTest is Base {
    bytes constant A = bytes('{"mirrors":["https://a.example"],"payLink":"https://pg.example/a"}');
    bytes constant B = bytes('{"mirrors":["https://evil.example"],"payLink":"https://evil.example/pay"}');

    function setUp() public {
        deploy(false);
    }

    function _links(uint64 id) internal view returns (bytes memory active, bytes memory pending, uint64 at) {
        return reg.linksOf(id);
    }

    function test_firstSet_isImmediate() public {
        vm.prank(store);
        reg.setLinks(sid, A);
        (bytes memory active, bytes memory pending, uint64 at) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(A)), "active");
        assertEq(pending.length, 0, "no pending");
        assertEq(at, 0, "no pendingAt");
    }

    function test_registerWithLinks_isImmediate() public {
        ItemPrice[] memory none = new ItemPrice[](0);
        vm.prank(bob);
        uint64 id = reg.registerWithLinks(bytes('{"v":1,"items":[]}'), none, none, 2818, bytes32(0), params(4), A);
        (bytes memory active,,) = _links(id);
        assertEq(uint256(keccak256(active)), uint256(keccak256(A)));
    }

    function test_change_waitsSevenDays() public {
        vm.prank(store);
        reg.setLinks(sid, A);
        vm.prank(store);
        reg.setLinks(sid, B);
        (bytes memory active, bytes memory pending, uint64 at) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(A)), "still A");
        assertEq(uint256(keccak256(pending)), uint256(keccak256(B)), "B pending");
        assertEq(at, uint64(block.timestamp) + 7 days, "at");
        vm.warp(block.timestamp + 7 days - 1);
        (active,,) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(A)), "A until the last second");
        vm.warp(block.timestamp + 1);
        (active, pending, at) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(B)), "B after 7 days");
        assertEq(pending.length, 0);
        assertEq(at, 0);
    }

    /// 털린 키로 바꿔도 주인이 대기 기간 안에 취소하면 손님은 원래 값으로 간다.
    function test_cancel_keepsOriginal() public {
        vm.prank(store);
        reg.setLinks(sid, A);
        vm.prank(store); // 도둑이 같은 키로 바꾼 상황
        reg.setLinks(sid, B);
        vm.warp(block.timestamp + 3 days);
        vm.prank(store); // 주인이 취소
        reg.cancelLinks(sid);
        vm.warp(block.timestamp + 30 days);
        (bytes memory active, bytes memory pending, uint64 at) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(A)), "A kept");
        assertEq(pending.length, 0);
        assertEq(at, 0);
    }

    function test_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.setLinks(sid, B);
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.cancelLinks(sid);
    }

    /// 대기 기간이 지난 변경은 다음 쓰기 때 확정되고, 그 뒤 새 변경은 다시 7일을 기다린다.
    function test_settledThenNewChange_waitsAgain() public {
        vm.prank(store);
        reg.setLinks(sid, A);
        vm.prank(store);
        reg.setLinks(sid, B);
        vm.warp(block.timestamp + 8 days);
        vm.prank(store);
        reg.setLinks(sid, A);
        (bytes memory active, bytes memory pending,) = _links(sid);
        assertEq(uint256(keccak256(active)), uint256(keccak256(B)), "B settled");
        assertEq(uint256(keccak256(pending)), uint256(keccak256(A)), "A pending again");
    }

    /// 선결제(2)만 끄는 것은 바로, 매장 결제(4)를 끄는 것은 7일 뒤.
    function test_turnOffPg_isImmediate_butInStoreIsDelayed() public {
        assertEq(reg.paramsOf(sid).payments, 7, "setup: all methods");
        Params memory p = params(5); // 토큰 + 매장
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(reg.paramsOf(sid).payments, 5, "PG off now");
        p = params(1); // 매장 결제까지 끔
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(reg.paramsOf(sid).payments, 5, "in-store removal waits");
        vm.warp(block.timestamp + 7 days);
        assertEq(reg.paramsOf(sid).payments, 1, "applied after 7 days");
    }

    /// 암호화 키: 처음은 바로, 바꾸면 7일 뒤, 취소하면 원래 키(작업기록 3.45).
    function test_encKey_firstImmediate_thenDelayed_cancellable() public {
        bytes32 k1 = keccak256("k1");
        bytes32 k2 = keccak256("k2");
        vm.prank(store);
        reg.setEncKey(sid, k1); // 등록 때 0이었으므로 바로
        (,,,, bytes32 now1,) = reg.getStore(sid);
        assertEq(uint256(now1), uint256(k1), "first set immediate");
        vm.prank(store); // 도둑이 같은 키로 바꾼 상황
        reg.setEncKey(sid, k2);
        (bytes32 a, bytes32 p, uint64 at) = reg.encKeyOf(sid);
        assertEq(uint256(a), uint256(k1), "still k1");
        assertEq(uint256(p), uint256(k2), "k2 pending");
        assertEq(at, uint64(block.timestamp) + 7 days);
        vm.warp(block.timestamp + 2 days);
        vm.prank(store); // 주인이 취소
        reg.cancelLinks(sid);
        vm.warp(block.timestamp + 30 days);
        (,,,, bytes32 now2,) = reg.getStore(sid);
        assertEq(uint256(now2), uint256(k1), "k1 kept");
        // 다시 바꾸고 기다리면 적용된다
        vm.prank(store);
        reg.setEncKey(sid, k2);
        vm.warp(block.timestamp + 7 days);
        (,,,, bytes32 now3,) = reg.getStore(sid);
        assertEq(uint256(now3), uint256(k2), "k2 after 7 days");
        (, p, at) = reg.encKeyOf(sid);
        assertEq(uint256(p), 0);
        assertEq(at, 0);
    }

    // ---------- 주문 페이지 빌드 해시(pageHash, 명세 2.7·8.2) ----------

    function test_pageHash_firstImmediate_thenDelayed_cancellable() public {
        bytes32 h1 = keccak256("build-1");
        bytes32 h2 = keccak256("build-2");
        vm.prank(store);
        reg.setPageHash(sid, h1);
        (bytes32 cur, bytes32 pend, uint64 at, uint64 since) = reg.pageHashOf(sid);
        assertEq(since, uint64(block.timestamp), "since = first set");
        uint64 t0 = since;
        assertEq(uint256(cur), uint256(h1), "first is immediate");
        assertEq(uint256(pend), 0);
        assertEq(at, 0);

        vm.prank(store);
        reg.setPageHash(sid, h2);
        (cur, pend, at, since) = reg.pageHashOf(sid);
        assertEq(uint256(cur), uint256(h1), "change waits");
        assertEq(uint256(pend), uint256(h2));
        assertEq(at, uint64(block.timestamp + 7 days));

        vm.warp(block.timestamp + 2 days);
        vm.prank(store);
        reg.cancelLinks(sid); // 보안 칸 취소 한 번으로 함께 취소
        vm.warp(block.timestamp + 30 days);
        (cur, pend, at, since) = reg.pageHashOf(sid);
        assertEq(uint256(cur), uint256(h1), "cancelled keeps original");
        assertEq(uint256(pend), 0);
        assertEq(at, 0);

        vm.prank(store);
        reg.setPageHash(sid, h2);
        vm.warp(block.timestamp + 7 days);
        (cur, pend, at, since) = reg.pageHashOf(sid);
        assertEq(uint256(cur), uint256(h2), "applies after 7 days");
        assertEq(uint256(pend), 0);
        assertTrue(since > t0, "since moves to the applied time");
        vm.prank(store);
        reg.setPageHash(sid, keccak256("build-3")); // 적용 뒤 새 변경: 저장된 since가 대기 적용 시각으로 정리된다
        (,,, uint64 since2) = reg.pageHashOf(sid);
        assertEq(since2, since, "settled since kept");
    }

    function test_pageHash_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.setPageHash(sid, keccak256("x"));
    }
}
