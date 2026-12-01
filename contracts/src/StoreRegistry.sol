// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

import {Params, Bounds, ItemPrice} from "./Types.sol";
import {SSTORE2} from "./SSTORE2.sol";

/// 가게 등록, 메뉴 본문, 가격표, 운영 값, 지역 목록(구현 명세 2.7).
/// 관리자 키가 없다. 운영 값 상·하한은 배포 때 정하고 바꿀 수 없다.
contract StoreRegistry {
    struct Store {
        address owner;
        address menuPtr; // SSTORE2 포인터(메뉴 본문)
        uint32 menuVersion;
        uint32 region;
        bool active;
        bytes32 encPubKey; // 주문 내용 암호화용 X25519 공개키(명세 2.3)
        Params params;
        Params pending; // 손님에게 불리한 변경은 pendingAt부터 적용
        uint64 pendingAt;
        bytes32 pendingEncKey; // 암호화 키 변경 대기(작업기록 3.45). encKeyAt부터 적용
        uint64 encKeyAt; // 0이면 대기 없음
    }

    Bounds internal bounds;
    uint64 public storeCount;
    mapping(uint64 => Store) internal stores;
    mapping(uint64 => mapping(uint32 => uint128)) public priceOf;
    mapping(uint64 => mapping(uint32 => uint128)) public optPriceOf;
    mapping(uint64 => mapping(uint32 => bool)) public soldOut;
    mapping(uint32 => uint64[]) internal regionStores;
    mapping(address => uint64[]) private ownerStores; // 가게 웹앱이 새 기기에서 자기 가게를 찾는다

    /// 보안 칸(명세 2.7 links, 작업기록 3.40): 주문 페이지 주소 목록(비상 미러 포함), 결제 링크, 전화, 공식 프로필, movedTo.
    /// 메뉴 본문과 따로 둔다. 처음 설정은 바로, 그 뒤 변경은 unfavorableDelay 뒤에 적용하고, 대기 중인 변경은 취소할 수 있다.
    /// 털린 키로 결제 링크·주소를 바로 바꾸지 못하게 하려는 것이다. 주문 페이지·미러·손님 지침은 이 칸들을 메뉴 본문에서 읽지 않는다.
    struct Links {
        address ptr; // SSTORE2 포인터(적용 중인 보안 칸 JSON)
        address pendingPtr; // 대기 중인 변경
        uint64 pendingAt; // 0이면 대기 없음
    }
    mapping(uint64 => Links) internal links;

    /// 주문 페이지 빌드 해시(명세 2.7·8.2 pageHash, 작업기록 3.29·3.52): 가게 미러가 낼 주문 페이지 묶음(재현 가능한 빌드의
    /// 결과물 목록)의 해시. 공개 약속이라 누구나 미러가 내는 파일과 대조한다. 처음 설정은 바로, 그 뒤 변경은
    /// unfavorableDelay 뒤에 적용하고, 대기 중인 변경은 cancelLinks로 함께 취소한다.
    struct PageHash {
        bytes32 current;
        bytes32 pending;
        uint64 pendingAt; // 0이면 대기 없음
        uint64 since; // current가 적용되기 시작한 시각(손님 쪽 "최근 7일 안에 바뀌었나" 표시, 명세 7.5)
    }
    mapping(uint64 => PageHash) internal pageHashes;

    /// 미러 주소의 첫 가게(작업기록 3.59·3.62): 미러 주소(origin, 예 "https://name.pages.dev")의 keccak256 → 그 주소를 처음 적은 가게.
    /// 미러는 설정(mirror.json)에 가게번호가 없으면 이 칸으로 자기 가게를 찾는다(명세 7.2 가게별 미러). 그래서 사장이 가게번호를 넣어
    /// 미러를 다시 올리는 단계가 없다. 먼저 적은 가게가 남고 바꾸거나 지우는 함수는 없다. 남이 흔한 주소를 미리 적어 두면(선점)
    /// 가게 웹앱이 등록 전에 이 칸을 보고 다른 이름으로 올리라고 알린다. 설정에 가게번호를 적은 미러는 이 칸을 보지 않는다.
    mapping(bytes32 => uint64) public storeByMirror;
    /// 가게가 적은 미러 주소(가게당 하나, 독립 검토 작업기록 3.62: 흔한 이름을 대량으로 선점하지 못하게). 주소를 옮기면 미러 설정에 가게번호를 적는다.
    mapping(uint64 => bytes32) public mirrorOf;

    /// 웹 푸시 받을 곳(작업기록 3.62): 가게 웹앱이 만든 구독(받는 주소, 암호화 키, 보내는 쪽 VAPID 키) JSON. 미러 함수가 새 주문·보안 알림을 보낸다.
    /// 더하기는 바로 되고, 빼기는 unfavorableDelay(7일) 뒤에 적용된다(2026-12-01 사용자 결정, 작업기록 3.72). 털린 키로 주인의 알림을
    /// 바로 끊지 못하게 하려는 것이다. 빼기 예정은 보안 칸 변경처럼 공개되고 남은 받을 곳으로 보안 알림이 가며, cancelLinks로 함께 취소된다.
    /// 도둑이 자기 기기를 더하면 알림을 같이 받을 뿐이다(주문 내용은 봉인돼 있다). 공개 값이라 누구나 이 구독으로 알림을 보낼 수 있는 것은
    /// 공개 ntfy 주제와 같은 수준이다(VAPID 비밀키를 체인 밖에 두지 않기로 했다, 작업기록 3.71·3.72). 빠진 칸은 다음에 더할 때 다시 쓴다.
    mapping(uint64 => address[]) internal pushPtrs;
    /// 받을 곳마다 빠지는 시각(0이면 빼기 예정 없음). 그 시각이 지나면 목록에서 빠진다.
    mapping(uint64 => mapping(uint256 => uint64)) public pushRemoveAt;
    uint256 public constant MAX_PUSH_TARGETS = 8;
    uint256 public constant MAX_PUSH_TARGET_BYTES = 1024;

    event StoreRegistered(uint64 indexed storeId, address indexed owner, uint32 indexed region);
    event MenuUpdated(uint64 indexed storeId, uint32 menuVersion);
    event ParamsUpdated(uint64 indexed storeId, uint64 effectiveAt);
    event SoldOutSet(uint64 indexed storeId, uint32[] itemIds, bool soldOut);
    event ActiveSet(uint64 indexed storeId, bool active);
    event EncKeySet(uint64 indexed storeId, bytes32 encPubKey);
    event LinksUpdated(uint64 indexed storeId, uint64 effectiveAt);
    event LinksCancelled(uint64 indexed storeId);
    event EncKeyPending(uint64 indexed storeId, bytes32 encPubKey, uint64 effectiveAt);
    event PageHashSet(uint64 indexed storeId, bytes32 pageHash, uint64 effectiveAt);
    event MirrorClaimed(bytes32 indexed mirrorKey, uint64 indexed storeId);
    event PushTargetAdded(uint64 indexed storeId, uint256 index);
    event PushTargetRemoval(uint64 indexed storeId, uint256 index, uint64 at);

    error NotStore();
    error UnknownStore();
    error OutOfBounds(uint8 field);
    error NoPayment();
    error MirrorTaken(uint64 storeId);
    error MirrorAlreadyClaimed();
    error TooManyPushTargets();
    error BadPushTarget();

    constructor(Bounds memory b) {
        bounds = b;
    }

    modifier onlyOwner(uint64 storeId) {
        if (stores[storeId].owner != msg.sender) revert NotStore();
        _;
    }

    // ---------- 쓰기 ----------

    function register(
        bytes calldata body,
        ItemPrice[] calldata items,
        ItemPrice[] calldata opts,
        uint32 region,
        bytes32 encPubKey,
        Params calldata p
    ) external returns (uint64 storeId) {
        storeId = _register(body, items, opts, region, encPubKey, p);
    }

    /// 등록과 보안 칸 첫 설정을 한 번에 한다(첫 설정은 바로 적용).
    function registerWithLinks(
        bytes calldata body,
        ItemPrice[] calldata items,
        ItemPrice[] calldata opts,
        uint32 region,
        bytes32 encPubKey,
        Params calldata p,
        bytes calldata linksBody
    ) external returns (uint64 storeId) {
        storeId = _register(body, items, opts, region, encPubKey, p);
        links[storeId].ptr = SSTORE2.write(linksBody);
        emit LinksUpdated(storeId, uint64(block.timestamp));
    }

    /// 이 미러 주소를 이 가게의 것으로 적는다(먼저 적은 가게가 남는다, 가게당 하나). 같은 가게가 같은 주소를 다시 적으면 아무 일도 없다.
    /// 가게 웹앱이 등록 묶음에 넣는다(새 가게번호는 storeCount + 1로 미리 계산한다).
    function claimMirror(uint64 storeId, bytes32 mirrorKey) external onlyOwner(storeId) {
        if (mirrorKey == bytes32(0)) revert MirrorTaken(0);
        uint64 cur = storeByMirror[mirrorKey];
        if (cur == storeId) return;
        if (cur != 0) revert MirrorTaken(cur);
        if (mirrorOf[storeId] != 0) revert MirrorAlreadyClaimed();
        storeByMirror[mirrorKey] = storeId;
        mirrorOf[storeId] = mirrorKey;
        emit MirrorClaimed(mirrorKey, storeId);
    }

    /// 웹 푸시 받을 곳을 하나 더한다(바로 적용, 최대 MAX_PUSH_TARGETS개). 이미 빠진 칸이 있으면 그 칸을 다시 쓴다.
    function addPushTarget(uint64 storeId, bytes calldata target) external onlyOwner(storeId) {
        address[] storage p = pushPtrs[storeId];
        if (target.length == 0 || target.length > MAX_PUSH_TARGET_BYTES) revert BadPushTarget();
        for (uint256 i; i < p.length; ++i) {
            uint64 r = pushRemoveAt[storeId][i];
            if (r != 0 && block.timestamp >= r) {
                p[i] = SSTORE2.write(target);
                pushRemoveAt[storeId][i] = 0;
                emit PushTargetAdded(storeId, i);
                return;
            }
        }
        if (p.length >= MAX_PUSH_TARGETS) revert TooManyPushTargets();
        p.push(SSTORE2.write(target));
        emit PushTargetAdded(storeId, p.length - 1);
    }

    /// 보안 칸 변경. 아직 설정한 적이 없으면 바로, 있으면 unfavorableDelay 뒤에 적용한다. 대기 중인 변경은 새 것으로 바뀐다.
    function setLinks(uint64 storeId, bytes calldata body) external onlyOwner(storeId) {
        Links storage l = links[storeId];
        _settleLinks(l);
        if (l.ptr == address(0)) {
            l.ptr = SSTORE2.write(body);
            emit LinksUpdated(storeId, uint64(block.timestamp));
            return;
        }
        l.pendingPtr = SSTORE2.write(body);
        l.pendingAt = uint64(block.timestamp) + bounds.unfavorableDelay;
        emit LinksUpdated(storeId, l.pendingAt);
    }

    /// 웹 푸시 받을 곳 index를 unfavorableDelay 뒤에 뺀다(작업기록 3.72). 이미 빠졌거나 빼기 예정이면 아무 일도 하지 않는다.
    function removePushTarget(uint64 storeId, uint256 index) external onlyOwner(storeId) {
        if (index >= pushPtrs[storeId].length) revert BadPushTarget();
        if (pushRemoveAt[storeId][index] != 0) return;
        uint64 at = uint64(block.timestamp) + bounds.unfavorableDelay;
        pushRemoveAt[storeId][index] = at;
        emit PushTargetRemoval(storeId, index, at);
    }

    /// 아직 적용되지 않은 받을 곳 빼기 가운데 가장 이른 시각(0이면 없음). 가게 웹앱·손님 화면·감시가 "바뀔 예정"으로 보인다.
    function pushRemovalPendingAt(uint64 storeId) public view returns (uint64 at) {
        uint256 n = pushPtrs[storeId].length;
        for (uint256 i; i < n; ++i) {
            uint64 r = pushRemoveAt[storeId][i];
            if (r > block.timestamp && (at == 0 || r < at)) at = r;
        }
    }

    /// 대기 중인 보안 칸 변경, 암호화 키 변경, 주문 페이지 빌드 해시 변경, 받을 곳 빼기를 함께 취소한다. 키가 털려도 주인이 대기 기간 안에
    /// 취소하면 손님은 원래 주소·결제 링크로 가고, 주문 내용은 원래 키로 봉인되며, 약속한 페이지 버전도 그대로다.
    function cancelLinks(uint64 storeId) external onlyOwner(storeId) {
        Links storage l = links[storeId];
        _settleLinks(l);
        Store storage s = stores[storeId];
        _settleEncKey(s);
        PageHash storage h = pageHashes[storeId];
        _settlePageHash(h);
        bool any = l.pendingAt != 0 || s.encKeyAt != 0 || h.pendingAt != 0;
        uint256 n = pushPtrs[storeId].length;
        for (uint256 i; i < n; ++i) {
            if (pushRemoveAt[storeId][i] > block.timestamp) {
                pushRemoveAt[storeId][i] = 0;
                any = true;
            }
        }
        l.pendingPtr = address(0);
        l.pendingAt = 0;
        s.pendingEncKey = bytes32(0);
        s.encKeyAt = 0;
        h.pending = bytes32(0);
        h.pendingAt = 0;
        if (any) emit LinksCancelled(storeId);
    }

    /// 주문 페이지 빌드 해시. 아직 설정한 적이 없으면 바로, 있으면 unfavorableDelay 뒤에 적용한다. 대기 중인 변경은 새 것으로 바뀐다.
    /// 털린 키로 미러에 나쁜 페이지를 올리고 해시까지 바로 맞추는 것을 막는다(바뀔 예정이 7일 동안 공개된다).
    function setPageHash(uint64 storeId, bytes32 hash) external onlyOwner(storeId) {
        PageHash storage h = pageHashes[storeId];
        _settlePageHash(h);
        if (h.current == bytes32(0)) {
            h.current = hash;
            h.since = uint64(block.timestamp);
            emit PageHashSet(storeId, hash, uint64(block.timestamp));
            return;
        }
        h.pending = hash;
        h.pendingAt = uint64(block.timestamp) + bounds.unfavorableDelay;
        emit PageHashSet(storeId, hash, h.pendingAt);
    }

    /// 대기 기간이 지났으면 대기 변경을 적용 중으로 돌려준다. since는 지금 값이 적용되기 시작한 시각이다.
    function pageHashOf(uint64 storeId)
        external
        view
        returns (bytes32 current, bytes32 pending, uint64 pendingAt, uint64 since)
    {
        PageHash storage h = pageHashes[storeId];
        if (h.pendingAt != 0 && block.timestamp >= h.pendingAt) return (h.pending, bytes32(0), 0, h.pendingAt);
        return (h.current, h.pending, h.pendingAt, h.since);
    }

    function _register(
        bytes calldata body,
        ItemPrice[] calldata items,
        ItemPrice[] calldata opts,
        uint32 region,
        bytes32 encPubKey,
        Params calldata p
    ) private returns (uint64 storeId) {
        _check(p);
        storeId = ++storeCount;
        Store storage s = stores[storeId];
        s.owner = msg.sender;
        s.menuPtr = SSTORE2.write(body);
        s.menuVersion = 1;
        s.region = region;
        s.active = true;
        s.encPubKey = encPubKey;
        s.params = p;
        _setPrices(storeId, items, opts);
        regionStores[region].push(storeId);
        ownerStores[msg.sender].push(storeId);
        emit StoreRegistered(storeId, msg.sender, region);
        emit MenuUpdated(storeId, 1);
    }

    function updateMenu(uint64 storeId, bytes calldata body) external onlyOwner(storeId) {
        Store storage s = stores[storeId];
        s.menuPtr = SSTORE2.write(body);
        emit MenuUpdated(storeId, ++s.menuVersion);
    }

    function setPrices(uint64 storeId, ItemPrice[] calldata items, ItemPrice[] calldata opts)
        external
        onlyOwner(storeId)
    {
        _setPrices(storeId, items, opts);
        emit MenuUpdated(storeId, ++stores[storeId].menuVersion);
    }

    function setSoldOut(uint64 storeId, uint32[] calldata itemIds, bool value) external onlyOwner(storeId) {
        for (uint256 i; i < itemIds.length; ++i) {
            soldOut[storeId][itemIds[i]] = value;
        }
        emit SoldOutSet(storeId, itemIds, value);
    }

    function setActive(uint64 storeId, bool value) external onlyOwner(storeId) {
        stores[storeId].active = value;
        emit ActiveSet(storeId, value);
    }

    /// 주문 내용 암호화 키 변경. 아직 키가 없으면 바로, 있으면 unfavorableDelay 뒤에 적용한다(작업기록 3.45).
    /// 털린 키로 암호화 키를 바꿔 새 주문 내용을 읽는 것을 막는다. 대기 중인 변경은 cancelLinks로 취소한다.
    function setEncKey(uint64 storeId, bytes32 key) external onlyOwner(storeId) {
        Store storage s = stores[storeId];
        _settleEncKey(s);
        if (s.encPubKey == bytes32(0)) {
            s.encPubKey = key;
            emit EncKeySet(storeId, key);
            return;
        }
        s.pendingEncKey = key;
        s.encKeyAt = uint64(block.timestamp) + bounds.unfavorableDelay;
        emit EncKeyPending(storeId, key, s.encKeyAt);
    }

    /// 손님에게 유리하거나 같은 변경은 바로, 하나라도 불리하면 전체를 unfavorableDelay 뒤에 적용한다.
    function updateParams(uint64 storeId, Params calldata p) external onlyOwner(storeId) {
        _check(p);
        Store storage s = stores[storeId];
        Params memory cur = paramsOf(storeId);
        s.params = cur; // 이미 효력이 생긴 예약 변경을 확정한다
        s.pendingAt = 0;
        if (_favorable(cur, p)) {
            s.params = p;
            emit ParamsUpdated(storeId, uint64(block.timestamp));
        } else {
            s.pending = p;
            s.pendingAt = uint64(block.timestamp) + bounds.unfavorableDelay;
            emit ParamsUpdated(storeId, s.pendingAt);
        }
    }

    // ---------- 읽기 ----------

    /// 적용 중인 보안 칸, 대기 중인 변경, 그 적용 시각(0이면 대기 없음). 대기 기간이 지났으면 대기 변경을 적용 중으로 돌려준다.
    function linksOf(uint64 storeId) external view returns (bytes memory active, bytes memory pending, uint64 pendingAt) {
        Links storage l = links[storeId];
        address a = l.ptr;
        address q = l.pendingPtr;
        uint64 at = l.pendingAt;
        if (at != 0 && block.timestamp >= at) {
            a = q;
            q = address(0);
            at = 0;
        }
        return (SSTORE2.read(a), SSTORE2.read(q), at);
    }

    function paramsOf(uint64 storeId) public view returns (Params memory) {
        Store storage s = stores[storeId];
        if (s.pendingAt != 0 && block.timestamp >= s.pendingAt) return s.pending;
        return s.params;
    }

    function getStore(uint64 storeId)
        external
        view
        returns (address owner, uint32 menuVersion, uint32 region, bool active, bytes32 encPubKey, Params memory p)
    {
        Store storage s = stores[storeId];
        if (s.owner == address(0)) revert UnknownStore();
        return (s.owner, s.menuVersion, s.region, s.active, _encKeyNow(s), paramsOf(storeId));
    }

    /// 적용 중인 암호화 키, 대기 중인 키, 그 적용 시각(0이면 대기 없음).
    function encKeyOf(uint64 storeId) external view returns (bytes32 active, bytes32 pending, uint64 pendingAt) {
        Store storage s = stores[storeId];
        if (s.encKeyAt != 0 && block.timestamp >= s.encKeyAt) return (s.pendingEncKey, bytes32(0), 0);
        return (s.encPubKey, s.pendingEncKey, s.encKeyAt);
    }

    function ownerOf(uint64 storeId) external view returns (address) {
        return stores[storeId].owner;
    }

    function menuVersionOf(uint64 storeId) external view returns (uint32) {
        return stores[storeId].menuVersion;
    }

    function isActive(uint64 storeId) external view returns (bool) {
        return stores[storeId].active;
    }

    function menuBody(uint64 storeId) external view returns (bytes memory) {
        return SSTORE2.read(stores[storeId].menuPtr);
    }

    /// 웹 푸시 받을 곳 목록(더한 순서, 빠진 칸은 뺀다). 빼기 예정인 칸은 적용 시각까지 남는다.
    function pushTargetsOf(uint64 storeId) external view returns (bytes[] memory out) {
        address[] storage p = pushPtrs[storeId];
        uint256 live;
        for (uint256 i; i < p.length; ++i) if (!_pushRemoved(storeId, i)) ++live;
        out = new bytes[](live);
        uint256 k;
        for (uint256 i; i < p.length; ++i) {
            if (!_pushRemoved(storeId, i)) out[k++] = SSTORE2.read(p[i]);
        }
    }

    /// 칸별 상태(가게 웹앱 관리용): 모든 칸의 내용과 빠지는 시각(0이면 예정 없음, 지났으면 빠진 칸).
    function pushSlotsOf(uint64 storeId) external view returns (bytes[] memory targets, uint64[] memory removeAt) {
        address[] storage p = pushPtrs[storeId];
        targets = new bytes[](p.length);
        removeAt = new uint64[](p.length);
        for (uint256 i; i < p.length; ++i) {
            targets[i] = SSTORE2.read(p[i]);
            removeAt[i] = pushRemoveAt[storeId][i];
        }
    }

    function _pushRemoved(uint64 storeId, uint256 i) private view returns (bool) {
        uint64 r = pushRemoveAt[storeId][i];
        return r != 0 && block.timestamp >= r;
    }

    /// 이 계정이 등록한 가게 번호들. 소유 계정을 옮기는 함수가 없어 목록은 늘기만 한다.
    function storesOf(address owner) external view returns (uint64[] memory) {
        return ownerStores[owner];
    }

    function storesByRegion(uint32 region, uint256 offset, uint256 limit) external view returns (uint64[] memory out) {
        uint64[] storage all = regionStores[region];
        if (offset >= all.length) return out;
        uint256 n = all.length - offset;
        if (n > limit) n = limit;
        out = new uint64[](n);
        for (uint256 i; i < n; ++i) {
            out[i] = all[offset + i];
        }
    }

    function getBounds() external view returns (Bounds memory) {
        return bounds;
    }

    // ---------- 내부 ----------

    function _encKeyNow(Store storage s) private view returns (bytes32) {
        if (s.encKeyAt != 0 && block.timestamp >= s.encKeyAt) return s.pendingEncKey;
        return s.encPubKey;
    }

    function _settleEncKey(Store storage s) private {
        if (s.encKeyAt != 0 && block.timestamp >= s.encKeyAt) {
            s.encPubKey = s.pendingEncKey;
            s.pendingEncKey = bytes32(0);
            s.encKeyAt = 0;
        }
    }

    function _settlePageHash(PageHash storage h) private {
        if (h.pendingAt != 0 && block.timestamp >= h.pendingAt) {
            h.current = h.pending;
            h.since = h.pendingAt;
            h.pending = bytes32(0);
            h.pendingAt = 0;
        }
    }

    function _settleLinks(Links storage l) private {
        if (l.pendingAt != 0 && block.timestamp >= l.pendingAt) {
            l.ptr = l.pendingPtr;
            l.pendingPtr = address(0);
            l.pendingAt = 0;
        }
    }

    function _setPrices(uint64 storeId, ItemPrice[] calldata items, ItemPrice[] calldata opts) private {
        for (uint256 i; i < items.length; ++i) {
            priceOf[storeId][items[i].id] = items[i].price;
        }
        for (uint256 i; i < opts.length; ++i) {
            optPriceOf[storeId][opts[i].id] = opts[i].price;
        }
    }

    function _check(Params calldata p) private view {
        Bounds memory b = bounds;
        if (p.acceptWindow < b.acceptWindowMin || p.acceptWindow > b.acceptWindowMax) revert OutOfBounds(0);
        if (p.prepTime > b.prepTimeMax) revert OutOfBounds(1);
        if (p.readyGrace < b.readyGraceMin || p.readyGrace > b.readyGraceMax) revert OutOfBounds(2);
        if (p.pickupWindow < b.pickupWindowMin || p.pickupWindow > b.pickupWindowMax) revert OutOfBounds(3);
        if (p.disputeWindow < b.disputeWindowMin || p.disputeWindow > b.disputeWindowMax) revert OutOfBounds(4);
        if (p.cookFeeBps > b.cookFeeBpsMax) revert OutOfBounds(5);
        if (p.noShowFeeBps > b.noShowFeeBpsMax) revert OutOfBounds(9);
        if (p.bondBps < b.bondBpsMin || p.bondBps > b.bondBpsMax) revert OutOfBounds(6);
        if (p.maxDaysAhead > b.maxDaysAheadMax) revert OutOfBounds(8);
        if (p.payments & 7 == 0 || p.payments > 7) revert NoPayment();
        if (p.firstPrepaidOnly && p.payments & 3 == 0) revert NoPayment(); // 선결제 수단 없이 켜면 새 손님이 주문할 길이 없다
    }

    /// 명세 2.7의 유리한 방향: 수락 제한·준비 시간·유예·위약률(조리 중 취소·첫 관계 노쇼)·보증금은 작을수록,
    /// 픽업 제한·이의 기간·예약 가능 일수는 클수록, 중재 주소는 그대로일 때 유리하다.
    /// 결제 방식은 추가하거나 PG 선결제(2)만 빼는 것이 유리하다. 선결제를 끄는 것은 진행 중인 주문에 영향이 없고 손님이 돈을 잃지 않으므로
    /// 바로 적용한다(작업기록 3.40: 결제 링크 변경이 7일 대기하는 동안 가게가 선결제를 바로 끌 수 있게).
    /// firstPrepaidOnly(첫 손님 선결제만)는 비교하지 않아 켜고 끄기가 바로 적용된다. 진행 중인 주문은 영향이 없고 손님은 주문 전에 결제 방식을 본다(작업기록 3.49).
    function _favorable(Params memory a, Params calldata b) private pure returns (bool) {
        return b.acceptWindow <= a.acceptWindow && b.prepTime <= a.prepTime && b.readyGrace <= a.readyGrace
            && b.pickupWindow >= a.pickupWindow && b.disputeWindow >= a.disputeWindow
            && b.cookFeeBps <= a.cookFeeBps && b.noShowFeeBps <= a.noShowFeeBps && b.bondBps <= a.bondBps && b.maxDaysAhead >= a.maxDaysAhead
            && ((a.payments & ~b.payments) & ~uint8(2)) == 0 && b.arbitrator == a.arbitrator;
    }
}
