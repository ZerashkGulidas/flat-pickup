// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ZeroAccount} from "./ZeroAccount.sol";

/// 패스키 공개키로 계정 주소를 미리 정하는 팩토리(명세 5.4).
/// 같은 패스키면 어느 기기·어느 미러에서 계산해도 같은 주소가 나온다.
/// 계정은 첫 UserOperation의 initCode로 만들어지고, 그 가스는 가스 기금이 낸다.
/// 계정이 부를 수 있는 계약(StoreRegistry, OrderEscrow, 가게 금고)은 배포 때 정해 구현 계약에 박는다(호출 제한, 명세 2.5).
/// 계정이 패스키를 바꾸면(계정 옮기기) 새 공개키 → 계정을 적어 둔다(accountOf). 새 패스키로 계정을 다시 찾을 때 쓴다.
/// 공개키는 계정 생성·서명자 기록 이벤트로 누구나 볼 수 있다. 그래서 기록은 "그 계정이 지금도 그 키로 서명할 때만" 믿고,
/// 다른 계정이 이미 쓰는 키로는 옮기지 못하게 한다(작업기록 3.98: 전에는 남의 키로 setSigner를 부르면 accountOf가 가로채졌다).
contract ZeroAccountFactory {
    ZeroAccount public immutable implementation;
    /// 가스 기금이 "이 팩토리의 계정인가"를 확인할 때 쓰는 복제본 코드 해시.
    bytes32 public immutable cloneCodeHash;

    /// 이 팩토리가 만든 계정
    mapping(address account => bool) public created;
    /// 패스키를 바꾼 계정: keccak256(qx, qy) → 계정
    mapping(bytes32 keyHash => address) public movedTo;

    event AccountCreated(address indexed account, bytes32 qx, bytes32 qy);
    event SignerNoted(address indexed account, bytes32 qx, bytes32 qy);

    error NotAccount();
    error KeyInUse();

    constructor(IEntryPoint ep, address registry, address escrow, address vault) {
        implementation = new ZeroAccount(ep, registry, escrow, vault);
        // ERC-1167 최소 프록시 런타임 코드(45바이트)
        cloneCodeHash = keccak256(
            abi.encodePacked(hex"363d3d373d3d3d363d73", address(implementation), hex"5af43d82803e903d91602b57fd5bf3")
        );
    }

    function createAccount(bytes32 qx, bytes32 qy) external returns (address account) {
        account = getAddress(qx, qy);
        if (account.code.length == 0) {
            Clones.cloneDeterministic(address(implementation), _salt(qx, qy));
            ZeroAccount(payable(account)).initialize(qx, qy);
            created[account] = true;
            emit AccountCreated(account, qx, qy);
        }
    }

    /// 계정이 패스키를 바꿀 때 부른다(ZeroAccount.setSigner). 이 팩토리가 만든 계정만.
    /// 다른 계정(옮겨 온 계정이나 이 키의 원래 주소 계정)이 지금 이 키로 서명하면 되돌린다. 그러면 계정의 setSigner도 되돌려진다.
    function noteSigner(bytes32 qx, bytes32 qy) external {
        if (!created[msg.sender]) revert NotAccount();
        bytes32 k = _salt(qx, qy);
        address prev = movedTo[k];
        if (prev != address(0) && prev != msg.sender && _usesKey(prev, qx, qy)) revert KeyInUse();
        address orig = getAddress(qx, qy);
        if (orig != msg.sender && created[orig] && _usesKey(orig, qx, qy)) revert KeyInUse();
        movedTo[k] = msg.sender;
        emit SignerNoted(msg.sender, qx, qy);
    }

    /// 이 공개키로 서명하는 계정: 패스키를 바꿔 옮겨 온 계정이 지금도 이 키를 쓰면 그것, 아니면 이 공개키로 만들어지는 주소.
    /// 옮겨 온 계정을 먼저 본다. 원래 주소를 먼저 보면 남이 createAccount(그 키)로 빈 계정을 만들어 가로챌 수 있다.
    function accountOf(bytes32 qx, bytes32 qy) external view returns (address) {
        address m = movedTo[_salt(qx, qy)];
        if (m != address(0) && _usesKey(m, qx, qy)) return m;
        return getAddress(qx, qy);
    }

    function getAddress(bytes32 qx, bytes32 qy) public view returns (address) {
        return Clones.predictDeterministicAddress(address(implementation), _salt(qx, qy));
    }

    function _usesKey(address account, bytes32 qx, bytes32 qy) private view returns (bool) {
        (bytes32 x, bytes32 y) = ZeroAccount(payable(account)).signer();
        return x == qx && y == qy;
    }

    function _salt(bytes32 qx, bytes32 qy) private pure returns (bytes32) {
        return keccak256(abi.encode(qx, qy));
    }
}
