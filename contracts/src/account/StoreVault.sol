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
///   - 이 금고의 withdraw·setCaps: S의 주인이 S의 금고에서 꺼내거나 S의 상한을 고를 때.
/// - 가게 등록 자체는 대납하지 않는다(새 가게번호에 금고가 없다). 등록은 가게 계정이 자기 ETH로 내고, 같은 서명에서 남은 돈을 금고에 넣는다.
/// - 검증 때 최대 비용을 금고에서 먼저 뗀다(예약). 사후 처리에서 실제 비용과의 차이를 돌려준다. 그래서 한 번들의 여러 작업이 금고 잔액을 넘겨 쓰지 못한다.
/// - 하루 상한(작업기록 3.62·3.92·3.98). 검증에서 그날 기록에 횟수와 최대 비용을 먼저 더하고, 사후 처리는 쓰지 않은 몫만 돌려준다.
///   - 검증 단계는 시각을 읽을 수 없다(ERC-7562). 그래서 작업이 paymasterData에 날(UTC 날짜 번호)을 적고, 검증은 그 날의
///     기록에 더한 뒤 "그 날 안에서만 유효"(validUntil, 기록이 아직 그 날에 닿지 않았으면 validAfter도)를 돌려준다. EntryPoint가
///     실행 시각으로 확인하므로 적힌 날은 실제 오늘이다.
///   - 전에는 사후 처리에서만 기록해, 스스로 번들러가 되어 한 묶음에 작업을 여럿 넣거나(모든 검증이 사후 처리보다 먼저 돈다)
///     사후 처리 가스 한도를 아주 작게 두어 사후 처리를 실패시키면(EntryPoint v0.8은 다시 부르지 않는다) 상한이 걸리지 않았다.
///     이제 사후 처리가 실패해도 검증 때 더한 최대 비용이 그대로 남는다(금고가 더 뗀 쪽으로 틀어진다).
/// - 가스 값 상한(작업기록 3.98). 스스로 번들러가 된 사람은 작업마다 받는 가스비(beneficiary)를 챙기므로, 우선 수수료와 preVerificationGas
///   (쓰지 않아도 전부 청구된다)를 부풀리면 금고 돈이 그에게 간다. 둘에 상한을 둔다.
///   - 횟수: 계정당 perAccountDaily. 가게 주인 계정의 주문 처리 키 작업은 따로 orderKeyDaily(주문 하나에 접수·준비 완료·코드 확인 3번이라
///     계정당 횟수로는 하루 몇 건에서 막힌다).
///   - 가게당 하루 대납액 storeDailyBudget. 손님 작업은 그 가운데 storeReserve를 뺀 몫까지만 쓴다. 가짜 손님이 하루 몫을 다 써도
///     가게의 주문 처리(이미 들어온 주문의 접수·준비 완료·코드 확인)는 남은 몫으로 된다.
///   - 가게 주인의 패스키 작업은 하루 대납액에 막히지 않는다(횟수 상한만). 털린 주문 처리 키가 하루 대납액을 다 써도 주인이 그날 키를 지울 수
///     있게 하려는 것이다. 주인 패스키는 어차피 금고를 꺼낼 수 있어 대납액 상한이 지켜 주는 것이 없다.
/// - 가게가 고르는 상한(작업기록 3.99). 위의 가스 값 상한(가스 가격·우선 수수료·preVerificationGas)과 하루 대납액은 배포 때 정한 값이
///   기본값이고, 가게 주인 계정이 setCaps로 자기 금고의 값을 바꿀 수 있다(0인 칸은 기본값). 수수료가 크게 올라 대납이 멈추면 새 배포 없이
///   가게가 올린다. 가게 몫은 기본값의 비율(storeReserve / storeDailyBudget)을 따른다. 대기도, 계약의 상·하한도 없다: 지키는 것이 그 가게
///   금고의 돈뿐이고(손님 돈이 아니다), 주인 계정은 어차피 금고를 바로 꺼낼 수 있다. 계약에 상한을 두면 수수료가 그 위로 오를 때 다시 새
///   배포가 필요하다. 엉뚱한 값은 화면이 경고한다.
///   - 주인의 패스키 작업은 가격 상한을 보지 않는다. 그러지 않으면 상한을 올리는 작업 자체가 그 상한에 걸린다(가게 계정에는 보통 ETH가
///     없다). 하루 대납액에서 이미 빼는 것과 같은 까닭이다. 손님 작업과 주문 처리 키 작업은 가게가 고른 상한을 본다.
/// - 관리자 없음. 스테이크는 풀 수 없다. 검증이 자기 저장 공간을 쓰고 레지스트리·에스크로를 읽으므로 스테이크가 필요하다(ERC-7562 STO-031·STO-033).
contract StoreVault is IPaymaster {
    struct Limits {
        uint32 perAccountDaily; // 계정당 하루 대납 횟수(손님 계정, 가게 주인의 패스키 작업)
        uint32 orderKeyDaily; // 가게 주인 계정의 주문 처리 키 작업 하루 횟수(주문 하나에 3번)
        uint128 storeDailyBudget; // 가게 금고 하나의 하루 대납액(wei)
        uint128 storeReserve; // 하루 대납액 가운데 손님 작업이 쓰지 못하는 몫(wei, 가게의 주문 처리 몫)
        uint128 maxCostPerOp; // 작업 하나의 최대 가스비(wei, 검증 때 maxCost로 본다)
        uint128 maxFeePerGas; // 가스 가격 상한(wei)
        uint128 maxPriorityFeePerGas; // 우선 수수료 상한(wei)
        uint32 maxPreVerificationGas; // preVerificationGas 상한(L2에서는 번들러가 L1 자료 비용을 여기에 넣는다)
        uint8 maxCalls; // 묶음 안 호출 수 상한
    }

    struct Use {
        uint32 day;
        uint32 count;
    }

    struct Budget {
        uint32 day;
        uint128 spent; // 그날 대납액. 검증 때 최대 비용을 더하고 사후 처리에서 쓰지 않은 몫을 뺀다
    }

    /// 가게가 고른 상한(작업기록 3.99). 0인 칸은 배포 기본값을 쓴다. 한 칸(256비트)에 들어간다.
    struct Caps {
        uint64 maxFeePerGas; // 가스 가격 상한(wei)
        uint64 maxPriorityFeePerGas; // 우선 수수료 상한(wei)
        uint32 maxPreVerificationGas; // preVerificationGas 상한
        uint96 dailyBudget; // 하루 대납액(wei). 가게 몫은 기본값의 비율을 따른다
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
    uint32 public immutable orderKeyDaily;
    uint128 public immutable storeDailyBudget;
    uint128 public immutable storeReserve;
    uint128 public immutable maxCostPerOp;
    uint128 public immutable maxFeePerGas;
    uint128 public immutable maxPriorityFeePerGas;
    uint32 public immutable maxPreVerificationGas;
    uint8 public immutable maxCalls;

    uint192 public constant ORDER_KEY_NONCE_KEY = 0xd0;
    /// 사후 처리 비용에 더하는 몫. EntryPoint는 사후 처리 호출 앞뒤의 자기 일(약 수천 가스)도 금고에서 뗀다. 사후 처리 가스 한도를
    /// 아주 작게 잡은 작업에서도 금고 장부가 EntryPoint 잔액보다 크게 틀어지지 않게 한도에 이만큼을 더해 뗀다.
    uint256 public constant POSTOP_OVERHEAD = 10_000;

    mapping(uint64 storeId => uint256) public vaultOf;
    mapping(uint64 storeId => Budget) public storeBudget;
    mapping(address account => Use) public accountUse;
    /// 주문 처리 키 작업의 하루 횟수는 따로 센다. 털린 기기 키가 횟수를 다 써서 주인의 패스키 작업(키 지우기)을 막지 못하게(작업기록 3.62).
    mapping(address account => Use) public orderKeyUse;
    /// 가게가 고른 상한(그대로 적힌 값, 0은 기본값). 지금 쓰이는 값은 limitsOf로 읽는다.
    mapping(uint64 storeId => Caps) public capsOf;

    bytes4 private constant CREATE_ACCOUNT = bytes4(keccak256("createAccount(bytes32,bytes32)"));
    bytes32 private constant BATCH_MODE = bytes32(uint256(1) << 248);
    bytes4 private constant PLACE_ORDER =
        bytes4(keccak256("placeOrder((uint64,uint8,uint8,uint128,bytes32,bytes32,uint32,uint64,bytes))"));
    bytes4 private constant SET_ORDER_KEY = bytes4(keccak256("setOrderKey(bytes32,bytes32)"));
    bytes4 private constant SET_SIGNER = bytes4(keccak256("setSigner(bytes32,bytes32)"));

    event Deposited(uint64 indexed storeId, address indexed from, uint256 amount);
    event Withdrawn(uint64 indexed storeId, address indexed to, uint256 amount);
    event Sponsored(uint64 indexed storeId, address indexed account, uint256 cost);
    event CapsSet(
        uint64 indexed storeId, uint64 maxFeePerGas, uint64 maxPriorityFeePerGas, uint32 maxPreVerificationGas, uint96 dailyBudget
    );

    constructor(
        IEntryPoint ep,
        address factory_,
        bytes32 accountCodeHash_,
        address registry_,
        address escrow_,
        Limits memory l
    ) {
        // 손님 몫(하루 대납액 - 가게 몫)이 작업 하나의 최대 비용보다 작으면 손님 작업이 하나도 대납되지 않는다.
        if (
            l.storeReserve >= l.storeDailyBudget || l.maxCostPerOp > l.storeDailyBudget - l.storeReserve
                || l.perAccountDaily == 0 || l.orderKeyDaily == 0 || l.maxCalls == 0 || l.maxPriorityFeePerGas == 0
                || l.maxPriorityFeePerGas > l.maxFeePerGas || l.maxPreVerificationGas == 0
        ) revert BadLimits();
        entryPoint = ep;
        factory = factory_;
        accountCodeHash = accountCodeHash_;
        registry = registry_;
        escrow = escrow_;
        perAccountDaily = l.perAccountDaily;
        orderKeyDaily = l.orderKeyDaily;
        storeDailyBudget = l.storeDailyBudget;
        storeReserve = l.storeReserve;
        maxCostPerOp = l.maxCostPerOp;
        maxFeePerGas = l.maxFeePerGas;
        maxPriorityFeePerGas = l.maxPriorityFeePerGas;
        maxPreVerificationGas = l.maxPreVerificationGas;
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

    /// 가게 주인 계정이 자기 금고의 상한을 고른다(작업기록 3.99). 0인 칸은 배포 기본값을 쓴다. 바로 적용한다.
    function setCaps(uint64 storeId, uint64 maxFee, uint64 maxPriorityFee, uint32 maxPvg, uint96 dailyBudget) external {
        if (IVaultRegistry(registry).ownerOf(storeId) != msg.sender) revert NotOwner();
        Caps memory c = Caps(maxFee, maxPriorityFee, maxPvg, dailyBudget);
        if (_tipCap(c) > _feeCap(c)) revert BadLimits();
        capsOf[storeId] = c;
        emit CapsSet(storeId, maxFee, maxPriorityFee, maxPvg, dailyBudget);
    }

    /// 가게 storeId에 지금 쓰이는 상한(가게가 고른 값, 없으면 배포 기본값). 화면이 보내기 전에 가스 가격을 자르는 데 쓴다.
    function limitsOf(uint64 storeId)
        external
        view
        returns (uint256 maxFee, uint256 maxPriorityFee, uint256 maxPvg, uint256 dailyBudget, uint256 reserve)
    {
        Caps memory c = capsOf[storeId];
        (dailyBudget, reserve) = _budget(c);
        return (_feeCap(c), _tipCap(c), _pvgCap(c), dailyBudget, reserve);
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
        (uint64 storeId, uint32 day) = _payData(op);
        address owner = _checkCalls(op, storeId);
        if (vaultOf[storeId] < maxCost) revert NotSponsored(12);
        bool isOwner = op.sender == owner;
        // 주문 처리 키 작업(nonce 열 0xd0)은 가게 주인 계정의 것만 따로 센다. 손님이 그 열을 써도 횟수가 두 배가 되지 않게 손님 기록에 센다.
        bool orderKeyOp = isOwner && uint192(op.nonce >> 64) == ORDER_KEY_NONCE_KEY;
        Caps memory c = capsOf[storeId];
        // 가격 상한은 주인의 패스키 작업에는 걸지 않는다(상한을 올리는 작업이 그 상한에 막히지 않게, 작업기록 3.99).
        if (!isOwner || orderKeyOp) _checkPrices(op, c);
        bool unproven = _book(op.sender, isOwner, orderKeyOp, storeId, day, maxCost, c);
        // 예약: 최대 비용을 먼저 뗀다. 검증이 실패하면 번들 전체가 되돌려져 예약도 사라진다.
        vaultOf[storeId] -= maxCost;
        context = abi.encode(op.sender, storeId, maxCost, ERC4337Utils.paymasterPostOpGasLimit(op));
        // 적힌 날 안에서만 유효. 기록이 이미 그 날이면 그 날이 왔다는 것이 확인돼 있으므로 시작 시각은 두지 않는다.
        uint48 validAfter = unproven ? uint48(uint256(day) * 1 days) : 0;
        uint48 validUntil = uint48((uint256(day) + 1) * 1 days - 1);
        validationData = ERC4337Utils.packValidationData(true, validAfter, validUntil);
    }

    function postOp(PostOpMode, bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas) external {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        (address account, uint64 storeId, uint256 reserved, uint256 postOpLimit) =
            abi.decode(context, (address, uint64, uint256, uint256));
        // EntryPoint는 이 사후 처리에 쓴 가스, 남긴 가스의 10%(벌칙), 호출 앞뒤의 자기 일을 더 뗀다. 앞의 둘의 합은 한도를 넘지 않으므로
        // 한도에 POSTOP_OVERHEAD를 더해 금고에서 뗀다. 그래서 금고 합계가 EntryPoint 잔액을 넘지 않는다(조금 남는 몫은 어느 금고에도 속하지 않는다).
        uint256 cost = actualGasCost + (postOpLimit + POSTOP_OVERHEAD) * actualUserOpFeePerGas;
        if (cost > reserved) cost = reserved;
        uint256 refund = reserved - cost;
        vaultOf[storeId] += refund;
        // 검증 때 그날 대납액에 최대 비용을 더했다. 쓰지 않은 몫을 뺀다(같은 거래 안이라 같은 날 기록이다).
        Budget storage b = storeBudget[storeId];
        b.spent = b.spent > refund ? b.spent - uint128(refund) : 0;
        emit Sponsored(storeId, account, cost);
    }

    // ---------- 대납 조건 ----------

    /// paymasterData: 가스를 낼 가게번호 8바이트 + 날(UTC 날짜 번호 = 시각 / 86400) 4바이트.
    function _payData(PackedUserOperation calldata op) private pure returns (uint64 storeId, uint32 day) {
        bytes calldata pd = ERC4337Utils.paymasterData(op);
        if (pd.length < 12) revert NotSponsored(11);
        return (uint64(bytes8(pd[0:8])), uint32(bytes4(pd[8:12])));
    }

    /// 적힌 날(day)의 기록에 이 작업의 횟수와 최대 비용을 더한다. isStore: 보낸 계정이 그 가게의 주인 계정이다.
    /// 돌려주는 값: 계정 기록과 가게 기록 어느 쪽도 아직 그 날에 닿지 않았다(그 날이 왔는지 validAfter로 확인해야 한다).
    /// 기록의 날은 실제로 실행된 작업만 적으므로 오늘보다 늦지 않다. 기록보다 이른 날은 이미 지난 날이라 거절한다.
    function _book(address sender, bool isStore, bool orderKeyOp, uint64 storeId, uint32 day, uint256 maxCost, Caps memory c)
        private
        returns (bool unproven)
    {
        Use storage u = orderKeyOp ? orderKeyUse[sender] : accountUse[sender];
        Budget storage b = storeBudget[storeId];
        if (day < u.day || day < b.day) revert NotSponsored(17);
        unproven = day > u.day && day > b.day;
        if (day > u.day) {
            u.day = day;
            u.count = 0;
        }
        if (u.count >= (orderKeyOp ? orderKeyDaily : perAccountDaily)) revert NotSponsored(13);
        u.count += 1;
        if (day > b.day) {
            b.day = day;
            b.spent = 0;
        }
        uint256 spent = b.spent + maxCost;
        // 주인 패스키 작업은 횟수만 본다(대납액에는 더한다). 손님 작업은 가게 몫을 뺀 만큼, 주문 처리 키 작업은 하루 대납액 전체까지.
        if (!isStore || orderKeyOp) {
            (uint256 budget, uint256 reserve) = _budget(c);
            if (spent > (isStore ? budget : budget - reserve)) revert NotSponsored(14);
        }
        b.spent = uint128(spent);
    }

    /// 비용·계정 모양(GasFund와 같다).
    function _checkOp(PackedUserOperation calldata op, uint256 maxCost) private view {
        if (maxCost > maxCostPerOp) revert NotSponsored(1);
        if (op.initCode.length != 0) {
            if (ERC4337Utils.factory(op) != factory) revert NotSponsored(3);
            bytes calldata data = ERC4337Utils.factoryData(op);
            if (data.length != 68 || bytes4(data[0:4]) != CREATE_ACCOUNT) revert NotSponsored(4);
        } else if (op.sender.codehash != accountCodeHash) {
            revert NotSponsored(5);
        }
    }

    /// 가스 가격·우선 수수료·preVerificationGas 상한(작업기록 3.98). 가게가 고른 값이 있으면 그 값(작업기록 3.99).
    function _checkPrices(PackedUserOperation calldata op, Caps memory c) private view {
        if (ERC4337Utils.maxFeePerGas(op) > _feeCap(c)) revert NotSponsored(2);
        if (ERC4337Utils.maxPriorityFeePerGas(op) > _tipCap(c)) revert NotSponsored(15);
        if (op.preVerificationGas > _pvgCap(c)) revert NotSponsored(16);
    }

    function _feeCap(Caps memory c) private view returns (uint256) {
        return c.maxFeePerGas == 0 ? maxFeePerGas : c.maxFeePerGas;
    }

    function _tipCap(Caps memory c) private view returns (uint256) {
        return c.maxPriorityFeePerGas == 0 ? maxPriorityFeePerGas : c.maxPriorityFeePerGas;
    }

    function _pvgCap(Caps memory c) private view returns (uint256) {
        return c.maxPreVerificationGas == 0 ? maxPreVerificationGas : c.maxPreVerificationGas;
    }

    /// 하루 대납액과 그 가운데 가게 몫. 가게가 하루 대납액을 고르면 가게 몫은 기본값의 비율을 따른다.
    function _budget(Caps memory c) private view returns (uint256 budget, uint256 reserve) {
        if (c.dailyBudget == 0) return (storeDailyBudget, storeReserve);
        budget = c.dailyBudget;
        reserve = (budget * storeReserve) / storeDailyBudget;
    }

    /// 묶음의 모든 호출이 가게 storeId에 대한 것인가. 그 가게의 주인 계정을 돌려준다.
    function _checkCalls(PackedUserOperation calldata op, uint64 storeId) private view returns (address owner) {
        bytes calldata cd = op.callData;
        if (cd.length < 4 || bytes4(cd[0:4]) != IERC7821.execute.selector) revert NotSponsored(6);
        (bytes32 mode, bytes calldata executionData) = _decodeExecute(cd[4:]);
        if (mode != BATCH_MODE) revert NotSponsored(7);
        Execution[] calldata calls = ERC7579Utils.decodeBatch(executionData);
        if (calls.length == 0 || calls.length > maxCalls) revert NotSponsored(8);
        owner = IVaultRegistry(registry).ownerOf(storeId);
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
        if (target == address(this)) {
            return (sel == this.withdraw.selector || sel == this.setCaps.selector) && sender == owner && _arg0(data) == storeId;
        }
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
}
