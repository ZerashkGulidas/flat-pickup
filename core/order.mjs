// 주문 공용 규칙: 정규화, 총액, 주문 내용 인코딩·해시, 비교, 가게 조건, 표시 형식. 브라우저·Node·Workers 공용.
// 금액은 이 코드가 계산한다. AI는 계산하지 않는다(구현 명세 2.3, 멘토 조언).
// 주문 페이지, 가게 웹앱, MCP 서버가 같은 이 파일을 써서 같은 주문이면 같은 총액·같은 해시가 나온다.
import { encodeAbiParameters, decodeAbiParameters, keccak256, toHex } from 'viem';

export const STATUS = ['없음', '주문 들어옴', '결제됨', '가게 접수(조리 중)', '준비 완료', '건넴(이의 기간)', '정산 완료', '환불', '노쇼'];
export const STATUS_KEY = ['None', 'Placed', 'Paid', 'Accepted', 'Ready', 'Delivered', 'Settled', 'Refunded', 'NoShow'];
export const PAYMENT = ['토큰 에스크로', 'PG 선결제', '매장 결제'];
export const PAYMENT_BIT = [1, 2, 4];

/** 이 미러가 다루는 가게번호(명세 7.2 "가게별 미러", 작업기록 3.38). mirror.json의 stores(목록)가 있으면 그것이고,
 *  없으면 storeId 하나다. 둘 다 없으면 어느 가게도 다루지 않는다. 그래서 체인의 다른 등록(같은 상호의 사칭 등록 포함)은
 *  이 미러 도메인에 뜨지 않는다. 패스키가 도메인에 묶이므로 가게마다 손님 지갑과 신고 대상도 갈린다. */
export function mirrorStores(config = {}) {
  const list = Array.isArray(config.stores) && config.stores.length ? config.stores : (Number(config.storeId) > 0 ? [config.storeId] : []);
  return list.map(Number).filter((n) => Number.isInteger(n) && n > 0);
}
export const servesStore = (config, storeId) => mirrorStores(config).includes(Number(storeId));

/**
 * 미러 주소를 체인에 적고 찾는 모양으로 바꾼다(작업기록 3.62 독립 검토). Cloudflare Pages는 한 프로젝트를 여러 주소로 낸다
 * (운영 name.pages.dev, 배포별 hash.name.pages.dev, 브랜치 별칭). 그래서 pages.dev 별칭은 프로젝트 주소(https://name.pages.dev)로 합친다.
 * 자동으로 찾는 주소는 pages.dev와 로컬 시험(localhost, 127.0.0.1)뿐이다. 자기 도메인은 남이 먼저 적으면 사장의 프로젝트가 남의 가게를
 * 내므로 자동으로 찾지 않는다(미러 설정에 가게번호를 적는다). 그런 주소면 null.
 */
export function canonicalMirror(origin) {
  const u = new URL(origin);
  const h = u.hostname.toLowerCase();
  const m = h.match(/^(?:[a-z0-9-]+\.)*([a-z0-9-]+)\.pages\.dev$/);
  if (m) return { origin: `https://${m[1]}.pages.dev`, alias: h !== `${m[1]}.pages.dev` };
  if (h === 'localhost' || h === '127.0.0.1') return { origin: u.origin, alias: false };
  return null;
}

/** 미러 주소의 레지스트리 키(StoreRegistry.storeByMirror): keccak256(프로젝트 주소). 자동으로 찾지 않는 주소면 null. */
export const mirrorKey = (origin) => { const c = canonicalMirror(origin); return c ? keccak256(toHex(c.origin)) : null; };

// 찾은 가게번호는 바뀌지 않으므로(먼저 적은 가게가 남는다) 격리·탭 안에서 기억한다. 아직 없는(0) 결과는 negativeMs 동안만 기억한다.
const claimed = new Map();
const unclaimed = new Map();

/**
 * 이 미러가 다루는 가게번호(작업기록 3.62). mirror.json에 storeId·stores가 있으면 그것이고, 없으면 체인의
 * "미러 주소의 첫 가게"(storeByMirror)를 읽는다. 그래서 사장이 가게번호를 넣어 미러를 다시 올리지 않아도 된다.
 * 체인을 못 읽으면 던진다(호출하는 쪽이 503 등으로 처리). negativeMs: 아직 아무도 적지 않은 결과를 기억하는 시간(미러 함수).
 */
export async function resolveMirrorStores(config, reader, origin, { negativeMs = 0, now = Date.now() } = {}) {
  const pinned = mirrorStores(config);
  if (pinned.length) return pinned;
  const c = canonicalMirror(origin);
  if (!c) return [];
  if (claimed.has(c.origin)) return [claimed.get(c.origin)];
  if (negativeMs && (unclaimed.get(c.origin) || 0) > now) return [];
  const id = await reader.storeByMirror(c.origin);
  if (id) claimed.set(c.origin, id);
  else if (negativeMs) unclaimed.set(c.origin, now + negativeMs);
  return id ? [id] : [];
}

/** 찾은 가게번호를 설정에 넣은 사본. servesStore(config, id)를 쓰는 곳이 그대로 동작한다. */
export const withMirrorStores = (config, ids) => (ids.length && !mirrorStores(config).length ? { ...config, stores: ids } : config);

/** 보안 칸(명세 2.7 links, 작업기록 3.40): 주문 페이지 주소 목록(첫째가 기본, 나머지는 비상 미러), 결제 링크, 전화, 공식 프로필, 새 위치.
 *  털린 키로 바로 바꾸지 못하게 메뉴 본문과 따로 체인에 두고, 처음 설정 뒤의 변경은 7일 뒤 적용된다(대기 중 취소 가능).
 *  주문 페이지·미러·MCP·손님 지침은 이 칸을 메뉴 본문에서 읽지 않고 체인의 linksOf에서만 읽는다. */
export const LINK_NAMES = { mirrors: '주문 페이지 주소', payLink: '결제 링크', tel: '전화', profiles: '공식 프로필', movedTo: '새 위치', notify: '알림 칸' };

/** 가게가 쓴 초안을 메뉴 본문과 보안 칸으로 나눈다. seller.tel은 보안 칸 tel로 옮긴다. mirrors가 없으면 기본값을 쓴다.
 *  알림 칸(notify, 새 주문 알림을 받는 ntfy 주제)도 보안 칸이다. 털린 키로 바꾸면 알림을 가로챌 수 있기 때문이다(작업기록 3.45). */
export function splitLinks(draft, { mirrors: defaultMirrors } = {}) {
  const { payLink, profiles, movedTo, mirror, mirrors, notify, ...rest } = draft;
  const { tel, ...seller } = rest.seller || {};
  const ms = mirrors?.length ? mirrors : mirror ? [mirror] : defaultMirrors;
  const links = Object.fromEntries(Object.entries({ mirrors: ms, payLink, tel, profiles, movedTo, notify })
    .filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)));
  return { menu: { ...rest, seller }, links };
}

/**
 * 가게 등록 초안 검사(작업기록 3.64). 가게 웹앱이 등록 전에 보여 주고, errors가 있으면 등록하지 않는다.
 * 형식이 틀린 칸이 조용히 무시되면(리허설 #1의 posted) 손님 비교에 쓸 값이 빠지므로 막는다. 모르는 칸은 경고만 한다.
 * posted(다른 채널 게시 가격) 형식: { "baemin": { "<메뉴 id>": { "name": "배민의 메뉴 이름", "price": 20000, "pickupDiscount": 1000, "at": "YYYY-MM-DD" } } }
 */
export const DRAFT_KEYS = ['v', 'seller', 'cuisine', 'items', 'optGroups', 'posted', 'prices', 'seo', 'notify', 'payLink', 'profiles', 'movedTo', 'mirrors', 'mirror'];
export const POSTED_CHANNELS = { baemin: '배민' };
export function checkDraft(d) {
  const errors = [];
  const warnings = [];
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { errors: ['초안이 JSON 객체가 아닙니다'], warnings };
  const unknown = Object.keys(d).filter((k) => !DRAFT_KEYS.includes(k));
  if (unknown.length) warnings.push(`모르는 칸은 무시됩니다: ${unknown.join(', ')}`);
  if (!d.seller?.name) errors.push('상호(seller.name)가 없습니다');
  const items = Array.isArray(d.items) ? d.items : [];
  if (!items.length) errors.push('메뉴(items)가 없습니다');
  const ids = new Set();
  for (const it of items) {
    if (!Number.isInteger(it.id) || it.id <= 0) errors.push(`메뉴 id는 1 이상의 정수여야 합니다: ${JSON.stringify(it.id)}`);
    else if (ids.has(it.id)) errors.push(`메뉴 id가 겹칩니다: ${it.id}`);
    ids.add(it.id);
    if (!it.name) errors.push(`메뉴 ${it.id}의 이름이 없습니다`);
    const p = d.prices?.items?.[it.id];
    if (!(Number.isInteger(p) && p > 0)) errors.push(`메뉴 "${it.name || it.id}"의 가격(prices.items.${it.id})이 없거나 정수가 아닙니다`);
  }
  const groups = Array.isArray(d.optGroups) ? d.optGroups : [];
  const gids = new Set(groups.map((g) => g.id));
  const oids = new Set();
  for (const g of groups) {
    for (const o of g.opts || []) {
      if (oids.has(o.id)) errors.push(`옵션 id가 겹칩니다: ${o.id}`);
      oids.add(o.id);
      const op = d.prices?.opts?.[o.id] ?? 0;
      if (!(Number.isInteger(op) && op >= 0)) errors.push(`옵션 "${o.name}"의 가격(prices.opts.${o.id})이 정수가 아닙니다`);
    }
  }
  for (const it of items) for (const gid of it.opt || []) if (!gids.has(gid)) errors.push(`메뉴 "${it.name}"가 없는 옵션 묶음 ${gid}를 가리킵니다`);
  if (d.posted != null) {
    const shape = '형식: {"baemin": {"메뉴 id": {"name": "배민 메뉴 이름", "price": 20000, "pickupDiscount": 1000, "at": "YYYY-MM-DD"}}}';
    if (typeof d.posted !== 'object' || Array.isArray(d.posted)) errors.push(`다른 채널 가격(posted) 형식이 맞지 않습니다. ${shape}`);
    else {
      for (const [ch, m] of Object.entries(d.posted)) {
        if (!POSTED_CHANNELS[ch]) { warnings.push(`posted의 "${ch}"는 아직 손님 비교에 쓰이지 않습니다(지금은 baemin만)`); continue; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) { errors.push(`posted.${ch} 형식이 맞지 않습니다. ${shape}`); continue; }
        for (const [id, v] of Object.entries(m)) {
          if (!ids.has(Number(id))) errors.push(`posted.${ch}의 "${id}"는 없는 메뉴 id입니다`);
          else if (!v || !(Number.isInteger(v.price) && v.price > 0) || !(v.pickupDiscount == null || (Number.isInteger(v.pickupDiscount) && v.pickupDiscount >= 0)) || !/^\d{4}-\d{2}-\d{2}$/.test(v.at || '')) {
            errors.push(`posted.${ch}.${id} 형식이 맞지 않습니다(price 정수, pickupDiscount 정수나 없음, at "YYYY-MM-DD"). ${shape}`);
          }
        }
      }
    }
  }
  return { errors, warnings };
}

/** 체인의 보안 칸을 메뉴에 합친다. 메뉴 본문에 같은 칸이 있어도 버린다(털린 키로 메뉴 본문을 고쳐도 소용없게). */
export function applyLinks(menu, links) {
  const l = links || {};
  const { payLink, profiles, movedTo, mirror, mirrors, notify, ...rest } = menu;
  const m = { ...rest, seller: { ...(rest.seller || {}), tel: l.tel || '' } };
  if (l.notify) m.notify = l.notify;
  if (l.payLink) m.payLink = l.payLink;
  if (l.profiles) m.profiles = l.profiles;
  if (l.movedTo) m.movedTo = l.movedTo;
  if (Array.isArray(l.mirrors) && l.mirrors.length) { m.mirrors = l.mirrors; m.mirror = l.mirrors[0]; }
  return m;
}

/** 대기 중인 변경에서 바뀌는 칸의 화면 이름 목록 */
export function changedLinkNames(active, pending) {
  if (!pending) return [];
  const a = active || {};
  return Object.keys(LINK_NAMES).filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(pending[k] ?? null)).map((k) => LINK_NAMES[k]);
}

/** 이 주소(origin)가 가게가 보안 칸에 적은 주문 페이지 주소인가. 보안 칸이 없으면 null. */
export function declaredMirror(menu, origin) {
  if (!Array.isArray(menu.mirrors) || !menu.mirrors.length) return null;
  return menu.mirrors.some((u) => { try { return new URL(u).origin === origin; } catch { return false; } });
}

/** 이 가게에서 손님이 고를 수 있는 MVP 결제 방식 [결제 번호, 화면 글]. 매장 결제가 기본이고,
 *  PG 선결제는 가게가 메뉴 본문에 결제 링크(payLink)를 올렸을 때만 고를 수 있다. 주문 페이지(S2)와 서버가 그린 가게 페이지가 같이 쓴다. */
export function paymentChoices(store, { first = false } = {}) {
  return [[2, '매장에서 결제'], [1, '가게의 PG 결제 링크로 선결제']]
    .filter(([i]) => Number(store.params.payments) & PAYMENT_BIT[i])
    .filter(([i]) => i !== 1 || store.menu.payLink)
    // 첫 손님 선결제만(가게 선택, 작업기록 3.49): 그 가게와 정산 주문이 없는 손님에게는 매장 결제를 내지 않는다(컨트랙트도 거부한다).
    .filter(([i]) => !(first && store.params.firstPrepaidOnly && i === 2));
}

// 권장 운영 값(상세본 5.2 예시값). 가게 값이 이와 다르면 주문 전에 알린다(상세본 7.1).
// 조리 중 취소(계약을 푸는 위약금)와 첫 관계 노쇼(준비 뒤 수령지체)는 성격이 달라 따로 둔다. 취소 쪽은 공정위 소비자분쟁해결기준(2025-14호)의
// 1시간 이내 취소 15~30%에 맞춘다(작업기록 3.48). 숫자는 예시값이고 가게가 상·하한 안에서 고른다.
export const RECOMMENDED = { disputeWindow: 30 * 60, cookFeeBps: 3000, noShowFeeBps: 5000, acceptWindow: 10 * 60, pickupWindow: 60 * 60 };

/** 같은 주문이면 같은 목록이 되게 정렬·병합한다(명세 2.3). lines: [{itemId, qty, optIds}] */
export function normalizeLines(lines) {
  const m = new Map();
  for (const l of lines) {
    const optIds = [...(l.optIds || [])].map(Number).sort((a, b) => a - b);
    const k = `${Number(l.itemId)}:${optIds.join(',')}`;
    const prev = m.get(k);
    m.set(k, { itemId: Number(l.itemId), qty: (prev ? prev.qty : 0) + Number(l.qty || 1), optIds });
  }
  return [...m.values()].sort((a, b) => a.itemId - b.itemId || a.optIds.join(',').localeCompare(b.optIds.join(',')));
}

/** 체인 가격표로 총액을 계산하고 메뉴 규칙을 검사한다. 문제가 있으면 errors에 담는다. */
export function priceLines(store, lines) {
  const errors = [];
  const detail = [];
  let total = 0;
  for (const l of normalizeLines(lines)) {
    const item = store.menu.items.find((i) => i.id === l.itemId);
    if (!item) { errors.push(`메뉴 ${l.itemId}번이 없습니다`); continue; }
    if (store.soldOut[item.id]) errors.push(`${item.name}은(는) 품절입니다`);
    if (!(l.qty >= 1 && l.qty <= 20)) errors.push(`${item.name} 수량은 1~20이어야 합니다`);
    const groups = (store.menu.optGroups || []).filter((g) => (item.opt || []).includes(g.id));
    const optNames = [];
    let unit = store.prices[item.id];
    for (const oid of l.optIds) {
      const g = groups.find((gg) => gg.opts.some((o) => o.id === oid));
      if (!g) { errors.push(`${item.name}에 쓸 수 없는 옵션 ${oid}`); continue; }
      const o = g.opts.find((x) => x.id === oid);
      optNames.push(o.name);
      unit += store.optPrices[oid] || 0;
    }
    for (const g of groups) {
      const n = l.optIds.filter((oid) => g.opts.some((o) => o.id === oid)).length;
      if (n < (g.min || 0) || n > (g.max ?? 99)) errors.push(`${item.name}의 "${g.name}"은(는) ${g.min || 0}~${g.max}개 골라야 합니다`);
    }
    detail.push({ itemId: item.id, name: item.name, optIds: l.optIds, optNames, qty: l.qty, unit, amount: unit * l.qty, img: item.img });
    total += unit * l.qty;
  }
  return { total, detail, errors };
}

const CONTENT_TYPE = [{
  type: 'tuple',
  components: [
    { name: 'storeId', type: 'uint64' },
    { name: 'menuVersion', type: 'uint32' },
    { name: 'lines', type: 'tuple[]', components: [{ name: 'itemId', type: 'uint32' }, { name: 'qty', type: 'uint16' }, { name: 'optIds', type: 'uint32[]' }] },
    { name: 'fulfil', type: 'uint8' },
    { name: 'pickupAt', type: 'uint64' },
    { name: 'note', type: 'string' },
    { name: 'foodAmount', type: 'uint128' },
    { name: 'salt', type: 'bytes16' },
  ],
}];

export function encodeContent(c) {
  return encodeAbiParameters(CONTENT_TYPE, [{
    storeId: BigInt(c.storeId), menuVersion: c.menuVersion,
    lines: normalizeLines(c.lines).map((l) => ({ itemId: l.itemId, qty: l.qty, optIds: l.optIds })),
    fulfil: 0, pickupAt: BigInt(c.pickupAt || 0), note: c.note || '', foodAmount: BigInt(c.foodAmount), salt: c.salt,
  }]);
}

export function orderHash(c) {
  return keccak256(encodeContent(c));
}

export async function decodeContent(bytes) {
  const [v] = decodeAbiParameters(CONTENT_TYPE, bytes);
  return {
    storeId: Number(v.storeId), menuVersion: Number(v.menuVersion),
    lines: v.lines.map((l) => ({ itemId: Number(l.itemId), qty: Number(l.qty), optIds: l.optIds.map(Number) })),
    pickupAt: Number(v.pickupAt), note: v.note, foodAmount: Number(v.foodAmount), salt: v.salt,
  };
}

export function randomHex(n) {
  return toHex(crypto.getRandomValues(new Uint8Array(n)));
}


// ---------- 비교 규칙(상세본 7.1, 7.2 compare_channels) ----------

/**
 * direct: 직주문 총액(코드 계산), app: { total, source, observedAt, items?, payMethodDiscount? } 또는 null.
 * threshold: 손님이 정한 전환 기준(기본 1,000원 또는 5% 중 큰 값).
 */
export function compare(direct, app, threshold) {
  if (!app || app.total == null) {
    return { verdict: 'unknown', message: '다른 채널 가격을 모릅니다. 직주문 가격만 보여드립니다.' };
  }
  const diff = app.total - direct;
  const th = threshold ?? Math.max(1000, Math.round(direct * 0.05));
  if (diff >= th) return { verdict: 'direct', diff, threshold: th, message: `같은 가게·같은 메뉴인데 직주문이 ${won(diff)} 쌉니다.` };
  if (diff > 0) return { verdict: 'app', diff, threshold: th, message: `직주문이 ${won(diff)} 싸지만 전환 기준(${won(th)}) 미만이라 기존 앱으로 주문해도 됩니다.` };
  if (diff === 0) return { verdict: 'app', diff, threshold: th, message: '두 채널 가격이 같습니다.' };
  return { verdict: 'app', diff, threshold: th, message: `기존 앱이 ${won(-diff)} 쌉니다. 기존 앱으로 주문하세요.` };
}

/** 같은 주문인지 본다(명세 2.3): 메뉴 이름, 옵션, 수량이 다르면 비교하지 않는다. */
export function checkSameOrder(detail, app) {
  if (!app.items) return { ok: true };
  if (app.items.length !== detail.length) return { ok: false, reason: '메뉴 수가 다릅니다' };
  for (let i = 0; i < detail.length; i++) {
    const a = app.items[i];
    const d = detail[i];
    if (Number(a.qty) !== d.qty) return { ok: false, reason: `${d.name} 수량이 다릅니다` };
    const ao = [...(a.opts || [])].sort().join(',');
    const dOpt = [...d.optNames].sort().join(',');
    if (ao !== dOpt) return { ok: false, reason: `${d.name}의 옵션이 다릅니다(앱: ${ao || '없음'}, 직주문: ${dOpt || '없음'})` };
  }
  return { ok: true };
}

/** 가게 조건 중 권장값과 다른 것(상세본 7.1 가게별 조건 알림) */
export function conditionNotes(params) {
  const notes = [];
  const min = (s) => `${Math.round(Number(s) / 60)}분`;
  if (Number(params.disputeWindow) < RECOMMENDED.disputeWindow) notes.push(`이 가게는 이의 기간이 ${min(params.disputeWindow)}입니다(권장 ${min(RECOMMENDED.disputeWindow)}).`);
  if (Number(params.cookFeeBps) > RECOMMENDED.cookFeeBps) notes.push(`조리 중 취소 위약률이 ${Number(params.cookFeeBps) / 100}%입니다(권장 ${RECOMMENDED.cookFeeBps / 100}%).`);
  if (Number(params.noShowFeeBps) > RECOMMENDED.noShowFeeBps) notes.push(`첫 주문 노쇼 때 가게 몫이 ${Number(params.noShowFeeBps) / 100}%입니다(권장 ${RECOMMENDED.noShowFeeBps / 100}%).`);
  if (Number(params.acceptWindow) > RECOMMENDED.acceptWindow) notes.push(`수락 제한 시간이 ${min(params.acceptWindow)}입니다(권장 ${min(RECOMMENDED.acceptWindow)}).`);
  return notes;
}

/** 지금 취소하면 각자 받는 금액(컨트랙트 규칙과 같은 계산, 토큰 기준) */
export function cancelPreview(o, now) {
  const food = Number(o.foodAmount);
  const exec = Number(o.execDeposit);
  const s = Number(o.status);
  if (s === 1 || s === 2) return { possible: true, customer: food + exec, store: 0, label: '수락 전 취소: 전액 환불' };
  if (s === 3) {
    if (Number(o.pickupAt) !== 0 && now + Number(o.snap.prepTime) < Number(o.pickupAt)) {
      return { possible: true, customer: food + exec, store: 0, label: '예약 주문 무료 취소: 전액 환불' };
    }
    const store = Math.floor(food * Number(o.snap.cookFeeBps) / 10000);
    return { possible: true, customer: food - store + exec, store, label: `조리 중 취소: 위약률 ${Number(o.snap.cookFeeBps) / 100}%` };
  }
  return { possible: false, label: '이 단계에서는 손님이 취소할 수 없습니다' };
}

export function won(n) {
  return `${Number(n).toLocaleString('ko-KR')}원`;
}

export function kst(ts) {
  if (!ts || Number(ts) === 0) return '-';
  return new Date(Number(ts) * 1000).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false });
}

export function b64urlEncode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const b = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0))));
}
