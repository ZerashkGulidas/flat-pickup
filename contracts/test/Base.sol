// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {MiniTest} from "./MiniTest.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {OrderEscrow} from "../src/OrderEscrow.sol";
import {DemoToken} from "../src/DemoToken.sol";
import {Params, Bounds, ItemPrice} from "../src/Types.sol";

/// 명세 1.5의 가정: 포장 19,500원, 조리 위약률 50%, 종결 호출 예치금 100원.
abstract contract Base is MiniTest {
    StoreRegistry reg;
    OrderEscrow esc;
    DemoToken tok;

    address store = address(0x5701);
    address alice = address(0xA11CE); // 손님
    address bob = address(0xB0B); // 정산을 대신 부르는 제3자
    uint64 sid;

    uint128 constant FOOD = 19_500;
    uint128 constant EXEC = 100;
    bytes32 constant CODE = keccak256("demo code 128bit+");

    function bounds() internal pure virtual returns (Bounds memory) {
        return Bounds({
            acceptWindowMin: 60,
            acceptWindowMax: 30 minutes,
            prepTimeMax: 3 hours,
            readyGraceMin: 10 minutes,
            readyGraceMax: 120 minutes,
            pickupWindowMin: 30 minutes,
            pickupWindowMax: 6 hours,
            disputeWindowMin: 10 minutes,
            disputeWindowMax: 24 hours,
            cookFeeBpsMax: 3000,
            noShowFeeBpsMax: 5000,
            bondBpsMin: 1000,
            bondBpsMax: 10_000,
            maxDaysAheadMax: 7,
            unfavorableDelay: 7 days
        });
    }

    function params(uint8 payments) internal pure returns (Params memory) {
        return Params({
            acceptWindow: 10 minutes,
            prepTime: 20 minutes,
            readyGrace: 30 minutes,
            pickupWindow: 60 minutes,
            disputeWindow: 30 minutes,
            cookFeeBps: 3000,
            noShowFeeBps: 5000,
            bondBps: 5000,
            payments: payments,
            firstPrepaidOnly: false,
            maxDaysAhead: 7,
            arbitrator: address(0)
        });
    }

    function deploy(bool tokenOn) internal {
        vm.warp(1_800_000_000);
        reg = new StoreRegistry(bounds());
        tok = new DemoToken();
        esc = new OrderEscrow(
            reg,
            OrderEscrow.Config({
                token: tokenOn ? address(tok) : address(0),
                execDeposit: EXEC,
                perOrderCap: 100_000,
                balanceCap: 5_000_000,
                newOrderDeadline: 0,
                newStoreK: 0,
                newStoreOrderCap: 30_000,
                newStoreMaxOpen: 3
            })
        );
        ItemPrice[] memory items = new ItemPrice[](1);
        items[0] = ItemPrice(1, FOOD);
        ItemPrice[] memory opts = new ItemPrice[](0);
        vm.prank(store);
        sid = reg.register(bytes(unicode'{"v":1,"items":[{"id":1,"name":"후라이드"}]}'), items, opts, 2818, bytes32(0), params(7));
        tok.mint(alice, 1_000_000);
        vm.prank(alice);
        tok.approve(address(esc), type(uint256).max);
    }

    function place(OrderEscrow.Payment p, uint64 pickupAt) internal returns (uint64) {
        vm.prank(alice);
        return esc.placeOrder(
            OrderEscrow.PlaceArgs({
                storeId: sid,
                payment: p,
                fulfil: 0,
                foodAmount: p == OrderEscrow.Payment.Token ? FOOD : 0,
                orderHash: keccak256("content"),
                codeHash: keccak256(abi.encodePacked(CODE)),
                menuVersion: 1,
                pickupAt: pickupAt,
                sealedContent: hex"00"
            })
        );
    }

    function status(uint64 id) internal view returns (uint256) {
        return uint256(esc.getOrder(id).status);
    }

    function asStore() internal {
        vm.prank(store);
    }

    function skip(uint256 s) internal {
        vm.warp(block.timestamp + s);
    }
}
