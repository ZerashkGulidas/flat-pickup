// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {IERC7821} from "@openzeppelin/contracts/interfaces/draft-IERC7821.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {ZeroAccount} from "../src/account/ZeroAccount.sol";
import {ZeroAccountFactory} from "../src/account/ZeroAccountFactory.sol";
import {GasFund} from "../src/account/GasFund.sol";
import {OrderEscrow} from "../src/OrderEscrow.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {ItemPrice} from "../src/Types.sol";

interface IEntryPointHash {
    function getUserOpHash(PackedUserOperation calldata) external view returns (bytes32);
}

/// 패스키 계정 + 가스 기금으로 MVP 포장 주문(매장 결제)을 끝까지 돌린다(명세 2.5·2.10).
contract AccountTest is Base {
    IEntryPoint ep;
    ZeroAccountFactory factory;
    GasFund fund;
    address payable bundler = payable(address(0xB0D1E));

    uint256 constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;
    uint256 constant CUSTOMER_PK = 0xC0FFEE;
    uint256 constant STORE_PK = 0x5703E;
    bytes32 constant BATCH = bytes32(uint256(1) << 248);

    function setUp() public {
        deploy(false); // MVP: 토큰 꺼짐
        ep = IEntryPoint(address(new EntryPoint()));
        factory = new ZeroAccountFactory(ep, address(reg), address(esc));
        fund = new GasFund(
            ep,
            address(factory),
            factory.cloneCodeHash(),
            address(reg),
            address(esc),
            GasFund.Limits({
                perAccountDaily: 3,
                dailyBudget: 1 ether,
                maxCostPerOp: 0.05 ether,
                maxFeePerGas: 100 gwei,
                maxCalls: 4
            })
        );
        vm.deal(address(this), 10 ether);
        fund.fund{value: 2 ether}();
        fund.addStake{value: 0.1 ether}(1 days);
    }

    // ---------- 도우미 ----------

    function key(uint256 pk) internal pure returns (bytes32 qx, bytes32 qy) {
        (uint256 x, uint256 y) = vm.publicKeyP256(pk);
        return (bytes32(x), bytes32(y));
    }

    function accountOf(uint256 pk) internal view returns (address) {
        (bytes32 qx, bytes32 qy) = key(pk);
        return factory.getAddress(qx, qy);
    }

    function batch(address target, bytes memory data) internal pure returns (bytes memory) {
        Execution[] memory calls = new Execution[](1);
        calls[0] = Execution(target, 0, data);
        return abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)));
    }

    function buildOp(uint256 pk, bytes memory callData, bool create) internal view returns (PackedUserOperation memory op) {
        (bytes32 qx, bytes32 qy) = key(pk);
        op.sender = factory.getAddress(qx, qy);
        op.nonce = ep.getNonce(op.sender, 0);
        if (create) op.initCode = abi.encodePacked(address(factory), abi.encodeCall(ZeroAccountFactory.createAccount, (qx, qy)));
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(1_500_000) << 128) | 1_500_000);
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | 2 gwei);
        op.paymasterAndData = abi.encodePacked(address(fund), uint128(200_000), uint128(100_000));
    }

    /// 브라우저 패스키가 만드는 것과 같은 모양의 WebAuthn 서명을 만든다.
    function sign(uint256 pk, PackedUserOperation memory op) internal view {
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        string memory cdj = string.concat(
            '{"type":"webauthn.get","challenge":"',
            Base64.encodeURL(abi.encodePacked(h)),
            '","origin":"https://order.example","crossOrigin":false}'
        );
        bytes memory authData = abi.encodePacked(sha256("order.example"), bytes1(0x05), uint32(0));
        bytes32 digest = sha256(abi.encodePacked(authData, sha256(bytes(cdj))));
        (bytes32 r, bytes32 s) = vm.signP256(pk, digest);
        if (uint256(s) > P256_N / 2) s = bytes32(P256_N - uint256(s));
        op.signature = abi.encode(r, s, uint256(23), uint256(1), authData, cdj);
    }

    function send(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        ep.handleOps(ops, bundler);
    }

    /// 실패가 의도한 이유인지 확인한다. EntryPoint는 페이마스터 오류를 FailedOpWithRevert로 감싸므로 바이트를 찾는다.
    function expectFail(PackedUserOperation memory op, bytes memory needle) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        try ep.handleOps(ops, bundler) {
            revert("expected failure");
        } catch (bytes memory err) {
            assertTrue(contains(err, needle), "unexpected revert reason");
        }
    }

    function notSponsored(uint8 reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(GasFund.NotSponsored.selector, reason);
    }

    function contains(bytes memory hay, bytes memory needle) internal pure returns (bool) {
        if (needle.length > hay.length) return false;
        for (uint256 i; i <= hay.length - needle.length; ++i) {
            bool ok = true;
            for (uint256 j; j < needle.length; ++j) {
                if (hay[i + j] != needle[j]) {
                    ok = false;
                    break;
                }
            }
            if (ok) return true;
        }
        return false;
    }

    function run(uint256 pk, address target, bytes memory data, bool create) internal {
        PackedUserOperation memory op = buildOp(pk, batch(target, data), create);
        sign(pk, op);
        send(op);
    }

    function storeRegister() internal returns (uint64 id) {
        ItemPrice[] memory items = new ItemPrice[](1);
        items[0] = ItemPrice(1, FOOD);
        (bytes32 qx,) = key(STORE_PK);
        run(
            STORE_PK,
            address(reg),
            abi.encodeCall(
                StoreRegistry.register,
                (bytes('{"v":1}'), items, new ItemPrice[](0), 2818, qx, params(4))
            ),
            true
        );
        id = sid + 1;
    }

    function placeArgs(uint64 storeId) internal pure returns (OrderEscrow.PlaceArgs memory) {
        return OrderEscrow.PlaceArgs({
            storeId: storeId,
            payment: OrderEscrow.Payment.InStore,
            fulfil: 0,
            foodAmount: 0,
            orderHash: keccak256("content"),
            codeHash: keccak256(abi.encodePacked(CODE)),
            menuVersion: 1,
            pickupAt: 0,
            sealedContent: hex"01"
        });
    }

    /// 주문 처리 키(WebCrypto P-256)의 서명: 0xd0 || validUntil(6) || r || s, 서명한 값은 sha256(UserOperation 해시 || validUntil)(작업기록 3.62).
    function signOrderKey(uint256 pk, PackedUserOperation memory op) internal view {
        signOrderKeyUntil(pk, op, uint48(block.timestamp + 10 minutes));
    }

    function signOrderKeyUntil(uint256 pk, PackedUserOperation memory op, uint48 validUntil) internal view {
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        (bytes32 r, bytes32 s) = vm.signP256(pk, sha256(abi.encodePacked(h, validUntil)));
        if (uint256(s) > P256_N / 2) s = bytes32(P256_N - uint256(s));
        op.signature = abi.encodePacked(bytes1(0xd0), validUntil, r, s);
    }

    uint192 constant OK_NONCE = 0xd0;

    /// 주문 처리 키 작업: 전용 nonce 열을 쓴다.
    function buildOrderKeyOp(bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op = buildOp(STORE_PK, callData, false);
        op.nonce = ep.getNonce(op.sender, OK_NONCE);
    }

    uint256 constant ORDER_KEY_PK = 0x0DE1;

    /// 패스키로 서명한 묶음 안의 자기 호출로 주문 처리 키를 정한다.
    function setOrderKeyWithPasskey(uint256 keyPk) internal {
        address acct = accountOf(STORE_PK);
        (bytes32 x, bytes32 y) = keyPk == 0 ? (bytes32(0), bytes32(0)) : key(keyPk);
        run(STORE_PK, acct, abi.encodeCall(ZeroAccount.setOrderKey, (x, y)), false);
    }

    function runWithOrderKey(uint256 keyPk, address target, bytes memory data) internal {
        PackedUserOperation memory op = buildOrderKeyOp(batch(target, data));
        signOrderKey(keyPk, op);
        send(op);
    }

    function orderKeyValidation(uint256 keyPk, bytes memory callData) internal returns (uint256) {
        PackedUserOperation memory op = buildOrderKeyOp(callData);
        signOrderKey(keyPk, op);
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        vm.prank(address(ep));
        return ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0);
    }

    // ---------- 시험 ----------

    function test_fullOrderWithPasskeysAndGasFund() public {
        uint256 before = fund.balance();
        uint64 storeId = storeRegister();
        address storeAcct = accountOf(STORE_PK);
        assertTrue(reg.ownerOf(storeId) == storeAcct, "store owner is passkey account");
        assertEq(storeAcct.balance, 0, "store account holds no ETH");

        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        uint64 orderId = 1;
        assertTrue(esc.getOrder(orderId).customer == accountOf(CUSTOMER_PK), "customer is passkey account");
        assertEq(status(orderId), uint256(OrderEscrow.Status.Placed));

        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.accept, (orderId, bytes32(0))), false);
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (orderId)), false);
        skip(1 days); // 가게 하루 상한(3회)을 넘지 않게 날을 넘긴다
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.submitCode, (orderId, CODE)), false);
        assertEq(status(orderId), uint256(OrderEscrow.Status.Settled));
        assertTrue(fund.balance() < before, "gas fund paid");
        assertEq(accountOf(CUSTOMER_PK).balance, 0, "customer paid nothing");
    }

    function test_wrongPasskeyRejected() public {
        uint64 storeId = storeRegister();
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId)))), true);
        sign(0xBAD, op); // 다른 패스키로 서명
        expectFail(op, bytes("AA24 signature error"));
    }

    // 호출 제한(명세 2.5). EntryPoint v0.8은 가스 기금 검증까지 마친 뒤 계정의 서명 결과를 보므로,
    // handleOps로는 가스 기금의 같은 검사(NotSponsored 9)가 먼저 보인다. 계정 검증은 직접 불러 본다.
    function accountValidation(uint256 pk, bytes memory callData) internal returns (uint256) {
        PackedUserOperation memory op = buildOp(pk, callData, false);
        sign(pk, op);
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        vm.prank(address(ep));
        return ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0);
    }

    function test_accountAllowsRegistryAndEscrow() public {
        uint64 storeId = storeRegister();
        uint256 v = accountValidation(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true))));
        assertEq(v, ERC4337Utils.SIG_VALIDATION_SUCCESS, "registry allowed");
    }

    function test_accountRejectsOtherTargets() public {
        storeRegister();
        uint256 v = accountValidation(STORE_PK, batch(address(0xDEAD), hex"12345678"));
        assertEq(v, ERC4337Utils.SIG_VALIDATION_FAILED, "other target");
    }

    function test_accountRejectsValueTransfer() public {
        storeRegister();
        Execution[] memory calls = new Execution[](1);
        calls[0] = Execution(address(esc), 1, "");
        uint256 v = accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls))));
        assertEq(v, ERC4337Utils.SIG_VALIDATION_FAILED, "value");
    }

    function test_accountRejectsMixedBatch() public {
        // 허용 호출 하나에 다른 호출 하나를 끼워도 묶음 전체를 거부한다.
        uint64 storeId = storeRegister();
        Execution[] memory calls = new Execution[](2);
        calls[0] = Execution(address(reg), 0, abi.encodeCall(StoreRegistry.setActive, (storeId, true)));
        calls[1] = Execution(address(0xDEAD), 0, hex"12345678");
        uint256 v = accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls))));
        assertEq(v, ERC4337Utils.SIG_VALIDATION_FAILED, "mixed");
    }

    function test_accountRejectsNonExecuteCallData() public {
        storeRegister();
        assertEq(accountValidation(STORE_PK, hex"12345678"), ERC4337Utils.SIG_VALIDATION_FAILED, "selector");
        assertEq(
            accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (bytes32(0), abi.encode(new Execution[](0))))),
            ERC4337Utils.SIG_VALIDATION_FAILED,
            "mode"
        );
    }

    function test_restrictedOpNeverRunsThroughEntryPoint() public {
        storeRegister();
        PackedUserOperation memory op = buildOp(STORE_PK, batch(address(0xDEAD), hex"12345678"), false);
        sign(STORE_PK, op);
        expectFail(op, notSponsored(9));
    }

    function test_executeRejectsOtherTargetsEvenFromEntryPoint() public {
        storeRegister();
        ZeroAccount acct = ZeroAccount(payable(accountOf(STORE_PK)));
        Execution[] memory calls = new Execution[](1);
        calls[0] = Execution(address(0xDEAD), 0, hex"12345678");
        vm.prank(address(ep));
        vm.expectRevert(abi.encodeWithSelector(ZeroAccount.CallNotAllowed.selector, 0));
        acct.execute(BATCH, abi.encode(calls));
    }

    function test_allowedTargets() public {
        storeRegister();
        (address r, address e) = ZeroAccount(payable(accountOf(STORE_PK))).allowedTargets();
        assertTrue(r == address(reg) && e == address(esc), "targets");
    }

    // 가스 기금의 같은 검사(겹으로 둔 것)는 계정 검사 뒤라 handleOps로는 닿지 않으므로 직접 부른다.
    function test_fundRejectsOtherTargets() public {
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(address(0xDEAD), hex"12345678"), true);
        vm.prank(address(ep));
        vm.expectRevert(notSponsored(9));
        fund.validatePaymasterUserOp(op, bytes32(0), 0.001 ether);
    }

    function test_fundRejectsValueTransfer() public {
        Execution[] memory calls = new Execution[](1);
        calls[0] = Execution(address(esc), 1, "");
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls))), true);
        vm.prank(address(ep));
        vm.expectRevert(notSponsored(9));
        fund.validatePaymasterUserOp(op, bytes32(0), 0.001 ether);
    }

    function test_fundRejectsForeignAccount() public {
        // 팩토리를 거치지 않은 계정(다른 팩토리·일반 계약)은 대납하지 않는다.
        ZeroAccountFactory other = new ZeroAccountFactory(ep, address(reg), address(esc));
        (bytes32 qx, bytes32 qy) = key(CUSTOMER_PK);
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(address(reg), hex""), false);
        op.sender = other.getAddress(qx, qy);
        op.initCode = abi.encodePacked(address(other), abi.encodeCall(ZeroAccountFactory.createAccount, (qx, qy)));
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(3));
    }

    function test_perAccountDailyLimit() public {
        uint64 storeId = storeRegister(); // 가게 1회
        run(STORE_PK, address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true)), false); // 2회
        run(STORE_PK, address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true)), false); // 3회
        PackedUserOperation memory op =
            buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true))), false);
        sign(STORE_PK, op);
        expectFail(op, bytes("AA32 paymaster expired or not due")); // 4회째: 다음 날부터 유효(validAfter)

        skip(1 days);
        sign(STORE_PK, op);
        send(op); // 다음 날에는 된다
    }

    function test_implementationRejectsSignatures() public {
        ZeroAccount impl = factory.implementation();
        vm.expectRevert();
        impl.initialize(bytes32(uint256(1)), bytes32(uint256(2)));
    }

    function test_executeOnlyFromEntryPoint() public {
        storeRegister();
        ZeroAccount acct = ZeroAccount(payable(accountOf(STORE_PK)));
        vm.expectRevert();
        acct.execute(BATCH, abi.encode(new Execution[](0)));
    }

    function test_sameAddressFromAnyDevice() public view {
        (bytes32 qx, bytes32 qy) = key(CUSTOMER_PK);
        assertTrue(factory.getAddress(qx, qy) == accountOf(CUSTOMER_PK), "deterministic");
    }

    function test_fundRejectsExpensiveOp() public {
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(1)))), true);
        op.gasFees = bytes32((uint256(1 gwei) << 128) | 200 gwei); // 가스 가격 상한 100 gwei 초과
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(1)); // maxCost가 작업당 상한보다 먼저 걸린다
    }

    function test_dailyBudgetExhausted() public {
        // 하루 예산 0.007 ETH. 작업 하나의 maxCost는 약 0.0067 ETH(가스 한도 합 336만 × 2 gwei).
        // 계정을 만드는 첫 작업이 0.0003 ETH(15만 가스) 넘게 쓰면 같은 날 두 번째 작업은 예산을 넘는다.
        GasFund small = new GasFund(
            ep, address(factory), factory.cloneCodeHash(), address(reg), address(esc),
            GasFund.Limits({perAccountDaily: 100, dailyBudget: 0.007 ether, maxCostPerOp: 0.007 ether, maxFeePerGas: 100 gwei, maxCalls: 4})
        );
        small.fund{value: 1 ether}();
        small.addStake{value: 0.1 ether}(1 days);

        PackedUserOperation memory op1 = buildOp(STORE_PK, batch(address(reg), hex""), true);
        op1.callData = batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (sid, true)));
        op1.paymasterAndData = abi.encodePacked(address(small), uint128(200_000), uint128(100_000));
        sign(STORE_PK, op1);
        // 이 계정은 가게 주인이 아니라 setActive가 실패하지만, 대납은 이뤄지고 사용량이 기록된다
        send(op1);
        (, uint128 spent) = small.budget();
        assertTrue(spent > 0, "first op of the day sponsored");

        PackedUserOperation memory op2 = buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (sid, true))), false);
        op2.paymasterAndData = abi.encodePacked(address(small), uint128(200_000), uint128(100_000));
        sign(STORE_PK, op2);
        expectFail(op2, bytes("AA32 paymaster expired or not due")); // 오늘 쓴 양 + maxCost > 하루 예산

        skip(1 days);
        sign(STORE_PK, op2);
        send(op2); // 다음 날에는 다시 된다
    }

    function test_constructorRejectsOpAboveBudget() public {
        bytes32 h = factory.cloneCodeHash(); // expectRevert는 바로 다음 호출에 걸리므로 먼저 읽는다
        vm.expectRevert(GasFund.BadLimits.selector);
        new GasFund(
            ep, address(factory), h, address(reg), address(esc),
            GasFund.Limits({perAccountDaily: 1, dailyBudget: 1 ether, maxCostPerOp: 2 ether, maxFeePerGas: 1 gwei, maxCalls: 1})
        );
    }

    function test_noWithdrawFunction() public view {
        // GasFund에는 인출·스테이크 해제 함수가 없다(관리자 없음). 잔액은 대납으로만 줄어든다.
        assertTrue(fund.balance() == 2 ether, "funded");
    }

    // ---------- 주문 처리 키(작업기록 3.62) ----------

    function test_orderKey_setByPasskeySelfCall_sponsored() public {
        storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        (bytes32 x, bytes32 y) = ZeroAccount(payable(accountOf(STORE_PK))).orderKey();
        (bytes32 ex, bytes32 ey) = key(ORDER_KEY_PK);
        assertEq(uint256(x), uint256(ex), "x");
        assertEq(uint256(y), uint256(ey), "y");
    }

    function test_orderKey_runsAcceptReadySubmitCode() public {
        uint64 storeId = storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        uint64 orderId = 1;
        runWithOrderKey(ORDER_KEY_PK, address(esc), abi.encodeCall(OrderEscrow.accept, (orderId, bytes32(0))));
        assertEq(status(orderId), uint256(OrderEscrow.Status.Accepted));
        runWithOrderKey(ORDER_KEY_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (orderId)));
        assertEq(status(orderId), uint256(OrderEscrow.Status.Ready));
        skip(1 days);
        runWithOrderKey(ORDER_KEY_PK, address(esc), abi.encodeCall(OrderEscrow.submitCode, (orderId, CODE)));
        assertEq(status(orderId), uint256(OrderEscrow.Status.Settled));
    }

    function test_orderKey_rejectsEverythingElse() public {
        uint64 storeId = storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        address acct = accountOf(STORE_PK);
        uint256 F = ERC4337Utils.SIG_VALIDATION_FAILED;
        // 레지스트리(메뉴·영업·보안 칸)
        assertEq(orderKeyValidation(ORDER_KEY_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, false)))), F, "registry");
        // 에스크로의 다른 함수(취소·노쇼)
        assertEq(orderKeyValidation(ORDER_KEY_PK, batch(address(esc), abi.encodeCall(OrderEscrow.storeCancel, (1)))), F, "cancel");
        assertEq(orderKeyValidation(ORDER_KEY_PK, batch(address(esc), abi.encodeCall(OrderEscrow.claimNoShow, (1)))), F, "noshow");
        // 키 바꾸기(자기 호출)
        assertEq(orderKeyValidation(ORDER_KEY_PK, batch(acct, abi.encodeCall(ZeroAccount.setOrderKey, (bytes32(0), bytes32(0))))), F, "setOrderKey");
        // 허용 호출에 다른 호출을 끼운 묶음
        Execution[] memory calls = new Execution[](2);
        calls[0] = Execution(address(esc), 0, abi.encodeCall(OrderEscrow.markReady, (1)));
        calls[1] = Execution(address(esc), 0, abi.encodeCall(OrderEscrow.storeCancel, (1)));
        assertEq(orderKeyValidation(ORDER_KEY_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), F, "mixed");
        // 돈 보내기
        calls = new Execution[](1);
        calls[0] = Execution(address(esc), 1, abi.encodeCall(OrderEscrow.markReady, (1)));
        assertEq(orderKeyValidation(ORDER_KEY_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), F, "value");
        // 허용 호출 자체는 통과한다(같은 키, 같은 방식)
        assertEq(sigBit(orderKeyValidation(ORDER_KEY_PK, batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (1))))), 0, "markReady ok");
    }

    function test_orderKey_wrongKeyOrNoKey() public {
        storeRegister();
        bytes memory cd = batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (1)));
        assertEq(orderKeyValidation(ORDER_KEY_PK, cd), ERC4337Utils.SIG_VALIDATION_FAILED, "no key set");
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        assertEq(sigBit(orderKeyValidation(0xBAD, cd)), 1, "other key");
        skip(1 days);
        setOrderKeyWithPasskey(0); // 지우기
        assertEq(orderKeyValidation(ORDER_KEY_PK, cd), ERC4337Utils.SIG_VALIDATION_FAILED, "cleared");
    }

    function test_setOrderKey_onlySelf() public {
        storeRegister();
        (bytes32 x, bytes32 y) = key(ORDER_KEY_PK);
        ZeroAccount a = ZeroAccount(payable(accountOf(STORE_PK)));
        vm.expectRevert(ZeroAccount.NotSelf.selector);
        a.setOrderKey(x, y);
        vm.prank(address(ep));
        vm.expectRevert(ZeroAccount.NotSelf.selector);
        a.setOrderKey(x, y);
    }

    function test_setOrderKey_rejectsBadPoint() public {
        storeRegister();
        address acct = accountOf(STORE_PK);
        vm.prank(acct);
        vm.expectRevert(ZeroAccount.BadOrderKey.selector);
        ZeroAccount(payable(acct)).setOrderKey(bytes32(uint256(1)), bytes32(uint256(1)));
    }

    function test_selfCall_onlySetOrderKey() public {
        storeRegister();
        address acct = accountOf(STORE_PK);
        // 자기 자신의 다른 함수(예: initialize, execute)는 묶음에 넣을 수 없다
        assertEq(
            accountValidation(STORE_PK, batch(acct, abi.encodeCall(ZeroAccount.initialize, (bytes32(0), bytes32(0))))),
            ERC4337Utils.SIG_VALIDATION_FAILED,
            "initialize"
        );
        assertEq(
            accountValidation(STORE_PK, batch(acct, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(new Execution[](0)))))),
            ERC4337Utils.SIG_VALIDATION_FAILED,
            "execute"
        );
        (bytes32 x, bytes32 y) = key(ORDER_KEY_PK);
        assertEq(
            accountValidation(STORE_PK, batch(acct, abi.encodeCall(ZeroAccount.setOrderKey, (x, y)))),
            ERC4337Utils.SIG_VALIDATION_SUCCESS,
            "setOrderKey"
        );
    }

    function test_fundRejectsSelfCallOfForeignAccount() public {
        // 가스 기금은 "계정 자신"만 더 허용한다. 다른 계정 주소를 대상으로 한 호출은 여전히 거부한다.
        storeRegister();
        PackedUserOperation memory op = buildOp(STORE_PK, batch(accountOf(CUSTOMER_PK), hex"12345678"), false);
        sign(STORE_PK, op);
        expectFail(op, notSponsored(9));
    }

    // ---------- 독립 검토 뒤 보강(작업기록 3.62) ----------

    function sigBit(uint256 v) internal pure returns (uint256) {
        return v & 1;
    }

    function test_orderKey_validUntilIsReturned() public {
        storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        PackedUserOperation memory op = buildOrderKeyOp(batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (1))));
        uint48 until = uint48(block.timestamp + 5 minutes);
        signOrderKeyUntil(ORDER_KEY_PK, op, until);
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        vm.prank(address(ep));
        uint256 v = ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0);
        assertEq(v & 1, 0, "signature ok");
        assertEq(uint256(uint48(v >> 160)), uint256(until), "validUntil is enforced by EntryPoint");
        // 기한 0은 받지 않는다
        signOrderKeyUntil(ORDER_KEY_PK, op, 0);
        vm.prank(address(ep));
        assertEq(ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0) & 1, 1, "no expiry rejected");
    }

    function test_orderKey_expiredOpRejectedByEntryPoint() public {
        uint64 storeId = storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        PackedUserOperation memory op = buildOrderKeyOp(batch(address(esc), abi.encodeCall(OrderEscrow.accept, (1, bytes32(0)))));
        signOrderKeyUntil(ORDER_KEY_PK, op, uint48(block.timestamp + 60));
        skip(61);
        expectFail(op, bytes("AA22 expired or not due"));
    }

    function test_orderKey_mustUseOwnNonceKey() public {
        storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        PackedUserOperation memory op = buildOp(STORE_PK, batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (1))), false);
        signOrderKey(ORDER_KEY_PK, op); // 패스키 nonce 열(0)
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        vm.prank(address(ep));
        assertEq(ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0) & 1, 1, "nonce key 0 rejected");
    }

    function test_orderKey_requiresPaymaster() public {
        storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        PackedUserOperation memory op = buildOrderKeyOp(batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (1))));
        op.paymasterAndData = "";
        signOrderKey(ORDER_KEY_PK, op);
        bytes32 h = IEntryPointHash(address(ep)).getUserOpHash(op);
        vm.prank(address(ep));
        assertEq(ZeroAccount(payable(op.sender)).validateUserOp(op, h, 0) & 1, 1, "no paymaster rejected");
    }

    /// 털린 기기 키가 하루 대납 횟수를 다 써도 주인의 패스키 작업(키 지우기)은 그날 대납된다.
    function test_orderKey_quotaIsSeparateFromPasskey() public {
        uint64 storeId = storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        // 실행에서 되돌려질 작업(없는 주문)을 하루 상한(3회)까지 보낸다
        for (uint256 i; i < 3; ++i) {
            runWithOrderKey(ORDER_KEY_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (uint64(999))));
        }
        (, uint32 okCount) = fund.orderKeyUse(accountOf(STORE_PK));
        assertEq(okCount, 3, "order key quota used");
        // 키 작업은 그날 더 대납되지 않는다
        PackedUserOperation memory op = buildOrderKeyOp(batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (uint64(999)))));
        signOrderKey(ORDER_KEY_PK, op);
        expectFail(op, bytes("AA32"));
        // 주인은 패스키로 키를 지울 수 있다(패스키 nonce 열·패스키 하루 횟수는 그대로)
        setOrderKeyWithPasskey(0);
        (bytes32 x,) = ZeroAccount(payable(accountOf(STORE_PK))).orderKey();
        assertEq(uint256(x), 0, "owner cleared the key");
        assertTrue(reg.isActive(storeId), "store still active");
    }

    function test_constructorRejectsZeroTargets() public {
        vm.expectRevert(abi.encodeWithSelector(ZeroAccount.CallNotAllowed.selector, uint256(0)));
        new ZeroAccount(ep, address(0), address(esc));
        vm.expectRevert(abi.encodeWithSelector(ZeroAccount.CallNotAllowed.selector, uint256(0)));
        new ZeroAccount(ep, address(reg), address(0));
    }
}
