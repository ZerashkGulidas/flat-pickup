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
  if (h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1') return { origin: u.origin, alias: false }; // 로컬 시험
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
 * 가게 등록 초안 검사(작업기록 3.64·3.66). 가게 웹앱이 등록·메뉴 저장 전에 보여 주고, errors가 있으면 올리지 않는다.
 * 알려진 칸만 체인에 올린다(cleanMenu). 다른 채널(배민 등) 가격(posted)은 저장하지 않는다(2026-11-30 사용자 결정, 작업기록 3.66):
 * 배민 가격은 손님이 그때 본 값으로만 비교한다.
 */
export const DRAFT_KEYS = ['v', 'seller', 'cuisine', 'items', 'optGroups', 'prices', 'seo', 'notify', 'payLink', 'profiles', 'movedTo', 'mirrors', 'mirror'];
export function checkDraft(d) {
  const errors = [];
  const warnings = [];
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { errors: ['초안이 JSON 객체가 아닙니다'], warnings };
  if (d.posted != null) warnings.push('배민 같은 다른 앱 가격이 들어 있어 빼고 올립니다(다른 앱 가격은 저장하지 않습니다. 손님이 그때 본 값으로만 비교합니다)');
  const unknown = Object.keys(d).filter((k) => !DRAFT_KEYS.includes(k) && k !== 'posted');
  if (unknown.length) warnings.push(`모르는 칸은 빼고 올립니다: ${unknown.join(', ')}`);
  if (!d.seller?.name) errors.push('상호(seller.name)가 없습니다');
  // 가게 위치(작업기록 3.73): 근처 가게 찾기가 쓰는 좌표. 있으면 숫자 범위만 본다.
  const geo = d.seller?.geo;
  if (geo != null && !(typeof geo === 'object' && Number.isFinite(geo.lat) && Number.isFinite(geo.lng) && Math.abs(geo.lat) <= 90 && Math.abs(geo.lng) <= 180)) errors.push('가게 위치(seller.geo)는 {"lat": 위도, "lng": 경도} 숫자여야 합니다');
  const items = Array.isArray(d.items) ? d.items : [];
  if (!items.length) errors.push('메뉴(items)가 없습니다');
  const ids = new Set();
  for (const it of items) {
    if (!Number.isInteger(it.id) || it.id <= 0) errors.push(`메뉴 id는 1 이상의 정수여야 합니다: ${JSON.stringify(it.id)}`);
    else if (ids.has(it.id)) errors.push(`메뉴 id가 겹칩니다: ${it.id}`);
    ids.add(it.id);
    if (!it.name) errors.push(`메뉴 ${it.id}의 이름이 없습니다`);
    if (d.prices !== undefined) {
      const p = d.prices?.items?.[it.id];
      if (!(Number.isInteger(p) && p > 0)) errors.push(`메뉴 "${it.name || it.id}"의 가격(prices.items.${it.id})이 없거나 정수가 아닙니다`);
    }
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
  return { errors, warnings };
}

/** 체인에 올릴 칸만 남긴다(모르는 칸과 posted를 뺀다). */
export function cleanMenu(d) {
  return Object.fromEntries(Object.entries(d || {}).filter(([k]) => DRAFT_KEYS.includes(k)));
}

// ---------- 체인·밖에서 온 값 정리(작업기록 3.98) ----------

const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
/** 가게가 쓴 글을 한 줄로: 줄바꿈·제어 문자를 빈칸 하나로 접는다(agent.txt·AI 기억 글에 가짜 단락·줄을 끼워 넣지 못하게). 글자·숫자가 아니면 빈 글. */
export const oneLine = (s, max = 500) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '').replace(CTRL, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

/** https 주소인가(결제 링크·공식 프로필). javascript:·data: 같은 주소를 링크로 내지 않는다. */
export function isHttpsUrl(u) {
  if (typeof u !== 'string' || !/^https:\/\//i.test(u.trim())) return false;
  try { return new URL(u.trim()).protocol === 'https:'; } catch { return false; }
}

const isObj = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const uint32 = (x, min = 0) => (Number.isSafeInteger(x) && x >= min && x <= 0xffffffff ? x : null);
const pickCount = (x) => (Number.isSafeInteger(x) && x >= 0 && x <= 99 ? x : null);

/**
 * 체인에서 읽은 메뉴 본문의 모양을 고친다(작업기록 3.98). 메뉴 본문은 가게 키 하나로 바로 바뀌므로(7일 대기 없음) 믿지 않는다.
 * - 메뉴·옵션 묶음·옵션 번호는 정수(uint32)만 남긴다. 고르는 수(min·max)는 있으면 0~99 정수로, 틀리면 min은 0, max는 옵션 수로 둔다.
 * - 번호가 틀리거나 겹치는 메뉴·묶음·옵션은 뺀다(형식이 틀린 칸 하나로 가게 페이지 전체가 막히지 않게).
 * - 이름·설명·판매자 칸은 글자로 바꾸고 줄바꿈·제어 문자를 접는다. 위치(seller.geo)는 범위 안의 숫자일 때만 남긴다.
 * - 모르는 칸(v, seo, notify 등)은 그대로 둔다. 화면은 이와 별도로 모든 값을 이스케이프한다.
 */
export function cleanChainMenu(raw) {
  const m = isObj(raw) ? { ...raw } : {};
  const s = isObj(m.seller) ? { ...m.seller } : {};
  s.name = oneLine(s.name, 100);
  for (const k of ['branch', 'addr', 'bizNo', 'mailOrderNo', 'tel']) if (k in s) s[k] = oneLine(s[k], 200);
  if ('geo' in s) {
    const g = s.geo;
    if (isObj(g) && Number.isFinite(g.lat) && Number.isFinite(g.lng) && Math.abs(g.lat) <= 90 && Math.abs(g.lng) <= 180) s.geo = { lat: g.lat, lng: g.lng };
    else delete s.geo;
  }
  m.seller = s;
  if ('cuisine' in m) m.cuisine = oneLine(m.cuisine, 50);
  const gids = new Set();
  const oids = new Set();
  const groups = [];
  for (const g of Array.isArray(m.optGroups) ? m.optGroups : []) {
    const id = uint32(g?.id);
    if (!isObj(g) || id == null || gids.has(id)) continue;
    gids.add(id);
    const opts = [];
    for (const o of Array.isArray(g.opts) ? g.opts : []) {
      const oid = uint32(o?.id);
      if (!isObj(o) || oid == null || oids.has(oid)) continue;
      oids.add(oid);
      opts.push({ ...o, id: oid, name: oneLine(o.name, 100) });
    }
    const x = { ...g, id, name: oneLine(g.name, 100), opts };
    if (x.min != null) x.min = pickCount(x.min) ?? 0;
    if (x.max != null) x.max = pickCount(x.max) ?? opts.length;
    groups.push(x);
  }
  const iids = new Set();
  const items = [];
  for (const it of Array.isArray(m.items) ? m.items : []) {
    const id = uint32(it?.id, 1);
    if (!isObj(it) || id == null || iids.has(id)) continue;
    iids.add(id);
    const x = { ...it, id, name: oneLine(it.name, 100) };
    if ('opt' in it) x.opt = (Array.isArray(it.opt) ? it.opt : []).filter((gid) => uint32(gid) != null);
    if ('desc' in it) x.desc = oneLine(it.desc, 500);
    if ('img' in it) x.img = typeof it.img === 'string' ? it.img : '';
    items.push(x);
  }
  m.items = items;
  m.optGroups = groups;
  return m;
}

/**
 * 보안 칸(결제 링크·공식 프로필·주문 페이지 주소) 검사. 가게 웹앱이 등록·보안 칸 저장 전에 보여 주고, 문제가 있으면 올리지 않는다.
 * 결제 링크와 프로필은 https만 받는다. 주문 페이지 주소는 https, 또는 지금 이 주소(origin, 로컬 시험의 http://localhost 포함)만 받는다.
 */
export function checkLinks(links, { origin } = {}) {
  const errors = [];
  const l = links || {};
  if (!isObj(l)) return ['보안 칸이 JSON 객체가 아닙니다'];
  if (l.payLink != null && l.payLink !== '' && !isHttpsUrl(l.payLink)) errors.push('카드 결제 링크(payLink)는 https://로 시작하는 주소여야 합니다');
  if (l.profiles != null) {
    if (!isObj(l.profiles)) errors.push('공식 프로필(profiles)은 {"google": "https://…"} 모양이어야 합니다');
    else for (const [k, u] of Object.entries(l.profiles)) if (u && !isHttpsUrl(u)) errors.push(`공식 프로필 ${k}는 https://로 시작하는 주소여야 합니다`);
  }
  if (l.mirrors != null) {
    if (!Array.isArray(l.mirrors)) errors.push('주문 페이지 주소(mirrors)는 주소 목록이어야 합니다');
    else for (const u of l.mirrors) if (!(isHttpsUrl(u) || (origin && u === origin))) errors.push(`주문 페이지 주소는 https://로 시작해야 합니다: ${oneLine(u, 100)}`);
  }
  if (l.tel != null && typeof l.tel !== 'string') errors.push('전화(tel)는 글이어야 합니다');
  return errors;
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
    .filter(([i]) => i !== 1 || isHttpsUrl(store.menu.payLink)) // https 결제 링크만(작업기록 3.98)
    // 첫 손님 선결제만(가게 선택, 작업기록 3.49): 그 가게와 정산 주문이 없는 손님에게는 매장 결제를 내지 않는다(컨트랙트도 거부한다).
    .filter(([i]) => !(first && store.params.firstPrepaidOnly && i === 2));
}

// 권장 운영 값(상세본 5.2 예시값). 가게 값이 이와 다르면 주문 전에 알린다(상세본 7.1).
// 조리 중 취소(계약을 푸는 위약금)와 첫 관계 노쇼(준비 뒤 수령지체)는 성격이 달라 따로 둔다. 취소 쪽은 공정위 소비자분쟁해결기준(2025-14호)의
// 1시간 이내 취소 15~30%에 맞춘다(작업기록 3.48). 숫자는 예시값이고 가게가 상·하한 안에서 고른다.
export const RECOMMENDED = { disputeWindow: 30 * 60, cookFeeBps: 3000, noShowFeeBps: 5000, acceptWindow: 10 * 60, pickupWindow: 60 * 60 };

/** 같은 주문이면 같은 목록이 되게 정렬·병합한다(명세 2.3). lines: [{itemId, qty, optIds}]
 *  수량이 없으면 1이다. 0·소수 같은 틀린 수량은 1로 바꾸지 않고 그대로 두어 priceLines가 오류로 알린다(작업기록 3.98). */
export function normalizeLines(lines) {
  const m = new Map();
  for (const l of lines) {
    const optIds = [...(l.optIds || [])].map(Number).sort((a, b) => a - b);
    const k = `${Number(l.itemId)}:${optIds.join(',')}`;
    const prev = m.get(k);
    m.set(k, { itemId: Number(l.itemId), qty: (prev ? prev.qty : 0) + (l.qty == null ? 1 : Number(l.qty)), optIds });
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
    if (!(Number.isInteger(l.qty) && l.qty >= 1 && l.qty <= 20)) errors.push(`${item.name} 수량은 1~20이어야 합니다`);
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

/** 메뉴·옵션 이름 비교용: 호환 글자(NFKC)·보이지 않는 글자·빈칸·대소문자 차이를 없앤다. */
const nameKey = (s) => String(s ?? '').normalize('NFKC').replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '').toLowerCase();
/** 다른 앱의 메뉴 이름이 직주문 메뉴 이름과 같은 메뉴로 볼 만한가. 앱마다 이름을 조금 다르게 적으므로("후라이드"·"후라이드치킨")
 *  한쪽이 다른 쪽을 품으면 같다고 본다. "양념치킨"과 "후라이드"처럼 아예 다르면 다르다. */
const sameName = (a, b) => Boolean(a && b) && (a.includes(b) || b.includes(a));

/**
 * 같은 주문인지 본다(명세 2.3): 메뉴 이름, 옵션, 수량이 다르면 비교하지 않는다. 줄 순서는 따지지 않는다(작업기록 3.98).
 * detail: priceLines의 detail(직주문, 같은 메뉴·옵션은 이미 합쳐짐). app.items: [{ name?, opts, qty }] 다른 앱 주문.
 * 다른 앱 줄에 이름이 있으면 이름도 맞아야 한다(sameName). 이름이 없으면 옵션·수량만 본다.
 */
export function checkSameOrder(detail, app) {
  if (!app?.items) return { ok: true };
  if (!Array.isArray(app.items)) return { ok: false, reason: '다른 앱 주문 목록 형식이 아닙니다' };
  const optKey = (opts) => (Array.isArray(opts) ? opts : []).map(nameKey).sort().join(',');
  const optText = (opts) => (Array.isArray(opts) ? opts : []).map((o) => oneLine(o, 50)).sort().join(',') || '없음';
  // 다른 앱 쪽에서 같은 메뉴·옵션을 두 줄로 적었으면 수량을 합친다(직주문 쪽은 normalizeLines가 이미 합쳤다)
  const merged = new Map();
  for (const a of app.items) {
    const name = isObj(a) && a.name != null && String(a.name).trim() !== '' ? nameKey(a.name) : null;
    const k = `${name ?? ''}|${optKey(a?.opts)}`;
    const prev = merged.get(k);
    merged.set(k, { name, rawName: a?.name, opts: optKey(a?.opts), rawOpts: a?.opts, qty: (prev ? prev.qty : 0) + Number(a?.qty) });
  }
  const apps = [...merged.values()];
  if (apps.length !== detail.length) return { ok: false, reason: '메뉴 수가 다릅니다' };
  const mine = detail.map((d) => ({ d, name: nameKey(d.name), opts: optKey(d.optNames) }));
  const fits = (a, x) => (a.name == null || sameName(a.name, x.name)) && a.opts === x.opts && a.qty === x.d.qty;
  // 줄끼리 짝짓기(이분 매칭). 이름 비교가 포함 관계라 앞에서부터 고르면 짝이 있어도 못 찾을 수 있다.
  const pairOf = new Array(mine.length).fill(-1);
  const tryPair = (ai, seen) => {
    for (let k = 0; k < mine.length; k++) {
      if (seen.has(k) || !fits(apps[ai], mine[k])) continue;
      seen.add(k);
      if (pairOf[k] < 0 || tryPair(pairOf[k], seen)) { pairOf[k] = ai; return true; }
    }
    return false;
  };
  const lonely = apps.map((_, ai) => ai).filter((ai) => !tryPair(ai, new Set()));
  if (!lonely.length) return { ok: true };
  // 짝이 없는 줄로 이유를 만든다. 이름이 비슷한 직주문 줄이 있으면 옵션·수량 중 무엇이 다른지 알린다.
  const x = mine.find((_, k) => pairOf[k] < 0);
  const a = lonely.map((ai) => apps[ai]).find((u) => u.name != null && sameName(u.name, x.name)) || (lonely.length === 1 ? apps[lonely[0]] : null);
  if (a && a.name != null && !sameName(a.name, x.name)) return { ok: false, reason: `메뉴 이름이 다릅니다(앱: ${oneLine(a.rawName, 50)}, 직주문: ${x.d.name})` };
  if (a && a.opts !== x.opts) return { ok: false, reason: `${x.d.name}의 옵션이 다릅니다(앱: ${optText(a.rawOpts)}, 직주문: ${optText(x.d.optNames)})` };
  if (a && a.qty !== x.d.qty) return { ok: false, reason: `${x.d.name} 수량이 다릅니다` };
  return { ok: false, reason: `${x.d.name}과(와) 같은 메뉴·옵션·수량이 다른 앱 주문에 없습니다` };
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
