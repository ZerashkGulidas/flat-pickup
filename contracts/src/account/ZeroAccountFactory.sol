// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ZeroAccount} from "./ZeroAccount.sol";

/// 패스키 공개키로 계정 주소를 미리 정하는 팩토리(명세 5.4).
/// 같은 패스키면 어느 기기·어느 미러에서 계산해도 같은 주소가 나온다.
/// 계정은 첫 UserOperation의 initCode로 만들어지고, 그 가스는 가스 기금이 낸다.
/// 계정이 부를 수 있는 계약(StoreRegistry, OrderEscrow)은 배포 때 정해 구현 계약에 박는다(호출 제한, 명세 2.5).
contract ZeroAccountFactory {
    ZeroAccount public immutable implementation;
    /// 가스 기금이 "이 팩토리의 계정인가"를 확인할 때 쓰는 복제본 코드 해시.
    bytes32 public immutable cloneCodeHash;

    event AccountCreated(address indexed account, bytes32 qx, bytes32 qy);

    constructor(IEntryPoint ep, address registry, address escrow) {
        implementation = new ZeroAccount(ep, registry, escrow);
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
            emit AccountCreated(account, qx, qy);
        }
    }

    function getAddress(bytes32 qx, bytes32 qy) public view returns (address) {
        return Clones.predictDeterministicAddress(address(implementation), _salt(qx, qy));
    }

    function _salt(bytes32 qx, bytes32 qy) private pure returns (bytes32) {
        return keccak256(abi.encode(qx, qy));
    }
}
