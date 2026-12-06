// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Params, PaymentBits} from "./Types.sol";
import {StoreRegistry} from "./StoreRegistry.sol";

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// 포장 주문의 상태 기계(구현 명세 1장)와 토큰 예치·분배, PG 환불 의무 기록(명세 2.8).
/// 상태 기계는 하나, 결제 방식은 셋(토큰 에스크로, PG 선결제, 매장 결제)이다.
/// 토큰에서만 컨트랙트가 돈을 옮기고, PG는 손님 몫을 비율로 기록하며, 매장 결제는 옮길 돈이 없다.
/// 관리자 키가 없고 프로토콜 몫은 0이다. 배달·이의(DisputeModule)는 확장이라 이 시연판에 없다.
contract OrderEscrow {
    enum Payment {
        Token,
        PG,
        InStore
    }

    enum Status {
        None,
        Placed,
        Paid,
        Accepted,
        Ready,
        Delivered,
        Settled,
        Refunded,
        NoShow
    }

    enum Reason {
        CustomerCancel,
        CookCancel,
        StoreCancel,
        AcceptTimeout,
        ReadyTimeout
    }

    struct Order {
        uint64 storeId;
        address customer;
        Payment payment;
        Status status;
        bool firstRelation; // 주문 때 그 가게와 손님 사이에 정산 주문이 없었다
        bool paidConfirmed; // PG: 가게가 결제를 확인했다
        bool refundMarked; // PG: 가게가 환불 의무를 이행했다고 표시했다
        uint16 refundOwedBps; // PG: 가게가 PG에서 돌려줘야 할 비율
        uint128 foodAmount; // 토큰만 평문, 그 밖은 0
        uint128 execDeposit; // 종결 호출 예치금, 토큰만
        bytes32 orderHash;
        bytes32 codeHash;
        uint32 menuVersion;
        uint64 placedAt;
        uint64 placedBlock;
        uint64 pickupAt; // 0이면 즉시 주문
        uint64 acceptedAt;
        uint64 readyAt;
        uint64 deliveredAt;
        Params snap;
    }

    struct PlaceArgs {
        uint64 storeId;
        Payment payment;
        uint8 fulfil; // 0 = 포장. 배달은 확장
        uint128 foodAmount;
        bytes32 orderHash;
        bytes32 codeHash;
        uint32 menuVersion;
        uint64 pickupAt;
        bytes sealedContent; // 가게 공개키로 암호화한 주문 내용(명세 2.3)
    }

    /// 배포 때 정하는 값(명세 2.6). 배포 뒤 바꿀 수 없다.
    struct Config {
        address token; // 0이면 토큰 에스크로 꺼짐(MVP)
        uint128 execDeposit;
        uint128 perOrderCap;
        uint128 balanceCap;
        uint64 newOrderDeadline; // 0이면 없음
        uint32 newStoreK;
        uint128 newStoreOrderCap;
        uint32 newStoreMaxOpen;
    }

    uint16 internal constant BPS = 10_000;

    StoreRegistry public immutable registry;
    address public immutable token;
    uint128 public immutable execDeposit;
    uint128 public immutable perOrderCap;
    uint128 public immutable balanceCap;
    uint64 public immutable newOrderDeadline;
    uint32 public immutable newStoreK;
    uint128 public immutable newStoreOrderCap;
    uint32 public immutable newStoreMaxOpen;

    uint64 public orderCount;
    uint256 public totalLocked; // 토큰: 끝나지 않은 주문의 음식값 + 예치금 합
    mapping(uint64 => Order) internal orders;
    mapping(uint64 => uint64[]) internal storeOrders;
    mapping(address => uint64[]) internal customerOrders;
    mapping(uint64 => mapping(address => uint32)) public relation;
    mapping(uint64 => uint32) public trustedCount;
    mapping(uint64 => mapping(address => bool)) internal trustedSeen;
    mapping(uint64 => uint32) public openTokenOrders;
    uint256 private locked = 1;

    event OrderPlaced(
        uint64 indexed orderId,
        uint64 indexed storeId,
        address indexed customer,
        Payment payment,
        uint64 pickupAt,
        bytes sealedContent
    );
    event PaymentConfirmed(uint64 indexed orderId, bytes32 pgRef);
    event Accepted(uint64 indexed orderId);
    event Ready(uint64 indexed orderId);
    event Delivered(uint64 indexed orderId);
    event Settled(uint64 indexed orderId, uint256 storeAmt, address caller);
    event Refunded(uint64 indexed orderId, Reason reason, uint256 customerAmt, uint256 storeAmt);
    event NoShowClaimed(uint64 indexed orderId, bool firstRelation, uint256 storeAmt, uint256 customerAmt);
    event RefundOwed(uint64 indexed orderId, uint16 refundBps, Reason reason, bool noShow);
    event RefundMarked(uint64 indexed orderId, bytes32 pgRef);
    event RefundAfterSettle(uint64 indexed orderId, uint256 amount);

    error NotStore();
    error NotCustomer();
    error BadStatus(Status now);
    error TooEarly(uint64 at);
    error TooLate(uint64 at);
    error StoreInactive();
    error PaymentNotAllowed();
    error NotSupported();
    error StaleMenu(uint32 current);
    error BadPickupTime();
    error NonZeroAmount();
    error ZeroAmount();
    error OverOrderCap();
    error OverBalanceCap();
    error NewStoreLimit();
    error OrdersClosed();
    error BadCode();
    error NothingOwed();
    error TransferFailed();
    error Reentrancy();

    constructor(StoreRegistry reg, Config memory c) {
        registry = reg;
        token = c.token;
        execDeposit = c.token == address(0) ? 0 : c.execDeposit;
        perOrderCap = c.perOrderCap;
        balanceCap = c.balanceCap;
        newOrderDeadline = c.newOrderDeadline;
        newStoreK = c.newStoreK;
        newStoreOrderCap = c.newStoreOrderCap;
        newStoreMaxOpen = c.newStoreMaxOpen;
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    modifier onlyStore(uint64 orderId) {
        if (registry.ownerOf(orders[orderId].storeId) != msg.sender) revert NotStore();
        _;
    }

    modifier onlyCustomer(uint64 orderId) {
        if (orders[orderId].customer != msg.sender) revert NotCustomer();
        _;
    }

    // ---------- 1.3 표 1번: 주문 ----------

    function placeOrder(PlaceArgs calldata a) external nonReentrant returns (uint64 orderId) {
        Params memory p = _checkPlace(a);
        orderId = ++orderCount;
        Order storage o = orders[orderId];
        o.storeId = a.storeId;
        o.customer = msg.sender;
        o.payment = a.payment;
        o.status = a.payment == Payment.Token ? Status.Paid : Status.Placed;
        o.firstRelation = relation[a.storeId][msg.sender] == 0;
        o.orderHash = a.orderHash;
        o.codeHash = a.codeHash;
        o.menuVersion = a.menuVersion;
        o.placedAt = uint64(block.timestamp);
        o.placedBlock = uint64(block.number);
        o.pickupAt = a.pickupAt;
        _snapshot(o.snap, p);
        storeOrders[a.storeId].push(orderId);
        customerOrders[msg.sender].push(orderId);
        if (a.payment == Payment.Token) {
            // 토큰 주문만 금액 칸을 쓴다(그 밖은 _checkPlace가 0을 강제). 빈 칸에 0을 다시 쓰는 가스를 아낀다(작업기록 3.95)
            o.foodAmount = a.foodAmount;
            o.execDeposit = execDeposit;
            uint256 amount = uint256(a.foodAmount) + execDeposit;
            totalLocked += amount;
            openTokenOrders[a.storeId] += 1;
            _pull(msg.sender, amount);
        }
        emit OrderPlaced(orderId, a.storeId, msg.sender, a.payment, a.pickupAt, a.sealedContent);
    }

    /// 주문 때 운영 값을 주문에 고정한다(Order.snap). 중재자(확장)가 없으면 그 칸(둘째 슬롯)을 쓰지 않고, 첫 슬롯(중재자 뺀 29바이트)은
    /// 한 번에 쓴다. 필드를 하나씩 복사하거나 빈 칸에 0을 다시 쓰는 가스를 아낀다(placeOrder 중앙값 약 7.8천 가스, 작업기록 3.95).
    /// 필드 순서·폭은 Types.sol Params와 같아야 한다. 시험: OrderEscrow.t.sol test_snapshot_allFields.
    function _snapshot(Params storage s, Params memory p) private {
        assembly ("memory-safe") {
            let w := and(mload(p), 0xffffffff) // acceptWindow
            w := or(w, shl(32, and(mload(add(p, 0x20)), 0xffffffff))) // prepTime
            w := or(w, shl(64, and(mload(add(p, 0x40)), 0xffffffff))) // readyGrace
            w := or(w, shl(96, and(mload(add(p, 0x60)), 0xffffffff))) // pickupWindow
            w := or(w, shl(128, and(mload(add(p, 0x80)), 0xffffffff))) // disputeWindow
            w := or(w, shl(160, and(mload(add(p, 0xa0)), 0xffff))) // cookFeeBps
            w := or(w, shl(176, and(mload(add(p, 0xc0)), 0xffff))) // noShowFeeBps
            w := or(w, shl(192, and(mload(add(p, 0xe0)), 0xffff))) // bondBps
            w := or(w, shl(208, and(mload(add(p, 0x100)), 0xff))) // payments
            w := or(w, shl(216, iszero(iszero(mload(add(p, 0x120)))))) // firstPrepaidOnly
            w := or(w, shl(224, and(mload(add(p, 0x140)), 0xff))) // maxDaysAhead
            sstore(s.slot, w)
        }
        if (p.arbitrator != address(0)) s.arbitrator = p.arbitrator;
    }

    function _checkPlace(PlaceArgs calldata a) private view returns (Params memory p) {
        if (!registry.isActive(a.storeId)) revert StoreInactive();
        if (a.fulfil != 0) revert NotSupported();
        p = registry.paramsOf(a.storeId);
        if (p.payments & _bit(a.payment) == 0) revert PaymentNotAllowed();
        if (a.payment == Payment.Token && token == address(0)) revert PaymentNotAllowed();
        // 첫 손님 선결제만(가게 선택, 기본 꺼짐): 그 가게와 정산 주문이 없는 손님의 매장 결제를 받지 않는다(작업기록 3.49)
        if (p.firstPrepaidOnly && a.payment == Payment.InStore && relation[a.storeId][msg.sender] == 0) revert PaymentNotAllowed();
        uint32 v = registry.menuVersionOf(a.storeId);
        if (a.menuVersion != v) revert StaleMenu(v);
        if (a.pickupAt != 0) {
            if (a.pickupAt <= block.timestamp || a.pickupAt > block.timestamp + uint256(p.maxDaysAhead) * 1 days) {
                revert BadPickupTime();
            }
        }
        if (newOrderDeadline != 0 && block.timestamp > newOrderDeadline) revert OrdersClosed();
        if (a.payment != Payment.Token) {
            if (a.foodAmount != 0) revert NonZeroAmount();
            return p;
        }
        if (a.foodAmount == 0) revert ZeroAmount();
        if (a.foodAmount > perOrderCap) revert OverOrderCap();
        if (totalLocked + a.foodAmount + execDeposit > balanceCap) revert OverBalanceCap();
        if (trustedCount[a.storeId] < newStoreK) {
            if (a.foodAmount > newStoreOrderCap || openTokenOrders[a.storeId] >= newStoreMaxOpen) {
                revert NewStoreLimit();
            }
        }
    }

    // ---------- 2·5번: 결제 확인, 수락 ----------

    function confirmPaid(uint64 orderId, bytes32 pgRef) external onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.payment != Payment.PG || o.status != Status.Placed) revert BadStatus(o.status);
        o.status = Status.Paid;
        o.paidConfirmed = true;
        emit PaymentConfirmed(orderId, pgRef);
    }

    function accept(uint64 orderId, bytes32 pgRef) external onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.status != Status.Placed && o.status != Status.Paid) revert BadStatus(o.status);
        uint64 t = o.placedAt + o.snap.acceptWindow;
        if (block.timestamp > t) revert TooLate(t);
        if (o.payment == Payment.PG && !o.paidConfirmed) {
            o.paidConfirmed = true; // PG를 Placed에서 수락하면 결제 확인을 겸한다
            emit PaymentConfirmed(orderId, pgRef);
        }
        o.status = Status.Accepted;
        o.acceptedAt = uint64(block.timestamp);
        emit Accepted(orderId);
    }

    // ---------- 9번: 준비 완료 ----------

    function markReady(uint64 orderId) external onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.status != Status.Accepted) revert BadStatus(o.status);
        // 준비 기한(T준비) 안에만 누를 수 있다. 그래서 노쇼 기한의 상한이 수락 때 정해진다(작업기록 3.48, 토큰 단계 이의 마감의 전제).
        // 늦은 가게도 손님 코드를 찍어 건넬 수는 있다(submitCode는 Accepted에서도 된다). 노쇼 청구만 못 한다.
        uint64 t = readyDeadline(orderId);
        if (block.timestamp > t) revert TooLate(t);
        o.status = Status.Ready;
        o.readyAt = uint64(block.timestamp);
        emit Ready(orderId);
    }

    // ---------- 3·6·7번: 손님 취소 ----------

    function cancel(uint64 orderId) external nonReentrant onlyCustomer(orderId) {
        Order storage o = orders[orderId];
        Status s = o.status;
        if (s == Status.Placed || s == Status.Paid) {
            _refund(orderId, Reason.CustomerCancel, BPS, msg.sender);
        } else if (s == Status.Accepted) {
            if (o.pickupAt != 0 && block.timestamp + o.snap.prepTime < o.pickupAt) {
                _refund(orderId, Reason.CustomerCancel, BPS, msg.sender); // 예약 주문의 무료 취소
            } else {
                _refund(orderId, Reason.CookCancel, BPS - o.snap.cookFeeBps, msg.sender);
            }
        } else {
            revert BadStatus(s);
        }
    }

    // ---------- 8번: 가게 취소(수락 전 거절 포함) ----------

    function storeCancel(uint64 orderId) external nonReentrant onlyStore(orderId) {
        Status s = orders[orderId].status;
        if (s != Status.Placed && s != Status.Paid && s != Status.Accepted && s != Status.Ready) revert BadStatus(s);
        _refund(orderId, Reason.StoreCancel, BPS, orders[orderId].customer);
    }

    // ---------- 4·10번: 기한 만료 환불 ----------

    function claimRefund(uint64 orderId) external nonReentrant {
        Order storage o = orders[orderId];
        Status s = o.status;
        if (s == Status.Placed || s == Status.Paid) {
            uint64 t = o.placedAt + o.snap.acceptWindow;
            if (block.timestamp <= t) revert TooEarly(t);
            _refund(orderId, Reason.AcceptTimeout, BPS, msg.sender);
        } else if (s == Status.Accepted) {
            uint64 t = readyDeadline(orderId);
            if (block.timestamp <= t) revert TooEarly(t);
            _refund(orderId, Reason.ReadyTimeout, BPS, msg.sender);
        } else {
            revert BadStatus(s);
        }
    }

    // ---------- 11번: 코드 확인(건넴) ----------

    function submitCode(uint64 orderId, bytes32 code) external nonReentrant onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.status != Status.Accepted && o.status != Status.Ready) revert BadStatus(o.status);
        if (keccak256(abi.encodePacked(code)) != o.codeHash) revert BadCode();
        if (o.payment == Payment.Token) {
            o.status = Status.Delivered;
            o.deliveredAt = uint64(block.timestamp);
            emit Delivered(orderId);
        } else {
            // PG·매장 결제는 돈이 이미 가게에 있어 이의 기간 없이 바로 끝난다(명세 1.3)
            o.status = Status.Settled;
            _countRelation(o);
            emit Delivered(orderId);
            emit Settled(orderId, 0, msg.sender);
        }
    }

    // ---------- 12번: 노쇼 ----------

    function claimNoShow(uint64 orderId) external nonReentrant {
        Order storage o = orders[orderId];
        if (o.status != Status.Ready) revert BadStatus(o.status);
        uint64 t = noShowDeadline(orderId);
        if (block.timestamp <= t) revert TooEarly(t);
        o.status = Status.NoShow;
        uint16 storeBps = o.firstRelation ? o.snap.noShowFeeBps : BPS; // 조리 중 취소 위약률과 따로 둔다(작업기록 3.48)
        uint256 storeAmt;
        uint256 customerAmt;
        if (o.payment == Payment.Token) {
            storeAmt = uint256(o.foodAmount) * storeBps / BPS;
            customerAmt = o.foodAmount - storeAmt;
            _release(o);
            _pay(registry.ownerOf(o.storeId), storeAmt);
            _pay(o.customer, customerAmt);
            _pay(msg.sender, o.execDeposit);
        } else if (o.payment == Payment.PG && o.firstRelation) {
            o.refundOwedBps = BPS - storeBps;
            emit RefundOwed(orderId, o.refundOwedBps, Reason.CookCancel, true);
        }
        emit NoShowClaimed(orderId, o.firstRelation, storeAmt, customerAmt);
    }

    // ---------- 13·14번: 정산(토큰) ----------

    function confirmReceipt(uint64 orderId) external nonReentrant onlyCustomer(orderId) {
        if (orders[orderId].status != Status.Delivered) revert BadStatus(orders[orderId].status);
        _settleToken(orderId, msg.sender);
    }

    function settle(uint64 orderId) external nonReentrant {
        Order storage o = orders[orderId];
        if (o.status != Status.Delivered) revert BadStatus(o.status);
        uint64 t = o.deliveredAt + o.snap.disputeWindow;
        if (block.timestamp <= t) revert TooEarly(t);
        _settleToken(orderId, msg.sender);
    }

    // ---------- 17번: 기록 ----------

    function markRefunded(uint64 orderId, bytes32 pgRef) external onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.refundOwedBps == 0 || o.refundMarked) revert NothingOwed();
        o.refundMarked = true;
        emit RefundMarked(orderId, pgRef);
    }

    function refundAfterSettle(uint64 orderId, uint128 amount) external nonReentrant onlyStore(orderId) {
        Order storage o = orders[orderId];
        if (o.payment != Payment.Token || o.status != Status.Settled) revert BadStatus(o.status);
        _transferFrom(msg.sender, o.customer, amount);
        emit RefundAfterSettle(orderId, amount);
    }

    // ---------- 읽기 ----------

    /// 주문의 가게번호(없는 주문은 0). 가게 금고가 "이 주문에 대한 호출을 어느 금고가 낼지" 확인할 때 쓴다(작업기록 3.69).
    function storeOfOrder(uint64 orderId) external view returns (uint64) {
        return orders[orderId].storeId;
    }

    function getOrder(uint64 orderId) external view returns (Order memory) {
        return orders[orderId];
    }

    function readyDeadline(uint64 orderId) public view returns (uint64) {
        Order storage o = orders[orderId];
        uint64 base = o.pickupAt != 0 ? o.pickupAt : o.acceptedAt + o.snap.prepTime;
        return base + o.snap.readyGrace;
    }

    function noShowDeadline(uint64 orderId) public view returns (uint64) {
        Order storage o = orders[orderId];
        uint64 base = o.readyAt > o.pickupAt ? o.readyAt : o.pickupAt;
        return base + o.snap.pickupWindow;
    }

    /// 1.2의 기한 다섯 개. 아직 정해지지 않은 기한은 0이다.
    function deadlines(uint64 orderId)
        external
        view
        returns (uint64 tAccept, uint64 tFreeCancel, uint64 tReady, uint64 tNoShow, uint64 tDispute)
    {
        Order storage o = orders[orderId];
        tAccept = o.placedAt + o.snap.acceptWindow;
        if (o.pickupAt > o.snap.prepTime) tFreeCancel = o.pickupAt - o.snap.prepTime;
        if (o.acceptedAt != 0) tReady = readyDeadline(orderId);
        if (o.readyAt != 0) tNoShow = noShowDeadline(orderId);
        if (o.deliveredAt != 0) tDispute = o.deliveredAt + o.snap.disputeWindow;
    }

    function ordersOfStore(uint64 storeId, uint256 offset, uint256 limit) external view returns (uint64[] memory) {
        return _page(storeOrders[storeId], offset, limit);
    }

    function ordersOfCustomer(address customer, uint256 offset, uint256 limit)
        external
        view
        returns (uint64[] memory)
    {
        return _page(customerOrders[customer], offset, limit);
    }

    function storeOrderCount(uint64 storeId) external view returns (uint256) {
        return storeOrders[storeId].length;
    }

    function customerOrderCount(address customer) external view returns (uint256) {
        return customerOrders[customer].length;
    }

    // ---------- 내부 ----------

    function _refund(uint64 orderId, Reason reason, uint16 refundBps, address execTo) private {
        Order storage o = orders[orderId];
        o.status = Status.Refunded;
        uint256 customerAmt;
        uint256 storeAmt;
        if (o.payment == Payment.Token) {
            customerAmt = uint256(o.foodAmount) * refundBps / BPS;
            storeAmt = o.foodAmount - customerAmt;
            _release(o);
            _pay(o.customer, customerAmt);
            _pay(registry.ownerOf(o.storeId), storeAmt);
            _pay(execTo, o.execDeposit);
        } else if (o.payment == Payment.PG && o.paidConfirmed && refundBps != 0) {
            o.refundOwedBps = refundBps;
            emit RefundOwed(orderId, refundBps, reason, false);
        }
        emit Refunded(orderId, reason, customerAmt, storeAmt);
    }

    function _settleToken(uint64 orderId, address execTo) private {
        Order storage o = orders[orderId];
        o.status = Status.Settled;
        _countRelation(o);
        _release(o);
        address storeOwner = registry.ownerOf(o.storeId);
        _pay(storeOwner, o.foodAmount);
        _pay(execTo, o.execDeposit);
        emit Settled(orderId, o.foodAmount, msg.sender);
    }

    function _countRelation(Order storage o) private {
        relation[o.storeId][o.customer] += 1;
        if (o.payment == Payment.Token && !trustedSeen[o.storeId][o.customer]) {
            trustedSeen[o.storeId][o.customer] = true;
            trustedCount[o.storeId] += 1;
        }
    }

    function _release(Order storage o) private {
        totalLocked -= uint256(o.foodAmount) + o.execDeposit;
        openTokenOrders[o.storeId] -= 1;
    }

    function _bit(Payment p) private pure returns (uint8) {
        if (p == Payment.Token) return PaymentBits.TOKEN;
        if (p == Payment.PG) return PaymentBits.PG;
        return PaymentBits.IN_STORE;
    }

    function _page(uint64[] storage all, uint256 offset, uint256 limit) private view returns (uint64[] memory out) {
        if (offset >= all.length) return out;
        uint256 n = all.length - offset;
        if (n > limit) n = limit;
        out = new uint64[](n);
        for (uint256 i; i < n; ++i) {
            out[i] = all[offset + i];
        }
    }

    function _pull(address from, uint256 amount) private {
        _transferFrom(from, address(this), amount);
    }

    function _transferFrom(address from, address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
