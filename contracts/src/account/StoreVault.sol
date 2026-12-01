// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {IEntryPoint, IPaymaster, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {ERC7579Utils, Execution} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {IERC7821} from "@openzeppelin/contracts/interfaces/draft-IERC7821.sol";

interface IVaultRegistry {
    function ownerOf(uint64 storeId) external view returns (address);
    function storeCount() external view returns (uint64);
}

interface IVaultEscrow {
    function storeOfOrder(uint64 orderId) external view returns (uint64);
    function relation(uint64 storeId, address customer) external view returns (uint32);
}

/// 가게 금고 페이마스터(명세 2.10, 작업기록 3.68·3.69). 공용 가스 기금을 없애고, 가게마다 자기 가게번호에 묶인 금고에서
/// 그 가게에 대한 가스를 낸다. 공용 기금은 결국 배포자가 채우게 되어 "개발자 일은 1회성" 원칙과 부딪혔다.
///
/// - 누구나 어느 가게의 금고든 채울 수 있다(deposit: 사장, 가족, 단골, 상인회). 꺼내기(withdraw)는 그 가게 주인 계정만 한다.
/// - 대납하는 일(묶음의 모든 호출이 paymasterData의 가게번호 S에 대한 것이어야 한다):
///   - 레지스트리 호출: 첫 인수가 S이고 보낸 계정이 S의 주인이다(메뉴·가격·영업·보안 칸 등).
///   - 에스크로 호출: placeOrder의 가게번호가 S이거나, 주문번호를 받는 함수의 그 주문이 S의 주문이다(손님 주문·취소, 가게 접수·준비 완료·코드 확인 등).
///   - 계정 자신의 호출(주문 처리 키 정하기, 패스키 바꾸기): 보낸 계정이 S의 주인이거나 S와 정산한 손님이다.
///   - 이 금고의 withdraw: S의 주인이 S의 금고에서 꺼낼 때.
/// - 가게 등록 자체는 대납하지 않는다(새 가게번호에 금고가 없다). 등록은 가게 계정이 자기 ETH로 내고, 같은 서명에서 남은 돈을 금고에 넣는다.
/// - 검증 때 최대 비용을 금고에서 먼저 뗀다(예약). 사후 처리에서 실제 비용과의 차이를 돌려준다. 그래서 한 번들의 여러 작업이 금고 잔액을 넘겨 쓰지 못한다.
/// - 하루 상한: 계정당 횟수(주문 처리 키 작업은 따로), 가게당 하루 대납액. 검증 단계는 시각을 읽을 수 없어(ERC-7562) 사후 처리가 날짜를 넘기며 기록하고,
///   검증은 상한에 닿았으면 "다음 날부터 유효"를 돌려준다(GasFund와 같은 방식).
/// - 관리자 없음. 스테이크는 풀 수 없다. 검증이 자기 저장 공간을 쓰고 레지스트리·에스크로를 읽으므로 스테이크가 필요하다(ERC-7562 STO-031·STO-033).
contract StoreVault is IPaymaster {
    struct Limits {
        uint32 perAccountDaily; // 계정당 하루 대납 횟수
        uint128 storeDailyBudget; // 가게 금고 하나의 하루 대납액(wei)
        uint128 maxCostPerOp; // 작업 하나의 최대 가스비(wei, 검증 때 maxCost로 본다)
        uint128 maxFeePerGas; // 가스 가격 상한(wei)
        uint8 maxCalls; // 묶음 안 호출 수 상한
    }

    struct Use {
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
    error NoStore();
    error NotOwner();
    error Insufficient();

    IEntryPoint public immutable entryPoint;
    address public immutable factory;
    bytes32 public immutable accountCodeHash;
    address public immutable registry;
    address public immutable escrow;
    uint32 public immutable perAccountDaily;
    uint128 public immutable storeDailyBudget;
    uint128 public immutable maxCostPerOp;
    uint128 public immutable maxFeePerGas;
    uint8 public immutable maxCalls;

    uint192 public constant ORDER_KEY_NONCE_KEY = 0xd0;

    mapping(uint64 storeId => uint256) public vaultOf;
    mapping(uint64 storeId => Budget) public storeBudget;
    mapping(address account => Use) public accountUse;
    /// 주문 처리 키 작업의 하루 횟수는 따로 센다. 털린 기기 키가 횟수를 다 써서 주인의 패스키 작업(키 지우기)을 막지 못하게(작업기록 3.62).
    mapping(address account => Use) public orderKeyUse;

    bytes4 private constant CREATE_ACCOUNT = bytes4(keccak256("createAccount(bytes32,bytes32)"));
    bytes32 private constant BATCH_MODE = bytes32(uint256(1) << 248);
    bytes4 private constant PLACE_ORDER =
        bytes4(keccak256("placeOrder((uint64,uint8,uint8,uint128,bytes32,bytes32,uint32,uint64,bytes))"));
    bytes4 private constant SET_ORDER_KEY = bytes4(keccak256("setOrderKey(bytes32,bytes32)"));
    bytes4 private constant SET_SIGNER = bytes4(keccak256("setSigner(bytes32,bytes32)"));

    event Deposited(uint64 indexed storeId, address indexed from, uint256 amount);
    event Withdrawn(uint64 indexed storeId, address indexed to, uint256 amount);
    event Sponsored(uint64 indexed storeId, address indexed account, uint256 cost);

    constructor(
        IEntryPoint ep,
        address factory_,
        bytes32 accountCodeHash_,
        address registry_,
        address escrow_,
        Limits memory l
    ) {
        if (l.maxCostPerOp > l.storeDailyBudget || l.perAccountDaily == 0 || l.maxCalls == 0) revert BadLimits();
        entryPoint = ep;
        factory = factory_;
        accountCodeHash = accountCodeHash_;
        registry = registry_;
        escrow = escrow_;
        perAccountDaily = l.perAccountDaily;
        storeDailyBudget = l.storeDailyBudget;
        maxCostPerOp = l.maxCostPerOp;
        maxFeePerGas = l.maxFeePerGas;
        maxCalls = l.maxCalls;
    }

    // ---------- 금고 ----------

    /// 가게 storeId의 금고를 채운다. 누구나 할 수 있다. 등록된 가게번호여야 한다(돈이 주인 없는 금고에 갇히지 않게).
    function deposit(uint64 storeId) external payable {
        if (storeId == 0 || storeId > IVaultRegistry(registry).storeCount()) revert NoStore();
        vaultOf[storeId] += msg.value;
        entryPoint.depositTo{value: msg.value}(address(this));
        emit Deposited(storeId, msg.sender, msg.value);
    }

    /// 가게 주인 계정이 자기 금고에서 꺼낸다(가게를 닫을 때 등).
    function withdraw(uint64 storeId, address payable to, uint256 amount) external {
        if (IVaultRegistry(registry).ownerOf(storeId) != msg.sender) revert NotOwner();
        if (amount > vaultOf[storeId]) revert Insufficient();
        vaultOf[storeId] -= amount;
        entryPoint.withdrawTo(to, amount);
        emit Withdrawn(storeId, to, amount);
    }

    /// 번들러가 요구하는 스테이크. 이 계약에는 unlockStake·withdrawStake를 부르는 함수가 없어 영구히 잠긴다.
    function addStake(uint32 unstakeDelaySec) external payable {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    /// EntryPoint에 맡긴 전체 잔액(모든 금고의 합 + 사후 처리 반올림 등으로 남은 몫).
    function balance() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }

    // ---------- ERC-4337 ----------

    function validatePaymasterUserOp(PackedUserOperation calldata op, bytes32, uint256 maxCost)
        external
        returns (bytes memory context, uint256 validationData)
    {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _checkOp(op, maxCost);
        uint64 storeId = _storeIdOf(op);
        _checkCalls(op, storeId);
        if (vaultOf[storeId] < maxCost) revert NotSponsored(12);
        bool orderKeyOp = uint192(op.nonce >> 64) == ORDER_KEY_NONCE_KEY;
        uint48 validAfter = _validAfter(op.sender, orderKeyOp, storeId, maxCost);
        // 예약: 최대 비용을 먼저 뗀다. 검증이 실패하면 번들 전체가 되돌려져 예약도 사라진다.
        vaultOf[storeId] -= maxCost;
        context = abi.encode(op.sender, orderKeyOp, storeId, maxCost, ERC4337Utils.paymasterPostOpGasLimit(op));
        validationData = ERC4337Utils.packValidationData(true, validAfter, 0);
    }

    function postOp(PostOpMode, bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas) external {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        (address account, bool orderKeyOp, uint64 storeId, uint256 reserved, uint256 postOpLimit) =
            abi.decode(context, (address, bool, uint64, uint256, uint256));
        // EntryPoint는 이 사후 처리에 쓴 가스와 남긴 가스의 10%(벌칙)를 더 뗀다. 둘의 합은 사후 처리 가스 한도를 넘지 않으므로
        // 한도만큼을 더해 금고에서 뗀다. 그래서 금고 합계가 EntryPoint 잔액을 넘지 않는다(조금 남는 몫은 어느 금고에도 속하지 않는다).
        uint256 cost = actualGasCost + postOpLimit * actualUserOpFeePerGas;
        if (cost > reserved) cost = reserved;
        vaultOf[storeId] += reserved - cost;

        uint32 today = uint32(block.timestamp / 1 days);
        Use storage u = orderKeyOp ? orderKeyUse[account] : accountUse[account];
        if (u.day != today) {
            u.day = today;
            u.count = 0;
        }
        u.count += 1;
        Budget storage b = storeBudget[storeId];
        if (b.day != today) {
            b.day = today;
            b.spent = 0;
        }
        b.spent += uint128(cost);
        emit Sponsored(storeId, account, cost);
    }

    // ---------- 대납 조건 ----------

    /// paymasterData의 첫 8바이트: 이 작업의 가스를 낼 가게번호.
    function _storeIdOf(PackedUserOperation calldata op) private pure returns (uint64) {
        bytes calldata pd = ERC4337Utils.paymasterData(op);
        if (pd.length < 8) revert NotSponsored(11);
        return uint64(bytes8(pd[0:8]));
    }

    /// 하루 상한에 닿았으면 다음 날부터 유효(0이면 바로 유효).
    function _validAfter(address sender, bool orderKeyOp, uint64 storeId, uint256 maxCost) private view returns (uint48 t) {
        Use memory u = orderKeyOp ? orderKeyUse[sender] : accountUse[sender];
        if (u.count >= perAccountDaily) t = _nextDay(u.day);
        Budget memory b = storeBudget[storeId];
        if (b.spent + maxCost > storeDailyBudget) {
            uint48 n = _nextDay(b.day);
            if (n > t) t = n;
        }
    }

    /// 비용·가스 가격·계정·묶음 모양(GasFund와 같다).
    function _checkOp(PackedUserOperation calldata op, uint256 maxCost) private view {
        if (maxCost > maxCostPerOp) revert NotSponsored(1);
        if (ERC4337Utils.maxFeePerGas(op) > maxFeePerGas) revert NotSponsored(2);
        if (op.initCode.length != 0) {
            if (ERC4337Utils.factory(op) != factory) revert NotSponsored(3);
            bytes calldata data = ERC4337Utils.factoryData(op);
            if (data.length != 68 || bytes4(data[0:4]) != CREATE_ACCOUNT) revert NotSponsored(4);
        } else if (op.sender.codehash != accountCodeHash) {
            revert NotSponsored(5);
        }
    }

    /// 묶음의 모든 호출이 가게 storeId에 대한 것인가.
    function _checkCalls(PackedUserOperation calldata op, uint64 storeId) private view {
        bytes calldata cd = op.callData;
        if (cd.length < 4 || bytes4(cd[0:4]) != IERC7821.execute.selector) revert NotSponsored(6);
        (bytes32 mode, bytes calldata executionData) = _decodeExecute(cd[4:]);
        if (mode != BATCH_MODE) revert NotSponsored(7);
        Execution[] calldata calls = ERC7579Utils.decodeBatch(executionData);
        if (calls.length == 0 || calls.length > maxCalls) revert NotSponsored(8);
        address owner = IVaultRegistry(registry).ownerOf(storeId);
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].value != 0 || calls[i].callData.length < 4) revert NotSponsored(9);
            if (!_callOk(calls[i].target, calls[i].callData, op.sender, owner, storeId)) revert NotSponsored(10);
        }
    }

    function _callOk(address target, bytes calldata data, address sender, address owner, uint64 storeId)
        private
        view
        returns (bool)
    {
        bytes4 sel = bytes4(data[0:4]);
        if (target == registry) return sender == owner && _arg0(data) == storeId;
        if (target == escrow) {
            if (sel == PLACE_ORDER) return _placeStore(data) == storeId;
            return IVaultEscrow(escrow).storeOfOrder(uint64(_arg0(data))) == storeId;
        }
        if (target == sender) {
            if (sel != SET_ORDER_KEY && sel != SET_SIGNER) return false;
            return sender == owner || IVaultEscrow(escrow).relation(storeId, sender) > 0;
        }
        if (target == address(this)) return sel == this.withdraw.selector && sender == owner && _arg0(data) == storeId;
        return false;
    }

    /// 호출 자료의 첫 인수(uint256으로 읽음). 없으면 0.
    function _arg0(bytes calldata data) private pure returns (uint256) {
        if (data.length < 36) return 0;
        return uint256(bytes32(data[4:36]));
    }

    /// placeOrder(PlaceArgs)의 가게번호. 인수는 동적 튜플이라 첫 단어가 튜플 위치다.
    function _placeStore(bytes calldata data) private pure returns (uint64) {
        if (data.length < 36) return 0;
        uint256 off = uint256(bytes32(data[4:36]));
        if (off > data.length - 36) return 0;
        return uint64(uint256(bytes32(data[4 + off:36 + off])));
    }

    /// execute(bytes32 mode, bytes executionData)의 인수를 calldata 그대로 꺼낸다.
    function _decodeExecute(bytes calldata args) private pure returns (bytes32 mode, bytes calldata data) {
        if (args.length < 96) revert NotSponsored(6);
        mode = bytes32(args[0:32]);
        uint256 off = uint256(bytes32(args[32:64]));
        if (off > args.length - 32) revert NotSponsored(6);
        uint256 len = uint256(bytes32(args[off:off + 32]));
        if (len > args.length - off - 32) revert NotSponsored(6);
        data = args[off + 32:off + 32 + len];
    }

    function _nextDay(uint32 day) private pure returns (uint48) {
        return uint48((uint256(day) + 1) * 1 days);
    }
}
