// 가게 감시와 알림(작업기록 3.45·3.62). 브라우저·Node·Workers 공용.
// - 알림은 두 길로 간다. 웹 푸시(가게 웹앱에서 "알림 켜기", 체인의 받을 곳 목록, 미러 함수가 보낸다)가 기본이고,
//   ntfy 주제(보안 칸 notify, 선택)는 원하는 가게만 쓴다.
// - 보안 알림: 보안 칸·암호화 키에 대기 중인 변경이 보이면 "지금 적용 중인" 알림 칸으로 알린다. 도둑이 알림 칸을 바꿔도 그 변경은
//   7일 대기라, 알림은 주인에게 간다. 누르면 가게 웹앱의 취소 화면(/store#pending)이 열린다. 하루 한 번만 보낸다.
// - ntfy는 HTTP 헤더에 한글을 넣으면 fetch가 거부하므로(헤더는 ISO-8859-1만), 본문 JSON으로 게시한다(ntfy "Publish as JSON").
//   JSON을 Content-Type 없이 보내 브라우저에서도 사전 요청(preflight) 없이 나간다.

import { sendPushAll } from './webpush.mjs';

/** 메뉴 본문의 notify({ ntfy, server })에서 게시 대상. 형식이 맞지 않으면 null. */
export function ntfyTarget(notify) {
  const topic = notify?.ntfy;
  if (!topic || !/^[\w-]{6,64}$/.test(topic)) return null;
  const server = /^https:\/\/[\w.-]+$/.test(notify.server || '') ? notify.server : 'https://ntfy.sh';
  return { server, topic };
}

/** ntfy에 JSON으로 게시한다. 실패해도 던지지 않는다(알림은 보조 수단이다).
 *  keepalive: 브라우저에서 보낸 직후 다른 화면으로 넘어가도 요청이 끊기지 않게 한다(새 주문 알림, 작업기록 3.98). Workers에서는 쓰지 않는다. */
export async function ntfyPublish(notify, { title, message, click, priority, tags }, fetchFn = fetch, { keepalive = false } = {}) {
  const t = ntfyTarget(notify);
  if (!t) return false;
  try {
    const r = await fetchFn(`${t.server}/`, { method: 'POST', body: JSON.stringify({ topic: t.topic, title, message, click, priority, tags }), ...(keepalive ? { keepalive: true } : {}) });
    return r.ok;
  } catch { return false; }
}

const kstDay = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const kstMinute = (sec) => new Date(Number(sec) * 1000 + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

// 캐시 API가 없는 곳(Node, 로컬 미리보기)에서 쓰는 대신. Workers에서도 같은 격리 안에서는 거듭 보내지 않게 한다.
const sentHere = new Map();

/**
 * 대기 변경이 있으면 사장에게 알린다. 하루(한국 날짜) 한 번, 같은 대기 변경(적용 시각)마다 한 번.
 * store: core/chain.mjs readStore 결과. origin: 가게 웹앱을 열 주소(미러). cache: Cloudflare 캐시 API(caches.default), 없으면 메모리.
 * 돌려주는 값: 'sent' | 'already' | 'none'(대기 없음) | 'no-topic' | 'failed'
 */
export async function alertPending(store, { origin, brand, cache = globalThis.caches?.default, now = Date.now(), fetchFn = fetch, pushTargets } = {}) {
  const sec = store.security;
  if (!sec?.pendingAt) return 'none';
  // 웹 푸시 받을 곳은 대기 변경이 있을 때만 읽는다(가게 페이지마다 체인을 더 읽지 않게). pushTargets: 배열이나 그것을 돌려주는 함수.
  let targets = [];
  try { targets = (typeof pushTargets === 'function' ? await pushTargets() : pushTargets) || []; } catch {}
  if (!ntfyTarget(store.menu.notify) && !targets.length) return 'no-topic';
  const base = (store.menu.mirror || origin || '').replace(/\/$/, '');
  const key = `${origin || base}/__zo/alert/${store.storeId}/${sec.pendingAt}/${kstDay(now)}`;
  if (sentHere.has(key)) return 'already';
  try { if (cache && await cache.match(key)) { sentHere.set(key, 1); return 'already'; } } catch {}
  sentHere.set(key, 1); // 같은 격리 안에서 동시에 온 요청이 거듭 보내지 않게 먼저 표시한다. 실패하면 지운다.
  const what = sec.changed?.length ? sec.changed.join(', ') : '보안 칸';
  const title = `${brand?.name ? `${brand.name} ` : ''}보안 알림`;
  const message = `${store.menu.seller?.name || `가게 ${store.storeId}`}: ${what} 변경이 ${kstMinute(sec.pendingAt)}에 적용됩니다. 직접 바꾼 것이 아니면 눌러서 취소하세요.`;
  const click = `${base}/store#pending`;
  const [a, b] = await Promise.all([
    ntfyPublish(store.menu.notify, { title, message, click, priority: 5, tags: ['warning'] }, fetchFn),
    sendPushAll(targets, { kind: 'security' }, { sub: origin || base, fetchFn }),
  ]);
  if (!(a || b)) { sentHere.delete(key); return 'failed'; }
  // 보낸 뒤에만 "보냄"을 남긴다. 실패를 보냄으로 남기면 그날은 다시 알리지 않는다(작업기록 3.98).
  try { if (cache) await cache.put(key, new Response('1', { headers: { 'cache-control': 'public, max-age=90000' } })); } catch {}
  return 'sent';
}

/** 새 주문 알림(주문 페이지가 보낸다). 주문 번호만 보낸다. 내용은 체인에 봉인돼 있다. brand는 미러의 brand.json. */
export function notifyNewOrder(notify, orderId, storeOrigin, fetchFn = fetch, brand) {
  return ntfyPublish(notify, { title: brand?.name || '새 주문', message: `새 주문 #${orderId}`, click: `${storeOrigin}/store`, priority: 4, tags: ['bell'] }, fetchFn, { keepalive: true });
}

/** 가게 금고 잔액 부족 웹 푸시(작업기록 3.69). 종류만 보낸다. 문구와 여는 주소는 서비스 워커가 정한다. */
export function pushVaultLow(targets, storeOrigin, fetchFn = fetch) {
  return sendPushAll(targets, { kind: 'vault' }, { sub: storeOrigin, fetchFn });
}

/** 가게 금고가 "적다"의 기준(wei): 주문 약 30건분(주문 1건 약 0.00001 ETH, 작업기록 3.32 실측, 추정). */
export const VAULT_LOW_WEI = 300_000_000_000_000n;

/** 새 주문 웹 푸시(미러 함수가 /notify에서 보낸다). 주문 번호만 보낸다. */
export function pushNewOrder(targets, orderId, storeOrigin, brand, fetchFn = fetch) {
  return sendPushAll(targets, { kind: 'order', orderId: Number(orderId) }, { sub: storeOrigin, fetchFn });
}
