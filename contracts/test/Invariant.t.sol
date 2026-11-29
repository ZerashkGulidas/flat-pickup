// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {OrderEscrow} from "../src/OrderEscrow.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {DemoToken} from "../src/DemoToken.sol";
import {Vm} from "./MiniTest.sol";

/// 무작위 순서로 주문·수락·취소·준비·건넴·정산·만료·노쇼를 부른다.
contract Handler {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    OrderEscrow public esc;
    DemoToken public tok;
    address public store;
    address public alice;
    uint64 public sid;
    bytes32 public code;
    uint64[] public ids;
    uint256 public paidOut; // 컨트랙트 밖으로 나간 돈의 합(관찰용)

    constructor(OrderEscrow e, DemoToken t, address s, address a, uint64 storeId, bytes32 c) {
        (esc, tok, store, alice, sid, code) = (e, t, s, a, storeId, c);
    }

    function place(uint8 kind, uint256 sched) external {
        OrderEscrow.Payment p = OrderEscrow.Payment(kind % 3);
        uint64 pickupAt = sched % 2 == 0 ? 0 : uint64(block.timestamp + 1 hours + sched % 1 days);
        vm.prank(alice);
        try esc.placeOrder(
            OrderEscrow.PlaceArgs(
                sid, p, 0, p == OrderEscrow.Payment.Token ? 19_500 : 0, bytes32(0),
                keccak256(abi.encodePacked(code)), 1, pickupAt, ""
            )
        ) returns (uint64 id) {
            ids.push(id);
        } catch {}
    }

    function act(uint256 which, uint256 pick, uint256 dt) external {
        if (ids.length == 0) return;
        uint64 id = ids[pick % ids.length];
        vm.warp(block.timestamp + dt % 3 hours);
        uint256 w = which % 9;
        if (w == 0) { vm.prank(store); try esc.accept(id, bytes32(uint256(1))) {} catch {} }
        else if (w == 1) { vm.prank(store); try esc.markReady(id) {} catch {} }
        else if (w == 2) { vm.prank(alice); try esc.cancel(id) {} catch {} }
        else if (w == 3) { vm.prank(store); try esc.storeCancel(id) {} catch {} }
        else if (w == 4) { vm.prank(store); try esc.submitCode(id, code) {} catch {} }
        else if (w == 5) { try esc.claimRefund(id) {} catch {} }
        else if (w == 6) { try esc.claimNoShow(id) {} catch {} }
        else if (w == 7) { vm.prank(alice); try esc.confirmReceipt(id) {} catch {} }
        else { try esc.settle(id) {} catch {} }
    }

    function count() external view returns (uint256) {
        return ids.length;
    }
}

contract EscrowInvariantTest is Base {
    Handler h;

    function setUp() public {
        deploy(true);
        h = new Handler(esc, tok, store, alice, sid, CODE);
        targetContract(address(h));
    }

    /// I1·I2: 토큰 잔액 = 끝나지 않은 토큰 주문의 (음식값 + 예치금) 합. 프로토콜 몫이 없어 남는 돈도 없다.
    function invariant_balanceEqualsLocked() public view {
        uint256 open;
        uint256 n = esc.orderCount();
        for (uint64 i = 1; i <= n; ++i) {
            OrderEscrow.Order memory o = esc.getOrder(i);
            if (o.payment != OrderEscrow.Payment.Token) continue;
            if (
                o.status == OrderEscrow.Status.Paid || o.status == OrderEscrow.Status.Accepted
                    || o.status == OrderEscrow.Status.Ready || o.status == OrderEscrow.Status.Delivered
            ) open += uint256(o.foodAmount) + o.execDeposit;
        }
        assertEq(esc.totalLocked(), open, "locked == open orders");
        assertEq(tok.balanceOf(address(esc)), open, "balance == open orders");
    }

    /// I8 대응: PG·매장 결제 주문에는 금액이 없다. 총 발행량은 늘지도 줄지도 않는다.
    function invariant_supplyConserved() public view {
        uint256 n = esc.orderCount();
        for (uint64 i = 1; i <= n; ++i) {
            OrderEscrow.Order memory o = esc.getOrder(i);
            if (o.payment != OrderEscrow.Payment.Token) assertEq(o.foodAmount, 0, "no amount");
        }
        assertEq(
            tok.balanceOf(alice) + tok.balanceOf(store) + tok.balanceOf(address(esc)) + tok.balanceOf(address(this))
                + tok.balanceOf(address(h)) + tok.balanceOf(address(0)),
            tok.totalSupply(),
            "conserved"
        );
    }
}
