// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

/// 바이트를 컨트랙트 코드로 한 번 저장하고 읽는다(상세본 5.1 메뉴 본문).
library SSTORE2 {
    error WriteFailed();

    function write(bytes memory data) internal returns (address ptr) {
        // 코드 = 0x00(실행 방지) ++ data. 생성 코드는 그 코드를 그대로 돌려준다.
        bytes memory runtime = abi.encodePacked(hex"00", data);
        bytes memory creation = abi.encodePacked(
            hex"63", uint32(runtime.length), // PUSH4 len
            hex"80600e6000396000f3", // DUP1 PUSH1 0x0e PUSH1 0 CODECOPY PUSH1 0 RETURN
            runtime
        );
        assembly {
            ptr := create(0, add(creation, 0x20), mload(creation))
        }
        if (ptr == address(0)) revert WriteFailed();
    }

    function read(address ptr) internal view returns (bytes memory data) {
        uint256 size = ptr.code.length;
        if (size == 0) return data;
        data = new bytes(size - 1);
        assembly {
            extcodecopy(ptr, add(data, 0x20), 1, sub(size, 1))
        }
    }
}
