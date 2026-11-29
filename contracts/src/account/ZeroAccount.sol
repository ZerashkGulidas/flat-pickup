// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {AbstractSigner} from "@openzeppelin/contracts/utils/cryptography/signers/AbstractSigner.sol";
import {SignerP256} from "@openzeppelin/contracts/utils/cryptography/signers/SignerP256.sol";
import {SignerWebAuthn} from "@openzeppelin/contracts/utils/cryptography/signers/SignerWebAuthn.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {IERC7821} from "@openzeppelin/contracts/interfaces/draft-IERC7821.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {ERC7579Utils} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";

/// 패스키 스마트 계정(명세 2.5). 손님과 가게가 같은 계정을 쓴다.
/// OpenZeppelin의 Account(ERC-4337), SignerWebAuthn(패스키 서명 검증), ERC7821(묶음 실행)을 조립했고,
/// 직접 짠 부분은 초기화, 실행 권한, 호출 제한뿐이다. 관리자·업그레이드·키 교체 함수는 없다.
/// 팩토리가 최소 프록시(ERC-1167)로 복제해 쓴다. 이 구현 계약 자체는 서명을 받지 않는다.
///
/// 호출 제한(명세 2.5, 작업기록 3.29·3.52): 이 계정은 StoreRegistry와 OrderEscrow만 부르고 ETH를 보내지 않는다.
/// 나쁜 주문 페이지 버전이 서명을 받아 가도 다른 주소로 돈을 옮기거나 다른 계약을 부를 수 없게 하려는 것이다.
/// 검증 단계(validateUserOp)에서 서명 실패로 돌려주고, 실행 단계(execute)에서도 한 번 더 막는다.
/// 토큰 에스크로 단계의 결제 토큰 approve(OrderEscrow, 주문당 상한 이하)는 그때 새 버전에서 더한다.
contract ZeroAccount is Account, SignerWebAuthn, ERC7821, Initializable {
    IEntryPoint private immutable _entryPoint;
    address private immutable _self;
    address private immutable _registry;
    address private immutable _escrow;

    error CallNotAllowed(uint256 index);

    // P-256 생성점. SignerP256 생성자가 유효한 공개키를 요구해서 넣는 자리표시값이고,
    // 구현 계약은 아래 _rawSignatureValidation에서 모든 서명을 거부한다.
    bytes32 private constant GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296;
    bytes32 private constant GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5;

    constructor(IEntryPoint ep, address registry, address escrow) SignerP256(GX, GY) {
        _entryPoint = ep;
        _self = address(this);
        _registry = registry;
        _escrow = escrow;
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

    /// 호출 제한을 어기는 작업은 서명과 상관없이 검증 실패다. 번들러가 받지 않으므로 가스도 들지 않는다.
    function _validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, bytes calldata signature)
        internal
        override
        returns (uint256)
    {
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

    function _allowedCall(Execution calldata c) private view returns (bool) {
        return (c.target == _registry || c.target == _escrow) && c.value == 0;
    }

    /// callData가 execute(묶음, 기본 실행)이고 모든 호출이 허용 대상이며 보내는 돈이 0인가.
    function _allowedCallData(bytes calldata cd) private view returns (bool) {
        if (cd.length < 100 || bytes4(cd[0:4]) != IERC7821.execute.selector) return false;
        bytes calldata args = cd[4:];
        if (!supportsExecutionMode(bytes32(args[0:32]))) return false;
        uint256 off = uint256(bytes32(args[32:64]));
        if (off > args.length - 32) return false;
        uint256 len = uint256(bytes32(args[off:off + 32]));
        if (len > args.length - off - 32) return false;
        Execution[] calldata calls = ERC7579Utils.decodeBatch(args[off + 32:off + 32 + len]);
        if (calls.length == 0) return false;
        for (uint256 i; i < calls.length; ++i) {
            if (!_allowedCall(calls[i])) return false;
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
