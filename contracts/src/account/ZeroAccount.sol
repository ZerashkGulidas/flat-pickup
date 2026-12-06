// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {AbstractSigner} from "@openzeppelin/contracts/utils/cryptography/signers/AbstractSigner.sol";
import {SignerP256} from "@openzeppelin/contracts/utils/cryptography/signers/SignerP256.sol";
import {SignerWebAuthn} from "@openzeppelin/contracts/utils/cryptography/signers/SignerWebAuthn.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {IERC7821} from "@openzeppelin/contracts/interfaces/draft-IERC7821.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {ERC7579Utils} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";

interface IKeyBook {
    function noteSigner(bytes32 qx, bytes32 qy) external;
}

/// 패스키 스마트 계정(명세 2.5). 손님과 가게가 같은 계정을 쓴다.
/// OpenZeppelin의 Account(ERC-4337), SignerWebAuthn(패스키 서명 검증), ERC7821(묶음 실행)을 조립했고,
/// 직접 짠 부분은 초기화, 실행 권한, 호출 제한, 패스키 바꾸기뿐이다. 관리자·업그레이드 함수는 없다.
/// 팩토리가 최소 프록시(ERC-1167)로 복제해 쓴다. 이 구현 계약 자체는 서명을 받지 않는다.
///
/// 호출 제한(명세 2.5, 작업기록 3.29·3.52): 이 계정은 StoreRegistry와 OrderEscrow만 부르고 ETH를 보내지 않는다.
/// 예외는 가게 금고(StoreVault, 작업기록 3.69)다. 금고에 넣기(deposit, ETH를 보냄)와 자기 가게 금고에서 꺼내기(withdraw)만 부를 수 있다.
/// 나쁜 주문 페이지 버전이 서명을 받아 가도 다른 주소로 돈을 옮기거나 다른 계약을 부를 수 없게 하려는 것이다.
/// 검증 단계(validateUserOp)에서 서명 실패로 돌려주고, 실행 단계(execute)에서도 한 번 더 막는다.
/// 토큰 에스크로 단계의 결제 토큰 approve(OrderEscrow, 주문당 상한 이하)는 그때 새 버전에서 더한다.
///
/// 주문 처리 키(작업기록 3.61·3.62): 가게가 주문마다 지문·얼굴 인증을 세 번(접수, 준비 완료, 코드 확인) 하지 않게, 가게 기기 안에서
/// 만든 꺼낼 수 없는 P-256 키(WebCrypto)를 계정에 하나 둘 수 있다. 이 키의 서명은 UserOperation 검증에서만 받고, 그 작업의 호출이
/// 모두 OrderEscrow의 accept·markReady·submitCode일 때만 통과한다. 돈을 옮기거나 취소·노쇼·메뉴·보안 칸·키를 바꾸는 일은 계속
/// 패스키만 한다. 키는 패스키로 서명한 묶음 안의 자기 호출(setOrderKey)로만 정하고 지운다. 이 계정은 ERC-1271(isValidSignature)을 두지 않는다.
/// 서명 형식: 0xd0 || validUntil(6바이트) || r || s(71바이트, s는 곡선 차수의 절반 이하), 서명한 값은 sha256(UserOperation 해시 || validUntil)
/// (WebCrypto ECDSA가 메시지를 SHA-256으로 해시한다). 독립 검토(작업기록 3.62)에 따라 키 작업은 ① 전용 nonce 열(ORDER_KEY_NONCE_KEY)만 써서
/// 패스키 작업의 순번을 건드리지 못하고(가스 기금도 하루 횟수를 따로 센다) ② 페이마스터(가스 기금)가 있어야 하며 ③ 유효 기한이 있어야 한다.
///
/// 패스키 바꾸기(계정 옮기기, 명세 5.4, 작업기록 3.71): 패스키는 주문 페이지 주소(도메인)에 묶여, 가게가 주소를 바꾸면 새 주소에서 만든 패스키는
/// 이 계정에 서명할 수 없다. 지금 패스키로 서명한 묶음 안의 자기 호출(setSigner)로 새 패스키 공개키를 서명자로 바꾼다. 계정 주소, 주문 기록,
/// 가게 소유, 단골 관계가 그대로 남는다. 바꾼 뒤 팩토리에 새 공개키 → 이 계정을 적어, 새 패스키로 계정을 다시 찾을 수 있게 한다.
contract ZeroAccount is Account, SignerWebAuthn, ERC7821, Initializable {
    IEntryPoint private immutable _entryPoint;
    address private immutable _self;
    address private immutable _registry;
    address private immutable _escrow;
    address private immutable _vault;
    address private immutable _factory;

    error CallNotAllowed(uint256 index);
    error NotSelf();
    error BadOrderKey();

    event OrderKeySet(bytes32 x, bytes32 y);
    event SignerChanged(bytes32 qx, bytes32 qy);

    bytes1 private constant ORDER_KEY_SIG = 0xd0;
    /// 주문 처리 키 작업이 쓰는 nonce 열(UserOperation nonce의 위 192비트). 패스키 작업은 0열을 쓴다.
    uint192 public constant ORDER_KEY_NONCE_KEY = 0xd0;
    bytes4 private constant ACCEPT = bytes4(keccak256("accept(uint64,bytes32)"));
    bytes4 private constant MARK_READY = bytes4(keccak256("markReady(uint64)"));
    bytes4 private constant SUBMIT_CODE = bytes4(keccak256("submitCode(uint64,bytes32)"));
    bytes4 private constant VAULT_DEPOSIT = bytes4(keccak256("deposit(uint64)"));
    bytes4 private constant VAULT_WITHDRAW = bytes4(keccak256("withdraw(uint64,address,uint256)"));
    bytes4 private constant VAULT_SET_CAPS = bytes4(keccak256("setCaps(uint64,uint64,uint64,uint32,uint96)"));

    // 주문 처리 키(없으면 0, 0). 복제본(계정)의 저장 공간에 있다.
    bytes32 private _okX;
    bytes32 private _okY;

    // P-256 생성점. SignerP256 생성자가 유효한 공개키를 요구해서 넣는 자리표시값이고,
    // 구현 계약은 아래 _rawSignatureValidation에서 모든 서명을 거부한다.
    bytes32 private constant GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296;
    bytes32 private constant GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5;

    /// 팩토리가 만든다(msg.sender = 팩토리). vault는 가게 금고 주소다.
    constructor(IEntryPoint ep, address registry, address escrow, address vault) SignerP256(GX, GY) {
        // 주소 0은 ERC-7579 묶음에서 address(this)로 바뀌어 자기 호출이 열리므로 받지 않는다(독립 검토, 작업기록 3.62).
        if (registry == address(0) || escrow == address(0) || vault == address(0)) revert CallNotAllowed(0);
        _entryPoint = ep;
        _self = address(this);
        _registry = registry;
        _escrow = escrow;
        _vault = vault;
        _factory = msg.sender;
        _disableInitializers();
    }

    /// 팩토리가 복제 직후 한 번 부른다. 패스키 공개키(x, y)를 계정의 서명자로 정한다.
    function initialize(bytes32 qx, bytes32 qy) external initializer {
        _setSigner(qx, qy);
    }

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    /// 이 계정이 부를 수 있는 계약(호출 제한).
    function allowedTargets() external view returns (address registry, address escrow) {
        return (_registry, _escrow);
    }

    /// 가게 금고 주소(금고에 넣기·꺼내기만 부를 수 있다).
    function vault() external view returns (address) {
        return _vault;
    }

    /// 주문 처리 키(x, y). 없으면 (0, 0).
    function orderKey() external view returns (bytes32 x, bytes32 y) {
        return (_okX, _okY);
    }

    /// 주문 처리 키를 정하거나((0, 0)이면) 지운다. 계정 자신의 호출로만 된다(패스키로 서명한 묶음 안).
    function setOrderKey(bytes32 x, bytes32 y) external {
        if (msg.sender != address(this)) revert NotSelf();
        if ((x != 0 || y != 0) && !P256.isValidPublicKey(x, y)) revert BadOrderKey();
        _okX = x;
        _okY = y;
        emit OrderKeySet(x, y);
    }

    /// 서명자(패스키 공개키)를 바꾼다(계정 옮기기). 계정 자신의 호출로만 된다(지금 패스키로 서명한 묶음 안).
    /// 주문 처리 키는 지운다(옛 기기에 남은 키로 새 주소의 가게를 처리하지 않게). 팩토리에 새 공개키 → 이 계정을 적는다.
    function setSigner(bytes32 qx, bytes32 qy) external {
        if (msg.sender != address(this)) revert NotSelf();
        if (!P256.isValidPublicKey(qx, qy)) revert BadOrderKey();
        _setSigner(qx, qy);
        _okX = 0;
        _okY = 0;
        IKeyBook(_factory).noteSigner(qx, qy);
        emit SignerChanged(qx, qy);
    }

    /// 호출 제한을 어기는 작업은 서명과 상관없이 검증 실패다. 번들러가 받지 않으므로 가스도 들지 않는다.
    /// 주문 처리 키 서명(71바이트, 0xd0으로 시작)은 주문 처리 호출만 든 작업에서만 받는다.
    function _validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, bytes calldata signature)
        internal
        override
        returns (uint256)
    {
        if (signature.length == 71 && signature[0] == ORDER_KEY_SIG) {
            if (
                address(this) == _self || uint192(userOp.nonce >> 64) != ORDER_KEY_NONCE_KEY
                    || userOp.paymasterAndData.length < 20 || !_orderOnlyCallData(userOp.callData)
            ) return ERC4337Utils.SIG_VALIDATION_FAILED;
            bytes32 x = _okX;
            bytes32 y = _okY;
            uint48 validUntil = uint48(bytes6(signature[1:7]));
            if ((x == 0 && y == 0) || validUntil == 0) return ERC4337Utils.SIG_VALIDATION_FAILED;
            bytes32 h = sha256(abi.encodePacked(_signableUserOpHash(userOp, userOpHash), validUntil));
            bool ok = P256.verify(h, bytes32(signature[7:39]), bytes32(signature[39:71]), x, y);
            return ERC4337Utils.packValidationData(ok, 0, validUntil);
        }
        if (!_allowedCallData(userOp.callData)) return ERC4337Utils.SIG_VALIDATION_FAILED;
        return super._validateUserOp(userOp, userOpHash, signature);
    }

    /// 실행 단계에서도 같은 제한을 건다(검증을 거치지 않는 경로가 생겨도 막히게).
    function execute(bytes32 mode, bytes calldata executionData) public payable override {
        if (msg.value != 0) revert CallNotAllowed(type(uint256).max);
        Execution[] calldata calls = ERC7579Utils.decodeBatch(executionData);
        for (uint256 i; i < calls.length; ++i) {
            if (!_allowedCall(calls[i])) revert CallNotAllowed(i);
        }
        super.execute(mode, executionData);
    }

    /// 허용 호출: StoreRegistry·OrderEscrow, 계정 자신의 setOrderKey·setSigner, 가게 금고의 deposit(ETH를 보냄)·withdraw·setCaps(작업기록 3.99).
    /// 돈을 보낼 수 있는 곳은 금고 deposit뿐이다.
    function _allowedCall(Execution calldata c) private view returns (bool) {
        if (c.target == _vault && c.callData.length >= 4) {
            bytes4 vs = bytes4(c.callData[0:4]);
            if (vs == VAULT_DEPOSIT) return c.callData.length == 36;
            if (vs == VAULT_WITHDRAW) return c.value == 0 && c.callData.length == 100;
            if (vs == VAULT_SET_CAPS) return c.value == 0 && c.callData.length == 164;
            return false;
        }
        if (c.value != 0) return false;
        if (c.target == _registry || c.target == _escrow) return true;
        if (c.target != address(this) || c.callData.length != 68) return false;
        bytes4 sel = bytes4(c.callData[0:4]);
        return sel == this.setOrderKey.selector || sel == this.setSigner.selector;
    }

    /// 주문 처리 키가 서명할 수 있는 호출: OrderEscrow의 accept·markReady·submitCode, 보내는 돈 0.
    function _orderCall(Execution calldata c) private view returns (bool) {
        if (c.target != _escrow || c.value != 0 || c.callData.length < 4) return false;
        bytes4 sel = bytes4(c.callData[0:4]);
        return sel == ACCEPT || sel == MARK_READY || sel == SUBMIT_CODE;
    }

    /// callData가 execute(묶음, 기본 실행)이면 묶음 자료의 위치(cd[start:end]). 아니면 ok = false.
    function _batchRange(bytes calldata cd) private view returns (bool ok, uint256 start, uint256 end) {
        if (cd.length < 100 || bytes4(cd[0:4]) != IERC7821.execute.selector) return (false, 0, 0);
        bytes calldata args = cd[4:];
        if (!supportsExecutionMode(bytes32(args[0:32]))) return (false, 0, 0);
        uint256 off = uint256(bytes32(args[32:64]));
        if (off > args.length - 32) return (false, 0, 0);
        uint256 len = uint256(bytes32(args[off:off + 32]));
        if (len > args.length - off - 32) return (false, 0, 0);
        return (true, 4 + off + 32, 4 + off + 32 + len);
    }

    /// callData가 execute(묶음, 기본 실행)이고 모든 호출이 허용 대상이며 보내는 돈이 0인가.
    function _allowedCallData(bytes calldata cd) private view returns (bool) {
        (bool ok, uint256 start, uint256 end) = _batchRange(cd);
        if (!ok) return false;
        Execution[] calldata calls = ERC7579Utils.decodeBatch(cd[start:end]);
        if (calls.length == 0) return false;
        for (uint256 i; i < calls.length; ++i) {
            if (!_allowedCall(calls[i])) return false;
        }
        return true;
    }

    /// callData가 주문 처리 호출만 든 묶음인가(주문 처리 키 서명용).
    function _orderOnlyCallData(bytes calldata cd) private view returns (bool) {
        (bool ok, uint256 start, uint256 end) = _batchRange(cd);
        if (!ok) return false;
        Execution[] calldata calls = ERC7579Utils.decodeBatch(cd[start:end]);
        if (calls.length == 0) return false;
        for (uint256 i; i < calls.length; ++i) {
            if (!_orderCall(calls[i])) return false;
        }
        return true;
    }

    function _rawSignatureValidation(bytes32 hash, bytes calldata signature)
        internal
        view
        override(AbstractSigner, SignerWebAuthn)
        returns (bool)
    {
        if (address(this) == _self) return false;
        return super._rawSignatureValidation(hash, signature);
    }

    /// 묶음 실행은 EntryPoint(서명이 확인된 UserOperation)나 계정 자신만 부를 수 있다.
    function _erc7821AuthorizedExecutor(address caller, bytes32 mode, bytes calldata executionData)
        internal
        view
        override
        returns (bool)
    {
        return caller == address(entryPoint()) || super._erc7821AuthorizedExecutor(caller, mode, executionData);
    }
}
