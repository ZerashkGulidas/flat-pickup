// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {IEntryPoint, IPaymaster, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {ERC7579Utils, Execution} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {IERC7821} from "@openzeppelin/contracts/interfaces/draft-IERC7821.sol";

/// 가스 기금 페이마스터(명세 2.10). 이 프로토콜의 계정(ZeroAccount)이 이 프로토콜의 컨트랙트(StoreRegistry·OrderEscrow)를 부르는 가스만 대신 낸다.
/// 관리자가 없다. 누구나 충전할 수 있고, 인출 함수가 없으며, 스테이크는 풀 수 없다.
///
/// 하루 상한은 검증 단계에서 시각을 읽을 수 없어서(ERC-7562가 TIMESTAMP를 막는다) 이렇게 처리한다.
/// - 사후 처리(postOp)가 날짜를 넘기며 실제 사용량을 기록한다.
/// - 검증은 기록된 사용량이 상한에 닿았으면 "기록된 날의 다음 날부터 유효"로 돌려준다(validAfter).
///   기록된 날이 이미 지났으면 그 시각은 과거라 바로 유효하고, 사후 처리가 새 날로 초기화한다.
/// 한 묶음 안의 여러 작업은 사후 처리 전에 함께 검증되므로 상한을 묶음 하나만큼 넘을 수 있다.
contract GasFund is IPaymaster {
    struct Limits {
        uint32 perAccountDaily; // 계정당 하루 대납 횟수
        uint128 dailyBudget; // 기금 전체 하루 대납액(wei)
        uint128 maxCostPerOp; // 작업 하나의 최대 가스비(wei, 검증 때 maxCost로 본다)
        uint128 maxFeePerGas; // 가스 가격 상한(wei)
        uint8 maxCalls; // 묶음 안 호출 수 상한
    }

    struct AccountUse {
        uint32 day;
        uint32 count;
    }

    struct Budget {
        uint32 day;
        uint128 spent;
    }

    error NotEntryPoint();
    error NotSponsored(uint8 reason);
    error BadLimits();

    IEntryPoint public immutable entryPoint;
    address public immutable factory;
    bytes32 public immutable accountCodeHash;
    address public immutable registry;
    address public immutable escrow;
    uint32 public immutable perAccountDaily;
    uint128 public immutable dailyBudget;
    uint128 public immutable maxCostPerOp;
    uint128 public immutable maxFeePerGas;
    uint8 public immutable maxCalls;

    mapping(address account => AccountUse) public accountUse;
    /// 주문 처리 키 작업(nonce 열 ORDER_KEY_NONCE_KEY)의 하루 횟수는 따로 센다. 털린 기기 키가 하루 횟수를 다 써서
    /// 주인의 패스키 작업(키 지우기 포함)을 막지 못하게 하려는 것이다(독립 검토, 작업기록 3.62). 상한은 같은 perAccountDaily다.
    mapping(address account => AccountUse) public orderKeyUse;
    uint192 public constant ORDER_KEY_NONCE_KEY = 0xd0;
    Budget public budget;

    bytes4 private constant CREATE_ACCOUNT = bytes4(keccak256("createAccount(bytes32,bytes32)"));
    bytes32 private constant BATCH_MODE = bytes32(uint256(1) << 248); // ERC-7821 묶음, 기본 실행, opData 없음

    event Funded(address indexed from, uint256 amount);
    event Sponsored(address indexed account, uint256 actualGasCost);

    constructor(
        IEntryPoint ep,
        address factory_,
        bytes32 accountCodeHash_,
        address registry_,
        address escrow_,
        Limits memory l
    ) {
        if (l.maxCostPerOp > l.dailyBudget || l.perAccountDaily == 0 || l.maxCalls == 0) revert BadLimits();
        entryPoint = ep;
        factory = factory_;
        accountCodeHash = accountCodeHash_;
        registry = registry_;
        escrow = escrow_;
        perAccountDaily = l.perAccountDaily;
        dailyBudget = l.dailyBudget;
        maxCostPerOp = l.maxCostPerOp;
        maxFeePerGas = l.maxFeePerGas;
        maxCalls = l.maxCalls;
    }

    // ---------- 충전 (누구나, 인출 없음) ----------

    function fund() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
        emit Funded(msg.sender, msg.value);
    }

    /// 번들러가 요구하는 스테이크. 이 계약에는 unlockStake·withdrawStake를 부르는 함수가 없어 영구히 잠긴다.
    function addStake(uint32 unstakeDelaySec) external payable {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    function balance() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }

    // ---------- ERC-4337 ----------

    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256 maxCost)
        external
        view
        returns (bytes memory context, uint256 validationData)
    {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _checkOp(op, maxCost);

        uint48 validAfter;
        bool orderKeyOp = uint192(op.nonce >> 64) == ORDER_KEY_NONCE_KEY;
        AccountUse memory u = orderKeyOp ? orderKeyUse[op.sender] : accountUse[op.sender];
        if (u.count >= perAccountDaily) validAfter = _nextDay(u.day);
        Budget memory b = budget;
        if (b.spent + maxCost > dailyBudget) {
            uint48 t = _nextDay(b.day);
            if (t > validAfter) validAfter = t;
        }
        context = abi.encode(op.sender, orderKeyOp);
        validationData = ERC4337Utils.packValidationData(true, validAfter, 0);
    }

    function postOp(PostOpMode, bytes calldata context, uint256 actualGasCost, uint256) external {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        (address account, bool orderKeyOp) = abi.decode(context, (address, bool));
        uint32 today = uint32(block.timestamp / 1 days);

        AccountUse storage u = orderKeyOp ? orderKeyUse[account] : accountUse[account];
        if (u.day != today) {
            u.day = today;
            u.count = 0;
        }
        u.count += 1;

        Budget storage b = budget;
        if (b.day != today) {
            b.day = today;
            b.spent = 0;
        }
        b.spent += uint128(actualGasCost);
        emit Sponsored(account, actualGasCost);
    }

    // ---------- 대납 조건 ----------

    function _checkOp(PackedUserOperation calldata op, uint256 maxCost) private view {
        if (maxCost > maxCostPerOp) revert NotSponsored(1);
        if (ERC4337Utils.maxFeePerGas(op) > maxFeePerGas) revert NotSponsored(2);

        // 계정: 새로 만드는 경우 이 팩토리의 createAccount여야 하고, 이미 있으면 이 팩토리가 만든 복제본이어야 한다.
        if (op.initCode.length != 0) {
            if (ERC4337Utils.factory(op) != factory) revert NotSponsored(3);
            bytes calldata data = ERC4337Utils.factoryData(op);
            if (data.length != 68 || bytes4(data[0:4]) != CREATE_ACCOUNT) revert NotSponsored(4);
        } else if (op.sender.codehash != accountCodeHash) {
            revert NotSponsored(5);
        }

        // 호출: 계정의 execute(묶음)이고, 대상은 StoreRegistry·OrderEscrow·계정 자신, 보내는 돈은 0이어야 한다.
        // 계정 자신에게 하는 호출은 주문 처리 키 정하기(setOrderKey)뿐이다. 그 밖의 자기 호출은 계정이 검증에서 거부한다(작업기록 3.62).
        bytes calldata cd = op.callData;
        if (cd.length < 4 || bytes4(cd[0:4]) != IERC7821.execute.selector) revert NotSponsored(6);
        (bytes32 mode, bytes calldata executionData) = _decodeExecute(cd[4:]);
        if (mode != BATCH_MODE) revert NotSponsored(7);
        Execution[] calldata calls = ERC7579Utils.decodeBatch(executionData);
        if (calls.length == 0 || calls.length > maxCalls) revert NotSponsored(8);
        for (uint256 i; i < calls.length; ++i) {
            address t = calls[i].target;
            if ((t != registry && t != escrow && t != op.sender) || calls[i].value != 0) revert NotSponsored(9);
        }
    }

    /// execute(bytes32 mode, bytes executionData)의 인수를 calldata 그대로 꺼낸다.
    function _decodeExecute(bytes calldata args) private pure returns (bytes32 mode, bytes calldata data) {
        if (args.length < 96) revert NotSponsored(10);
        mode = bytes32(args[0:32]);
        uint256 off = uint256(bytes32(args[32:64]));
        if (off > args.length - 32) revert NotSponsored(10);
        uint256 len = uint256(bytes32(args[off:off + 32]));
        if (len > args.length - off - 32) revert NotSponsored(10);
        data = args[off + 32:off + 32 + len];
    }

    function _nextDay(uint32 day) private pure returns (uint48) {
        return uint48((uint256(day) + 1) * 1 days);
    }
}
