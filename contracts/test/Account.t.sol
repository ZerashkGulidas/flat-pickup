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
import {StoreVault} from "../src/account/StoreVault.sol";
import {OrderEscrow} from "../src/OrderEscrow.sol";
import {StoreRegistry} from "../src/StoreRegistry.sol";
import {ItemPrice} from "../src/Types.sol";

interface IEntryPointHash {
    function getUserOpHash(PackedUserOperation calldata) external view returns (bytes32);
}

/// 패스키 계정 + 가게 금고로 MVP 포장 주문(매장 결제)을 끝까지 돌린다(명세 2.5·2.10, 작업기록 3.69).
/// 가게 등록은 가게 계정이 자기 ETH로 내고 같은 서명에서 금고에 넣는다. 그 뒤 그 가게에 대한 모든 작업은 그 가게 금고가 낸다.
contract AccountTest is Base {
    IEntryPoint ep;
    ZeroAccountFactory factory;
    StoreVault fund;
    /// 대납할 가게 금고(paymasterData의 가게번호). storeRegister가 정한다.
    uint64 payStore;
    address payable bundler = payable(address(0xB0D1E));

    uint256 constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;
    uint256 constant CUSTOMER_PK = 0xC0FFEE;
    uint256 constant STORE_PK = 0x5703E;
    bytes32 constant BATCH = bytes32(uint256(1) << 248);

    function setUp() public {
        deploy(false); // MVP: 토큰 꺼짐
        ep = IEntryPoint(address(new EntryPoint()));
        // 계정 구현은 금고 주소를, 금고는 팩토리·계정 코드 해시를 안다. 금고 주소를 미리 계산해 팩토리에 넘긴다(배포 스크립트도 같다).
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        factory = new ZeroAccountFactory(ep, address(reg), address(esc), predicted);
        fund = new StoreVault(
            ep,
            address(factory),
            factory.cloneCodeHash(),
            address(reg),
            address(esc),
            StoreVault.Limits({
                perAccountDaily: 3,
                storeDailyBudget: 1 ether,
                maxCostPerOp: 0.05 ether,
                maxFeePerGas: 100 gwei,
                maxCalls: 4
            })
        );
        assertTrue(address(fund) == predicted, "vault at predicted address");
        vm.deal(address(this), 10 ether);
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
        op.paymasterAndData = abi.encodePacked(address(fund), uint128(200_000), uint128(100_000), payStore);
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
        return abi.encodeWithSelector(StoreVault.NotSponsored.selector, reason);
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

    uint256 constant VAULT_DEPOSIT = 1 ether;

    /// 가게 등록: 사장이 가게 계정 주소로 ETH를 보내 두고(여기서는 vm.deal), 등록과 금고 넣기를 한 서명으로 한다.
    /// 이 작업은 페이마스터 없이 계정이 자기 ETH로 낸다.
    function storeRegister() internal returns (uint64 id) {
        ItemPrice[] memory items = new ItemPrice[](1);
        items[0] = ItemPrice(1, FOOD);
        (bytes32 qx,) = key(STORE_PK);
        id = sid + 1;
        address acct = accountOf(STORE_PK);
        vm.deal(acct, VAULT_DEPOSIT + 0.1 ether);
        Execution[] memory calls = new Execution[](2);
        calls[0] = Execution(
            address(reg), 0, abi.encodeCall(StoreRegistry.register, (bytes('{"v":1}'), items, new ItemPrice[](0), 2818, qx, params(4)))
        );
        calls[1] = Execution(address(fund), VAULT_DEPOSIT, abi.encodeCall(StoreVault.deposit, (id)));
        PackedUserOperation memory op = buildOp(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls))), true);
        op.paymasterAndData = "";
        sign(STORE_PK, op);
        send(op);
        payStore = id;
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

    function test_fullOrderWithPasskeysAndStoreVault() public {
        uint64 storeId = storeRegister();
        address storeAcct = accountOf(STORE_PK);
        assertTrue(reg.ownerOf(storeId) == storeAcct, "store owner is passkey account");
        assertEq(fund.vaultOf(storeId), VAULT_DEPOSIT, "registration filled the vault in the same signature");
        uint256 before = fund.vaultOf(storeId);

        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        uint64 orderId = 1;
        assertTrue(esc.getOrder(orderId).customer == accountOf(CUSTOMER_PK), "customer is passkey account");
        assertEq(status(orderId), uint256(OrderEscrow.Status.Placed));

        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.accept, (orderId, bytes32(0))), false);
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (orderId)), false);
        skip(1 days); // 가게 하루 상한(3회)을 넘지 않게 날을 넘긴다
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.submitCode, (orderId, CODE)), false);
        assertEq(status(orderId), uint256(OrderEscrow.Status.Settled));
        assertTrue(fund.vaultOf(storeId) < before, "store vault paid");
        assertEq(accountOf(CUSTOMER_PK).balance, 0, "customer paid nothing");
        assertTrue(fund.balance() >= fund.vaultOf(storeId), "vaults never exceed the EntryPoint deposit");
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
        expectFail(op, notSponsored(10));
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
        assertTrue(ZeroAccount(payable(accountOf(STORE_PK))).vault() == address(fund), "vault");
    }

    // 가스 기금의 같은 검사(겹으로 둔 것)는 계정 검사 뒤라 handleOps로는 닿지 않으므로 직접 부른다.
    function test_fundRejectsOtherTargets() public {
        storeRegister();
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(address(0xDEAD), hex"12345678"), true);
        vm.prank(address(ep));
        vm.expectRevert(notSponsored(10));
        fund.validatePaymasterUserOp(op, bytes32(0), 0.001 ether);
    }

    function test_fundRejectsValueTransfer() public {
        storeRegister();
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
        storeRegister();
        ZeroAccountFactory other = new ZeroAccountFactory(ep, address(reg), address(esc), address(fund));
        (bytes32 qx, bytes32 qy) = key(CUSTOMER_PK);
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(address(reg), hex""), false);
        op.sender = other.getAddress(qx, qy);
        op.initCode = abi.encodePacked(address(other), abi.encodeCall(ZeroAccountFactory.createAccount, (qx, qy)));
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(3));
    }

    function test_perAccountDailyLimit() public {
        uint64 storeId = storeRegister(); // 등록은 계정이 직접 냈다(세지 않음)
        run(STORE_PK, address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true)), false); // 1회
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
        storeRegister();
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(1)))), true);
        op.gasFees = bytes32((uint256(1 gwei) << 128) | 200 gwei); // 가스 가격 상한 100 gwei 초과
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(1)); // maxCost가 작업당 상한보다 먼저 걸린다
    }

    function test_storeDailyBudgetExhausted() public {
        // 가게 하루 예산 0.007 ETH. 작업 하나의 maxCost는 약 0.0067 ETH(가스 한도 합 336만 × 2 gwei).
        // 첫 작업이 예약 뒤 실제 비용만 쓰더라도, 같은 날 두 번째 작업은 "쓴 양 + maxCost > 하루 예산"이라 다음 날로 미뤄진다.
        uint64 storeId = storeRegister();
        StoreVault small = new StoreVault(
            ep, address(factory), factory.cloneCodeHash(), address(reg), address(esc),
            StoreVault.Limits({perAccountDaily: 100, storeDailyBudget: 0.007 ether, maxCostPerOp: 0.007 ether, maxFeePerGas: 100 gwei, maxCalls: 4})
        );
        small.deposit{value: 1 ether}(storeId);
        small.addStake{value: 0.1 ether}(1 days);

        PackedUserOperation memory op1 = buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true))), false);
        op1.paymasterAndData = abi.encodePacked(address(small), uint128(200_000), uint128(100_000), storeId);
        sign(STORE_PK, op1);
        send(op1);
        (, uint128 spent) = small.storeBudget(storeId);
        assertTrue(spent > 0, "first op of the day sponsored");

        PackedUserOperation memory op2 = buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true))), false);
        op2.paymasterAndData = abi.encodePacked(address(small), uint128(200_000), uint128(100_000), storeId);
        sign(STORE_PK, op2);
        expectFail(op2, bytes("AA32 paymaster expired or not due"));

        skip(1 days);
        sign(STORE_PK, op2);
        send(op2); // 다음 날에는 다시 된다
    }

    function test_constructorRejectsOpAboveBudget() public {
        bytes32 h = factory.cloneCodeHash(); // expectRevert는 바로 다음 호출에 걸리므로 먼저 읽는다
        vm.expectRevert(StoreVault.BadLimits.selector);
        new StoreVault(
            ep, address(factory), h, address(reg), address(esc),
            StoreVault.Limits({perAccountDaily: 1, storeDailyBudget: 1 ether, maxCostPerOp: 2 ether, maxFeePerGas: 1 gwei, maxCalls: 1})
        );
    }

    // ---------- 가게 금고(작업기록 3.69) ----------

    function test_vault_reservesMaxCostAndRefunds() public {
        uint64 storeId = storeRegister();
        uint256 before = fund.vaultOf(storeId);
        run(STORE_PK, address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true)), false);
        uint256 spent = before - fund.vaultOf(storeId);
        assertTrue(spent > 0, "charged");
        // maxCost = (검증 150만 + 실행 150만 + 사전 6만 + 페이마스터 20만 + 사후 10만) × 2 gwei ≈ 0.0067 ETH. 실제 비용은 훨씬 적다.
        assertTrue(spent < 0.005 ether, "refunded the unused reservation");
        assertTrue(fund.balance() >= fund.vaultOf(storeId), "vaults never exceed the EntryPoint deposit");
    }

    function test_vault_emptyVaultNotSponsored() public {
        uint64 storeId = storeRegister();
        // 주인이 금고를 다 꺼내면 그 가게에 대한 작업은 대납되지 않는다(손님 주문도)
        fund.deposit{value: 1 ether}(sid); // 다른 가게 금고는 차 있다(EntryPoint 잔액은 충분)
        address acct = accountOf(STORE_PK);
        uint256 all = fund.vaultOf(storeId);
        vm.prank(acct);
        fund.withdraw(storeId, payable(acct), all);
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId)))), true);
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(12));
    }

    function test_vault_otherStoresVaultCannotPay() public {
        uint64 storeId = storeRegister();
        // sid(기본 시험 가게)의 주문을 storeId 금고로 내려 하면 거부한다
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(sid)))), true);
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(10));
        // 가게번호 없이(paymasterData 없음) 보내도 거부한다
        op = buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId)))), true);
        op.paymasterAndData = abi.encodePacked(address(fund), uint128(200_000), uint128(100_000));
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(11));
    }

    function test_vault_nonOwnerRegistryCallNotSponsored() public {
        uint64 storeId = storeRegister();
        // 손님 계정이 이 가게 금고로 레지스트리를 부르려 하면(주인이 아니라 어차피 실패할 일) 대납하지 않는다
        PackedUserOperation memory op =
            buildOp(CUSTOMER_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, false))), true);
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(10));
    }

    function test_vault_orderCallsOfOtherStoreNotSponsored() public {
        uint64 storeId = storeRegister();
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        // 없는 주문(가게번호 0)에 대한 호출은 어느 금고도 내지 않는다
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(address(esc), abi.encodeCall(OrderEscrow.cancel, (uint64(99)))), false);
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(10));
        // 자기 주문 취소는 그 가게 금고가 낸다
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.cancel, (uint64(1))), false);
        assertEq(status(1), uint256(OrderEscrow.Status.Refunded));
    }

    function test_vault_depositAnyoneWithdrawOwnerOnly() public {
        uint64 storeId = storeRegister();
        // 누구나 채울 수 있다(단골·상인회)
        vm.deal(address(0xBEEF), 1 ether);
        vm.prank(address(0xBEEF));
        fund.deposit{value: 0.2 ether}(storeId);
        assertEq(fund.vaultOf(storeId), VAULT_DEPOSIT + 0.2 ether);
        // 없는 가게번호에는 넣을 수 없다
        vm.expectRevert(StoreVault.NoStore.selector);
        fund.deposit{value: 1}(storeId + 5);
        // 꺼내기는 주인 계정만
        vm.prank(address(0xBEEF));
        vm.expectRevert(StoreVault.NotOwner.selector);
        fund.withdraw(storeId, payable(address(0xBEEF)), 1);
        address acct = accountOf(STORE_PK);
        vm.prank(acct);
        vm.expectRevert(StoreVault.Insufficient.selector);
        fund.withdraw(storeId, payable(acct), 100 ether);
    }

    function test_vault_withdrawByPasskeySponsoredByOwnVault() public {
        uint64 storeId = storeRegister();
        address acct = accountOf(STORE_PK);
        uint256 before = acct.balance;
        run(STORE_PK, address(fund), abi.encodeCall(StoreVault.withdraw, (storeId, payable(acct), 0.3 ether)), false);
        assertEq(acct.balance, before + 0.3 ether, "withdrawn to the account");
        assertTrue(fund.vaultOf(storeId) < VAULT_DEPOSIT - 0.3 ether, "gas also came from the vault");
    }

    function test_account_vaultCallsOnly_depositAndWithdraw() public {
        uint64 storeId = storeRegister();
        // 금고의 다른 함수(addStake)나 다른 주소로 돈 보내기는 계정이 거부한다
        Execution[] memory calls = new Execution[](1);
        calls[0] = Execution(address(fund), 1, abi.encodeCall(StoreVault.addStake, (1)));
        assertEq(accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), ERC4337Utils.SIG_VALIDATION_FAILED, "addStake");
        calls[0] = Execution(address(0xDEAD), 1, "");
        assertEq(accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), ERC4337Utils.SIG_VALIDATION_FAILED, "send eth");
        calls[0] = Execution(address(fund), 1, abi.encodeCall(StoreVault.deposit, (storeId)));
        assertEq(accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), ERC4337Utils.SIG_VALIDATION_SUCCESS, "deposit");
        calls[0] = Execution(address(fund), 1, abi.encodeCall(StoreVault.withdraw, (storeId, payable(address(1)), 1)));
        assertEq(accountValidation(STORE_PK, abi.encodeCall(IERC7821.execute, (BATCH, abi.encode(calls)))), ERC4337Utils.SIG_VALIDATION_FAILED, "withdraw with value");
    }

    // ---------- 패스키 바꾸기(계정 옮기기, 작업기록 3.71) ----------

    uint256 constant NEW_STORE_PK = 0x5703E2;

    function test_setSigner_movesAccountToNewPasskey() public {
        uint64 storeId = storeRegister();
        skip(1 days);
        setOrderKeyWithPasskey(ORDER_KEY_PK);
        address acct = accountOf(STORE_PK);
        (bytes32 nx, bytes32 ny) = key(NEW_STORE_PK);
        run(STORE_PK, acct, abi.encodeCall(ZeroAccount.setSigner, (nx, ny)), false);
        // 팩토리가 새 공개키로 이 계정을 찾는다
        assertTrue(factory.accountOf(nx, ny) == acct, "factory maps the new key to the account");
        // 주문 처리 키는 지워졌다
        (bytes32 okx,) = ZeroAccount(payable(acct)).orderKey();
        assertEq(uint256(okx), 0, "order key cleared");
        // 새 패스키로 같은 계정에 서명할 수 있고, 옛 패스키는 거부된다
        skip(1 days);
        PackedUserOperation memory op = buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, false))), false);
        sign(NEW_STORE_PK, op);
        send(op);
        assertTrue(!reg.isActive(storeId), "new passkey controls the store");
        op = buildOp(STORE_PK, batch(address(reg), abi.encodeCall(StoreRegistry.setActive, (storeId, true))), false);
        sign(STORE_PK, op);
        expectFail(op, bytes("AA24 signature error"));
    }

    function test_setSigner_onlySelfAndValidKey() public {
        storeRegister();
        ZeroAccount a = ZeroAccount(payable(accountOf(STORE_PK)));
        (bytes32 nx, bytes32 ny) = key(NEW_STORE_PK);
        vm.expectRevert(ZeroAccount.NotSelf.selector);
        a.setSigner(nx, ny);
        vm.prank(address(a));
        vm.expectRevert(ZeroAccount.BadOrderKey.selector);
        a.setSigner(bytes32(uint256(1)), bytes32(uint256(1)));
        vm.expectRevert(ZeroAccountFactory.NotAccount.selector);
        factory.noteSigner(nx, ny);
    }

    function test_setSigner_customerWithRelationSponsored() public {
        uint64 storeId = storeRegister();
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        address cust = accountOf(CUSTOMER_PK);
        (bytes32 nx, bytes32 ny) = key(0xC0FFEE2);
        // 정산한 적이 없는 손님은 이 가게 금고로 패스키를 바꾸지 못한다
        PackedUserOperation memory op = buildOp(CUSTOMER_PK, batch(cust, abi.encodeCall(ZeroAccount.setSigner, (nx, ny))), false);
        sign(CUSTOMER_PK, op);
        expectFail(op, notSponsored(10));
        // 정산한 뒤에는 된다
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.accept, (1, bytes32(0))), false);
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (1)), false);
        skip(1 days);
        run(STORE_PK, address(esc), abi.encodeCall(OrderEscrow.submitCode, (1, CODE)), false);
        run(CUSTOMER_PK, cust, abi.encodeCall(ZeroAccount.setSigner, (nx, ny)), false);
        assertTrue(factory.accountOf(nx, ny) == cust, "customer moved");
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
        // 금고는 "계정 자신"만 더 허용한다. 다른 계정 주소를 대상으로 한 호출은 여전히 거부한다.
        storeRegister();
        PackedUserOperation memory op = buildOp(STORE_PK, batch(accountOf(CUSTOMER_PK), hex"12345678"), false);
        sign(STORE_PK, op);
        expectFail(op, notSponsored(10));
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
        // 실행에서 되돌려질 작업(접수 전 주문의 준비 완료)을 하루 상한(3회)까지 보낸다. 그 가게 주문이라 금고가 대납한다.
        run(CUSTOMER_PK, address(esc), abi.encodeCall(OrderEscrow.placeOrder, (placeArgs(storeId))), true);
        for (uint256 i; i < 3; ++i) {
            runWithOrderKey(ORDER_KEY_PK, address(esc), abi.encodeCall(OrderEscrow.markReady, (uint64(1))));
        }
        (, uint32 okCount) = fund.orderKeyUse(accountOf(STORE_PK));
        assertEq(okCount, 3, "order key quota used");
        // 키 작업은 그날 더 대납되지 않는다
        PackedUserOperation memory op = buildOrderKeyOp(batch(address(esc), abi.encodeCall(OrderEscrow.markReady, (uint64(1)))));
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
        new ZeroAccount(ep, address(0), address(esc), address(fund));
        vm.expectRevert(abi.encodeWithSelector(ZeroAccount.CallNotAllowed.selector, uint256(0)));
        new ZeroAccount(ep, address(reg), address(0), address(fund));
        vm.expectRevert(abi.encodeWithSelector(ZeroAccount.CallNotAllowed.selector, uint256(0)));
        new ZeroAccount(ep, address(reg), address(esc), address(0));
    }
}
