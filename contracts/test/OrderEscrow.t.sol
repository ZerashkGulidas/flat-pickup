// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {OrderEscrow} from "../src/OrderEscrow.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {Params, ItemPrice} from "../src/Types.sol";

/// 테스트 이름의 T번호는 구현 명세 1.3 전이 표의 행 번호다. 금액은 명세 1.5 분배 표와 같다.
contract TokenEscrowTest is Base {
    uint256 constant START = 1_000_000;
    OrderEscrow.Payment constant TOKEN = OrderEscrow.Payment.Token;

    function setUp() public {
        deploy(true);
    }

    function _toReady(uint64 id) internal {
        asStore();
        esc.accept(id, 0);
        asStore();
        esc.markReady(id);
    }

    function test_T01_place_locksFoodAndDeposit() public {
        uint64 id = place(TOKEN, 0);
        assertEq(status(id), 2, "Paid");
        assertEq(tok.balanceOf(address(esc)), FOOD + EXEC, "escrow balance");
        assertEq(esc.totalLocked(), FOOD + EXEC, "locked");
    }

    function test_T13_normal_customerConfirms() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        asStore();
        esc.submitCode(id, CODE);
        assertEq(status(id), 5, "Delivered");
        vm.prank(alice);
        esc.confirmReceipt(id);
        assertEq(status(id), 6, "Settled");
        assertEq(tok.balanceOf(store), 19_500, "store");
        assertEq(tok.balanceOf(alice), START - 19_500, "alice gets deposit back");
        assertEq(esc.relation(sid, alice), 1, "relation");
        assertEq(tok.balanceOf(address(esc)), 0, "escrow empty");
    }

    function test_T14_normal_thirdPartySettlesAfterWindow() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        asStore();
        esc.submitCode(id, CODE);
        vm.expectRevert();
        esc.settle(id); // 이의 기간 안
        skip(30 minutes + 1);
        vm.prank(bob);
        esc.settle(id);
        assertEq(tok.balanceOf(store), 19_500, "store");
        assertEq(tok.balanceOf(bob), 100, "caller gets deposit");
        assertEq(tok.balanceOf(alice), START - 19_600, "alice");
    }

    function test_T03_cancelBeforeAccept() public {
        uint64 id = place(TOKEN, 0);
        vm.prank(alice);
        esc.cancel(id);
        assertEq(status(id), 7, "Refunded");
        assertEq(tok.balanceOf(alice), START, "alice full 19,600");
    }

    function test_T04_acceptTimeout() public {
        uint64 id = place(TOKEN, 0);
        vm.expectRevert();
        esc.claimRefund(id);
        skip(10 minutes + 1);
        asStore();
        vm.expectRevert();
        esc.accept(id, 0); // 수락 제한이 지나면 수락할 수 없다
        vm.prank(bob);
        esc.claimRefund(id);
        assertEq(tok.balanceOf(alice), START - 100, "alice 19,500");
        assertEq(tok.balanceOf(bob), 100, "caller 100");
    }

    function test_T06_scheduledFreeCancel() public {
        uint64 id = place(TOKEN, uint64(block.timestamp + 2 hours));
        asStore();
        esc.accept(id, 0);
        vm.prank(alice);
        esc.cancel(id); // pickupAt − 준비 시간 전
        assertEq(tok.balanceOf(alice), START, "full");
        assertEq(tok.balanceOf(store), 0, "store 0");
    }

    function test_T07_cookCancel() public {
        uint64 id = place(TOKEN, 0);
        asStore();
        esc.accept(id, 0);
        vm.prank(alice);
        esc.cancel(id);
        // 조리 중 취소 위약률 30%(첫 관계 노쇼 몫 50%와 따로, 작업기록 3.48)
        assertEq(tok.balanceOf(store), 5_850, "store 5,850");
        assertEq(tok.balanceOf(alice), START - 5_850, "alice 13,750 back");
    }

    function test_T07b_scheduledLateCancelPaysCookFee() public {
        uint64 pickupAt = uint64(block.timestamp + 2 hours);
        uint64 id = place(TOKEN, pickupAt);
        asStore();
        esc.accept(id, 0);
        vm.warp(pickupAt - 10 minutes); // 준비 시간(20분) 안으로 들어옴
        vm.prank(alice);
        esc.cancel(id);
        assertEq(tok.balanceOf(store), 5_850, "store 5,850");
    }

    function test_T08_storeCancel() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        asStore();
        esc.storeCancel(id);
        assertEq(tok.balanceOf(alice), START, "alice 19,600");
    }

    function test_T10_readyTimeout() public {
        uint64 id = place(TOKEN, 0);
        asStore();
        esc.accept(id, 0);
        skip(50 minutes); // 준비 시간 20분 + 유예 30분
        vm.expectRevert();
        esc.claimRefund(id);
        skip(1);
        vm.prank(bob);
        esc.claimRefund(id);
        assertEq(tok.balanceOf(alice), START - 100, "alice 19,500");
        assertEq(tok.balanceOf(bob), 100, "caller");
    }

    function test_T11_badCodeReverts() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        asStore();
        vm.expectRevert(OrderEscrow.BadCode.selector);
        esc.submitCode(id, keccak256("guess"));
    }

    function test_T11_onlyStoreSubmitsCode() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        vm.prank(bob);
        vm.expectRevert(OrderEscrow.NotStore.selector);
        esc.submitCode(id, CODE);
    }

    function test_T12_noShowFirstRelation() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        skip(60 minutes);
        vm.expectRevert();
        esc.claimNoShow(id);
        skip(1);
        vm.prank(bob);
        esc.claimNoShow(id);
        assertEq(status(id), 8, "NoShow");
        assertEq(tok.balanceOf(store), 9_750, "store 9,750");
        assertEq(tok.balanceOf(alice), START - 19_600 + 9_750, "alice 9,750 back");
        assertEq(tok.balanceOf(bob), 100, "caller");
    }

    function test_T09_markReadyOnlyBeforeReadyDeadline() public {
        uint64 id = place(TOKEN, 0);
        asStore();
        esc.accept(id, 0);
        (,, uint64 tReady,,) = esc.deadlines(id);
        vm.warp(tReady + 1);
        asStore();
        vm.expectRevert(abi.encodeWithSelector(OrderEscrow.TooLate.selector, tReady));
        esc.markReady(id);
        // 늦은 가게도 코드를 찍어 건넬 수는 있다. 노쇼 청구만 못 한다
        asStore();
        esc.submitCode(id, CODE);
        assertEq(status(id), 5, "Delivered");
    }

    function test_T12_noShowKnownCustomer() public {
        uint64 first = place(TOKEN, 0);
        _toReady(first);
        asStore();
        esc.submitCode(first, CODE);
        vm.prank(alice);
        esc.confirmReceipt(first);
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        skip(60 minutes + 1);
        vm.prank(bob);
        esc.claimNoShow(id);
        assertEq(tok.balanceOf(store), 19_500 * 2, "store gets full food");
    }

    function test_T12_noShowWaitsForPickupAt() public {
        uint64 pickupAt = uint64(block.timestamp + 3 hours);
        uint64 id = place(TOKEN, pickupAt);
        _toReady(id); // 가게가 준비 완료를 일찍 눌러도
        skip(61 minutes);
        vm.expectRevert();
        esc.claimNoShow(id); // 예약 시각 + 픽업 제한 전에는 노쇼가 아니다
        vm.warp(pickupAt + 60 minutes + 1);
        esc.claimNoShow(id);
        assertEq(status(id), 8, "NoShow");
    }

    function test_T17_refundAfterSettle() public {
        uint64 id = place(TOKEN, 0);
        _toReady(id);
        asStore();
        esc.submitCode(id, CODE);
        vm.prank(alice);
        esc.confirmReceipt(id);
        vm.prank(store);
        tok.approve(address(esc), 2_000);
        asStore();
        esc.refundAfterSettle(id, 2_000);
        assertEq(tok.balanceOf(store), 17_500, "store after voluntary refund");
    }

    function test_staleMenuReverts() public {
        ItemPrice[] memory items = new ItemPrice[](1);
        items[0] = ItemPrice(1, 21_000);
        ItemPrice[] memory none = new ItemPrice[](0);
        vm.prank(store);
        reg.setPrices(sid, items, none);
        vm.expectRevert(abi.encodeWithSelector(OrderEscrow.StaleMenu.selector, uint32(2)));
        place(TOKEN, 0);
    }

    function test_overOrderCapReverts() public {
        vm.prank(alice);
        vm.expectRevert(OrderEscrow.OverOrderCap.selector);
        esc.placeOrder(
            OrderEscrow.PlaceArgs(sid, TOKEN, 0, 100_001, bytes32(0), keccak256(abi.encodePacked(CODE)), 1, 0, "")
        );
    }

    function test_badPickupTimeReverts() public {
        vm.expectRevert(OrderEscrow.BadPickupTime.selector);
        place(TOKEN, uint64(block.timestamp + 8 days));
    }

    function test_noProtocolCut_anyPath() public {
        // 프로토콜 몫이 없다: 어느 경로든 끝나면 컨트랙트 잔액이 0이다(불변식 I5)
        uint64 a = place(TOKEN, 0);
        uint64 b = place(TOKEN, 0);
        uint64 c = place(TOKEN, 0);
        vm.prank(alice);
        esc.cancel(a);
        asStore();
        esc.accept(b, 0);
        vm.prank(alice);
        esc.cancel(b);
        _toReady(c);
        skip(61 minutes);
        esc.claimNoShow(c);
        assertEq(tok.balanceOf(address(esc)), 0, "nothing left");
        assertEq(esc.totalLocked(), 0, "locked 0");
    }

    function test_menuBodyRoundTrip() public view {
        bytes memory b = reg.menuBody(sid);
        assertTrue(keccak256(b) == keccak256(bytes(unicode'{"v":1,"items":[{"id":1,"name":"후라이드"}]}')), "menu");
    }
}

contract NewStoreLimitTest is Base {
    function setUp() public {
        deploy(true);
        esc = new OrderEscrow(
            reg,
            OrderEscrow.Config({
                token: address(tok),
                execDeposit: EXEC,
                perOrderCap: 100_000,
                balanceCap: 5_000_000,
                newOrderDeadline: 0,
                newStoreK: 1,
                newStoreOrderCap: 30_000,
                newStoreMaxOpen: 1
            })
        );
        vm.prank(alice);
        tok.approve(address(esc), type(uint256).max);
    }

    function test_newStoreMaxOpen() public {
        place(OrderEscrow.Payment.Token, 0);
        vm.expectRevert(OrderEscrow.NewStoreLimit.selector);
        place(OrderEscrow.Payment.Token, 0);
    }

    function test_limitLiftsAfterKTrustedOrders() public {
        uint64 id = place(OrderEscrow.Payment.Token, 0);
        asStore();
        esc.accept(id, 0);
        asStore();
        esc.submitCode(id, CODE);
        vm.prank(alice);
        esc.confirmReceipt(id);
        assertEq(esc.trustedCount(sid), 1, "trusted");
        place(OrderEscrow.Payment.Token, 0);
        place(OrderEscrow.Payment.Token, 0); // 한도가 풀려 동시에 둘
    }
}

/// MVP 배포: 토큰 주소 0. PG와 매장 결제만, 체인에 돈이 없다(명세 0장).
contract MvpModeTest is Base {
    OrderEscrow.Payment constant PG = OrderEscrow.Payment.PG;
    OrderEscrow.Payment constant INSTORE = OrderEscrow.Payment.InStore;

    function setUp() public {
        deploy(false);
    }

    function test_tokenDisabled() public {
        vm.expectRevert(OrderEscrow.PaymentNotAllowed.selector);
        place(OrderEscrow.Payment.Token, 0);
    }

    function test_nonTokenAmountMustBeZero() public {
        vm.prank(alice);
        vm.expectRevert(OrderEscrow.NonZeroAmount.selector);
        esc.placeOrder(OrderEscrow.PlaceArgs(sid, PG, 0, 19_500, bytes32(0), bytes32(uint256(1)), 1, 0, ""));
    }

    function test_T11_inStore_settlesOnCode() public {
        uint64 id = place(INSTORE, 0);
        assertEq(status(id), 1, "Placed");
        asStore();
        esc.accept(id, 0);
        asStore();
        esc.markReady(id);
        asStore();
        esc.submitCode(id, CODE);
        assertEq(status(id), 6, "Settled");
        assertEq(esc.relation(sid, alice), 1, "relation counts for in-store");
        assertEq(esc.trustedCount(sid), 0, "trusted counts token only");
    }

    // 주문 때 고정한 운영 값(snap)이 가게의 운영 값과 모든 칸에서 같다. placeOrder가 첫 슬롯을 한 번에 쓰므로(작업기록 3.95) 칸마다 다른 값으로 본다.
    function test_snapshot_allFields() public {
        Params memory p = Params({
            acceptWindow: 7 minutes + 1, prepTime: 2 hours + 3, readyGrace: 45 minutes + 5, pickupWindow: 5 hours + 7,
            disputeWindow: 23 hours + 11, cookFeeBps: 2999, noShowFeeBps: 4997, bondBps: 9991, payments: 6,
            firstPrepaidOnly: false, maxDaysAhead: 5, arbitrator: address(0)
        });
        _snapshotCase(p);
        p.firstPrepaidOnly = true;
        p.payments = 7;
        p.arbitrator = address(0xA7B1);
        p.maxDaysAhead = 7;
        p.acceptWindow = 30 minutes;
        _snapshotCase(p);
    }

    function _snapshotCase(Params memory p) private {
        ItemPrice[] memory items = new ItemPrice[](1);
        items[0] = ItemPrice(1, FOOD);
        address owner = address(uint160(0x5000 + uint160(p.payments)));
        vm.prank(owner);
        uint64 s2 = reg.register(bytes('{"v":1}'), items, new ItemPrice[](0), 2818, bytes32(0), p);
        vm.prank(address(0xC0FFEE));
        uint64 id = esc.placeOrder(OrderEscrow.PlaceArgs(s2, PG, 0, 0, keccak256("c"), keccak256("k"), 1, 0, hex"00"));
        assertTrue(keccak256(abi.encode(esc.getOrder(id).snap)) == keccak256(abi.encode(reg.paramsOf(s2))), "snap == params");
        Params memory q = esc.getOrder(id).snap;
        assertEq(q.acceptWindow, p.acceptWindow, "acceptWindow");
        assertEq(q.maxDaysAhead, p.maxDaysAhead, "maxDaysAhead");
        assertTrue(q.arbitrator == p.arbitrator, "arbitrator");
        assertTrue(q.firstPrepaidOnly == p.firstPrepaidOnly, "firstPrepaidOnly");
        // 그 주문의 다른 칸을 건드리지 않았다
        assertTrue(esc.getOrder(id).customer == address(0xC0FFEE), "customer");
        assertTrue(esc.getOrder(id).codeHash == keccak256("k"), "codeHash");
    }

    // 3-3: 첫 손님 선결제만(가게 선택, 기본 꺼짐, 켜고 끄기 바로 적용, 작업기록 3.49)
    function test_firstPrepaidOnly_blocksInStoreForNewCustomerOnly() public {
        Params memory p = params(7); // 시험 가게는 7로 등록돼 있다. 결제 방식은 그대로 두고 스위치만 켠다
        p.firstPrepaidOnly = true;
        vm.prank(store);
        reg.updateParams(sid, p);
        assertTrue(reg.paramsOf(sid).firstPrepaidOnly, "applied now");
        vm.expectRevert(OrderEscrow.PaymentNotAllowed.selector);
        place(INSTORE, 0);
        uint64 id = place(PG, 0); // 선결제는 된다
        asStore();
        esc.accept(id, keccak256("pg-ref"));
        asStore();
        esc.markReady(id);
        asStore();
        esc.submitCode(id, CODE);
        assertEq(esc.relation(sid, alice), 1, "now a regular");
        uint64 j = place(INSTORE, 0); // 정산 주문이 생긴 손님은 매장 결제도 된다
        assertEq(status(j), 1, "Placed");
    }

    function test_firstPrepaidOnly_toggleImmediateBothWays() public {
        Params memory p = params(7);
        p.firstPrepaidOnly = true;
        vm.prank(store);
        reg.updateParams(sid, p);
        p.firstPrepaidOnly = false;
        vm.prank(store);
        reg.updateParams(sid, p);
        assertTrue(!reg.paramsOf(sid).firstPrepaidOnly, "off now");
        place(INSTORE, 0);
    }

    function test_firstPrepaidOnly_needsAPrepaidMethod() public {
        Params memory p = params(4);
        p.firstPrepaidOnly = true;
        vm.prank(store);
        vm.expectRevert(StoreRegistry.NoPayment.selector);
        reg.updateParams(sid, p);
    }

    function test_T05_pgAcceptConfirmsPayment_T07_cookCancelOwes7000() public {
        uint64 id = place(PG, 0);
        asStore();
        esc.accept(id, keccak256("pg-ref"));
        assertTrue(esc.getOrder(id).paidConfirmed, "paid confirmed");
        vm.prank(alice);
        esc.cancel(id);
        assertEq(esc.getOrder(id).refundOwedBps, 7000, "owes 70%");
        asStore();
        esc.markRefunded(id, keccak256("pg-refund"));
        asStore();
        vm.expectRevert(OrderEscrow.NothingOwed.selector);
        esc.markRefunded(id, 0);
    }

    function test_T02_confirmPaid_T04_timeoutOwesFull() public {
        uint64 id = place(PG, 0);
        asStore();
        esc.confirmPaid(id, keccak256("pg"));
        assertEq(status(id), 2, "Paid");
        skip(10 minutes + 1);
        esc.claimRefund(id);
        assertEq(esc.getOrder(id).refundOwedBps, 10_000, "owes full");
    }

    function test_T03_pgUnconfirmedCancelOwesNothing() public {
        uint64 id = place(PG, 0);
        vm.prank(alice);
        esc.cancel(id);
        assertEq(esc.getOrder(id).refundOwedBps, 0, "unknown payment, nothing recorded");
    }

    function test_T12_pgNoShowFirstOwesHalf() public {
        uint64 id = place(PG, 0);
        asStore();
        esc.accept(id, keccak256("pg"));
        asStore();
        esc.markReady(id);
        skip(61 minutes);
        vm.prank(alice); // 손님도 부를 수 있다(가게가 안 부르고 버틸 때)
        esc.claimNoShow(id);
        assertEq(esc.getOrder(id).refundOwedBps, 5000, "first relation: refund 50%");
    }

    function test_noTokenEverMoves() public {
        uint64 a = place(PG, 0);
        uint64 b = place(INSTORE, 0);
        asStore();
        esc.accept(a, keccak256("x"));
        asStore();
        esc.storeCancel(b);
        assertEq(tok.balanceOf(address(esc)), 0, "I8");
        assertEq(esc.getOrder(a).foodAmount, 0, "no amount on chain");
    }
}

contract RegistryParamsTest is Base {
    function setUp() public {
        deploy(true);
    }

    function test_favorableChangeImmediate() public {
        Params memory p = params(7);
        p.disputeWindow = 60 minutes; // 연장: 유리
        p.cookFeeBps = 2000; // 인하: 유리
        p.noShowFeeBps = 4000; // 인하: 유리
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(reg.paramsOf(sid).cookFeeBps, 2000, "applied now");
        assertEq(reg.paramsOf(sid).noShowFeeBps, 4000, "applied now");
    }

    function test_unfavorableChangeDelayed7Days() public {
        Params memory p = params(7);
        p.disputeWindow = 15 minutes; // 단축: 불리
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(reg.paramsOf(sid).disputeWindow, 30 minutes, "not yet");
        skip(7 days);
        assertEq(reg.paramsOf(sid).disputeWindow, 15 minutes, "after 7 days");
    }

    function test_runningOrderKeepsSnapshot() public {
        uint64 id = place(OrderEscrow.Payment.Token, 0);
        Params memory p = params(7);
        p.cookFeeBps = 0;
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(esc.getOrder(id).snap.cookFeeBps, 3000, "snapshot");
    }

    function test_outOfBoundsReverts() public {
        Params memory p = params(7);
        p.cookFeeBps = 4000; // 조리 중 취소 상한 30%(예시) 위
        vm.prank(store);
        vm.expectRevert(abi.encodeWithSelector(StoreRegistry.OutOfBounds.selector, uint8(5)));
        reg.updateParams(sid, p);
        p = params(7);
        p.noShowFeeBps = 6000; // 첫 관계 노쇼 상한 50%(예시) 위
        vm.prank(store);
        vm.expectRevert(abi.encodeWithSelector(StoreRegistry.OutOfBounds.selector, uint8(9)));
        reg.updateParams(sid, p);
    }

    function test_noShowFeeRaiseDelayed7Days() public {
        Params memory p = params(7);
        p.noShowFeeBps = 4000;
        vm.prank(store);
        reg.updateParams(sid, p); // 인하: 바로
        p.noShowFeeBps = 5000; // 인상: 불리
        vm.prank(store);
        reg.updateParams(sid, p);
        assertEq(reg.paramsOf(sid).noShowFeeBps, 4000, "not yet");
        skip(7 days);
        assertEq(reg.paramsOf(sid).noShowFeeBps, 5000, "after 7 days");
    }

    function test_onlyOwnerUpdates() public {
        vm.prank(bob);
        vm.expectRevert(StoreRegistry.NotStore.selector);
        reg.setActive(sid, false);
    }

    function test_storesByRegion() public view {
        uint64[] memory ids = reg.storesByRegion(2818, 0, 10);
        assertEq(ids.length, 1, "one store");
        assertEq(ids[0], sid, "id");
    }
}
