// 가게 미러의 함수(Cloudflare Pages "_worker.js" 방식). 정적 파일은 그대로 내고 아래 경로만 처리한다. 상태를 저장하지 않는다.
// - GET  /s/(번호)/             : 가게 페이지(S1). 체인에서 읽어 서버가 HTML로 그리고, 주문 페이지 앱(order.js)이 그 위에서 이어 받는다(명세 5.1·7.2)
// - GET  /s/(번호)              : /s/(번호)/로 308
// - GET  /s/(번호)/sitemap.xml  : 가게별 sitemap(명세 7.3). 미러 전체 sitemap은 두지 않는다
// - GET  /s/(번호)/agent.txt    : 에이전트가 읽는 가게 글 판
// - POST /mcp                   : 원격 MCP(Claude·제미나이 커넥터 주소). 대화 안 카드(/card.html)를 MCP 자원으로 낸다
// - POST /notify                : 새 주문 웹 푸시(작업기록 3.62). 손님 주문 페이지가 주문 번호를 알리면 체인에서 확인하고 가게가 적은 받을 곳으로 보낸다
// - /s/*, /me, /me/*, /store*   : 주문 페이지·가게 웹앱(한 페이지 앱)으로 보냄
// 이 미러는 mirror.json의 stores(없으면 storeId)에 적은 가게만 다룬다(명세 7.2 가게별 미러). 둘 다 없으면 체인에서 "이 미러 주소를
// 처음 적은 가게"(StoreRegistry.storeByMirror)를 찾는다(작업기록 3.62). 다른 가게번호는 /s 경로든 /mcp든 404·오류다.
// 체인은 /mirror.json의 공개 RPC로 읽는다. 이름(검색 고유어)은 /brand.json에서 읽는다(명세 7.6, 빌드가 고른 이름 묶음을 복사).
// 코드에는 이름을 적지 않는다. 같은 코드를 다른 이름으로 띄워 시험한다(리허설, 작업기록 3.50).
import { makeReader } from '../core/chain.mjs';
import { makeMcpHandler, agentText, conditionsText } from '../core/agent.mjs';
import { conditionNotes, paymentChoices, servesStore, declaredMirror, resolveMirrorStores, withMirrorStores } from '../core/order.mjs';
import { renderStoreAppPage, storeSitemap } from '../site/render.mjs';
import { alertPending, pushNewOrder, pushVaultLow, VAULT_LOW_WEI } from '../core/alert.mjs';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, mcp-protocol-version, mcp-session-id', 'access-control-allow-methods': 'POST, OPTIONS' };
const RENDER_HEADER = 'x-mirror-render';
const HTML = 'text/html; charset=utf-8';

// 설정과 이름은 요청끼리 나눠 써도 되는 글 자료라 한 번만 읽는다. 체인 읽기(reader)는 요청마다 새로 만든다(chain.mjs의 batch 설명).
const loaded = {};
async function asset(request, env, p) {
  if (!loaded[p]) {
    const r = await env.ASSETS.fetch(new URL(p, request.url));
    if (!r.ok) throw new Error(`이 미러에 ${p}가 없습니다`);
    loaded[p] = await r.json();
  }
  return loaded[p];
}
async function ctx(request, env) {
  const [raw, brand] = await Promise.all([asset(request, env, '/mirror.json'), asset(request, env, '/brand.json')]);
  const origin = new URL(request.url).origin;
  const reader = makeReader(raw, { batch: true });
  // 설정에 가게번호가 없으면 체인에서 찾는다. 못 읽으면 storesUnknown으로 알린다: "다루지 않는 가게"(404)가 아니라
  // 잠시 뒤 다시 오라는 503을 낸다(RPC 장애로 검색엔진이 가게 페이지를 빼지 않게, 작업기록 3.98).
  let stores = [];
  let storesUnknown = false;
  try { stores = await resolveMirrorStores(raw, reader, origin, { negativeMs: 30_000 }); } catch { storesUnknown = true; }
  return { config: withMirrorStores(raw, stores), brand, reader, origin, storesUnknown };
}

/** 한국 시간 ISO 글("2026-11-28T12:00:00+09:00"). 렌더러가 글자만 잘라 쓴다. */
function kstIso(sec) {
  return new Date((Number(sec) + 9 * 3600) * 1000).toISOString().slice(0, 19) + '+09:00';
}

/** 체인에서 읽은 가게(core/chain.mjs readStore)를 렌더러가 받는 모양으로. */
function pageStore(raw, { config, origin, brand }, now) {
  return {
    ...raw,
    test: false,
    asOf: kstIso(now),
    chain: { chainId: config.chainId, registry: config.registry },
    payments: paymentChoices(raw).map(([, label]) => label),
    conditions: [...conditionsText(raw.params, brand), ...conditionNotes(raw.params)],
    links: { agentTxt: `${origin}/s/${raw.storeId}/agent.txt`, mcp: `${origin}/mcp` },
    // 보안 칸(작업기록 3.40): 이 주소가 가게가 적은 주소인가, 바뀔 예정인 칸이 있나
    declared: declaredMirror(raw.menu, origin),
    securityPending: raw.security?.pendingAt ? { at: kstIso(raw.security.pendingAt), changed: raw.security.changed } : null,
    pageHash: raw.pageHash || null,
  };
}

const notFound = (what) => new Response(
  `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="robots" content="noindex"><title>없는 주소</title><p>${what} 이 미러에는 가게 목록이 없습니다. 가게의 QR이나 링크로 들어오세요.</p></html>`,
  { status: 404, headers: { 'content-type': HTML } },
);

/** 체인 읽기가 실패했을 때: 없는 가게면 404, 그 밖(RPC 장애 등)이면 null(→ 503). */
async function missingStore(reader, id) {
  try { return !(await reader.storeExists(id)); } catch { return false; }
}

// 체인을 못 읽으면 503으로 잠시 뒤 다시 오라고 알린다(검색엔진은 503을 색인하지 않는다). 사람에게는 앱 껍데기를 그대로 준다.
// 앱은 브라우저에서 RPC를 직접 읽으므로 미러 함수 쪽 RPC만 막힌 경우에는 화면이 뜬다. 껍데기의 noindex는 빼고 낸다.
async function unavailable(request, env) {
  const shell = await env.ASSETS.fetch(new URL('/', request.url));
  const body = (await shell.text()).replace('<meta name="robots" content="noindex">', '');
  return new Response(body, { status: 503, headers: { 'content-type': HTML, 'retry-after': '120', 'cache-control': 'no-store' } });
}

const notServed = (sub) => (sub === 'agent.txt'
  ? new Response('이 미러가 다루지 않는 가게입니다', { status: 404 })
  : notFound('이 미러가 다루지 않는 가게입니다.'));

const chainDown = () => new Response('체인을 읽지 못했습니다. 잠시 뒤 다시 시도하세요.', { status: 503, headers: { 'retry-after': '120', 'cache-control': 'no-store' } });

/** 다루는 가게가 아닐 때: 체인을 못 읽어 모르는 것이면 503, 아니면 404. */
const notServedOr503 = (c, request, env, sub) => (!c.storesUnknown ? notServed(sub)
  : sub === 'agent.txt' || sub === 'sitemap.xml' ? chainDown() : unavailable(request, env));

// 가게 감시 ①(작업기록 3.45): 가게 페이지·글 판을 그리며 대기 중인 보안 칸·암호화 키 변경을 보면, 지금 적용 중인 알림 칸으로
// 사장에게 하루 한 번 알린다(core/alert.mjs). 응답은 기다리지 않는다.
function watch(raw, origin, exec, brand, reader) {
  const p = alertPending(raw, { origin, brand, pushTargets: () => reader.pushTargets(raw.storeId) }).catch(() => {});
  if (exec?.waitUntil) exec.waitUntil(p);
  return p;
}

async function storeRoute(request, env, id, sub, exec) {
  const c = await ctx(request, env);
  if (!servesStore(c.config, id)) return notServedOr503(c, request, env, sub);
  try {
    if (sub === 'agent.txt') {
      const raw = await c.reader.readStore(id);
      watch(raw, c.origin, exec, c.brand, c.reader);
      return new Response(agentText(raw, c.origin, c.brand), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' } });
    }
    if (sub === 'sitemap.xml') {
      if (!(await c.reader.storeExists(id))) return notFound('없는 가게입니다.');
      // 체인에 메뉴를 바꾼 시각이 없어 lastmod는 넣지 않는다(틀린 lastmod보다 없는 편이 낫다).
      return new Response(storeSitemap({ baseUrl: c.origin }, { storeId: id }), { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', [RENDER_HEADER]: 'mirror' } });
    }
    const [raw, now] = await Promise.all([c.reader.readStore(id), c.reader.now()]);
    watch(raw, c.origin, exec, c.brand, c.reader);
    const html = renderStoreAppPage(c.brand, { baseUrl: c.origin, hostingOperator: c.config.hostingOperator, hideDocsLink: !!c.config.hideDocsLink }, pageStore(raw, c, now), { noindex: !!c.config.noindex });
    return new Response(html, { headers: { 'content-type': HTML, 'cache-control': 'public, max-age=60', [RENDER_HEADER]: 'mirror' } });
  } catch (e) {
    if (await missingStore(c.reader, id)) return sub === 'agent.txt' ? new Response('없는 가게입니다', { status: 404 }) : notFound('없는 가게입니다.');
    if (sub === 'agent.txt') return chainDown();
    return unavailable(request, env);
  }
}

// 새 주문 웹 푸시(작업기록 3.62). 아무나 부를 수 있으므로 체인에서 주문이 이 미러의 가게 것이고 아직 접수 전인지 확인하고,
// 같은 주문은 한 번만 보낸다(캐시 API, 같은 격리 안에서는 메모리). 받을 곳은 가게가 체인에 적은 것뿐이다.
const pushedHere = new Set();
async function notifyRoute(request, env, exec) {
  let orderId;
  try { orderId = Number((await request.json()).orderId); } catch {}
  if (!Number.isInteger(orderId) || orderId <= 0) return new Response('주문 번호가 필요합니다', { status: 400 });
  const c = await ctx(request, env);
  let o;
  try { o = await c.reader.readOrder(orderId); } catch { return new Response('체인을 읽지 못했습니다', { status: 503 }); }
  if (!servesStore(c.config, Number(o.storeId))) return c.storesUnknown ? new Response('체인을 읽지 못했습니다', { status: 503 }) : new Response('이 미러가 다루지 않는 가게입니다', { status: 404 });
  if (![1, 2].includes(Number(o.status))) return new Response('새 주문이 아닙니다', { status: 409 });
  const key = `${c.origin}/__zo/notify/${orderId}`;
  if (pushedHere.has(key)) return new Response(null, { status: 204 });
  const cache = globalThis.caches?.default;
  try { if (cache && await cache.match(key)) { pushedHere.add(key); return new Response(null, { status: 204 }); } } catch {}
  pushedHere.add(key);
  try { if (cache) await cache.put(key, new Response('1', { headers: { 'cache-control': 'public, max-age=86400' } })); } catch {}
  const p = c.reader.pushTargets(Number(o.storeId)).then(async (t) => {
    await pushNewOrder(t, orderId, c.origin, c.brand);
    // 가게 금고가 적으면 하루 한 번 알린다(작업기록 3.69). 비면 손님이 주문할 수 없다.
    const v = await c.reader.vaultOf(Number(o.storeId));
    if (v == null || v >= VAULT_LOW_WEI) return;
    const day = Math.floor(Date.now() / 86400000);
    const vk = `${c.origin}/__zo/vault/${Number(o.storeId)}/${day}`;
    try { if (cache && await cache.match(vk)) return; if (cache) await cache.put(vk, new Response('1', { headers: { 'cache-control': 'public, max-age=86400' } })); } catch {}
    await pushVaultLow(t, c.origin);
  }).catch(() => {});
  if (exec?.waitUntil) exec.waitUntil(p); else await p;
  return new Response(null, { status: 202 });
}

// 미러 첫 화면(/) 상태 글(리허설 #1, 작업기록 3.64): 앱은 스크립트로 그려져서 스크립트를 실행하지 않는 AI·도구에는 "불러오는 중"만 보였다.
// 서버가 상태를 글로 낸다: 배포 정상, 이 미러가 다루는 가게(체인), 가게 페이지·가게 웹앱 주소, 주문 페이지 빌드 해시. 색인하지 않는다.
async function homeRoute(request, env) {
  const c = await ctx(request, env);
  const ids = (c.config.stores || (c.config.storeId ? [c.config.storeId] : [])).map(Number).filter((n) => n > 0);
  let build = null;
  try { build = (await asset(request, env, '/page-build.json')).hash; } catch {}
  const name = c.brand?.name || '';
  let names = {};
  try { names = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, (await c.reader.readStore(id)).menu.seller?.name || '']))); } catch {}
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const status = ids.length
    ? `<p>상태: 배포 정상. 이 미러는 가게 ${ids.map((id) => `${id}${names[id] ? `(${esc(names[id])})` : ''}`).join(', ')}을 다룬다.</p><ul>${ids.map((id) => `<li>가게 페이지: <a href="${c.origin}/s/${id}/">${c.origin}/s/${id}/</a></li>`).join('')}</ul>`
    : c.storesUnknown
      ? '<p>상태: 배포 정상. 체인을 읽지 못해 이 미러에 연결된 가게를 확인하지 못했다. 잠시 뒤 다시 열어 본다.</p>'
      : '<p>상태: 배포 정상. 아직 이 미러에 연결된 가게가 없다. 가게 사장은 휴대폰으로 /store를 열어 등록한다.</p>';
  const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(name)} 가게 주문 페이지 미러</title><link rel="stylesheet" href="/style.css"><main class="card"><h1>${esc(name)} 가게 주문 페이지 미러</h1>
${status}<p>가게 웹앱(사장): <a href="${c.origin}/store">${c.origin}/store</a></p>${build ? `<p class="muted">주문 페이지 빌드 해시: <code>${esc(build)}</code></p>` : ''}
<p class="muted">손님은 가게의 QR이나 링크로 들어온다. <a href="/me">내 주문</a></p></main></html>`;
  return new Response(html, { headers: { 'content-type': HTML, 'cache-control': 'no-store', [RENDER_HEADER]: 'mirror' } });
}

// 화면(HTML)의 스크립트 정책(작업기록 3.98): 이 미러의 파일(/order.js·/store.js·/sw.js)만 실행한다. 가게가 쓴 글이 화면에 HTML로 끼어들어도
// 인라인 스크립트·on* 속성·javascript: 링크는 돌지 않는다. 페이지에 있는 인라인 <script>는 ld+json 자료뿐이라 막히지 않는다.
// 'wasm-unsafe-eval'은 주문 암호화(libsodium)의 WebAssembly용이고, 'unsafe-eval'은 이를 모르는 옛 브라우저(Safari 16 이전 등)가
// WebAssembly를 막지 않게 둔다. /card.html(대화 안 카드)은 인라인 스크립트를 쓰고 대화창이 따로 정책을 정하므로 빼낸다.
const CSP = "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; object-src 'none'; base-uri 'none'";
function withCsp(url, res) {
  if (url.pathname === '/card.html' || !res.body || res.headers.has('content-security-policy')) return res;
  if (!/^text\/html/i.test(res.headers.get('content-type') || '')) return res;
  const out = new Response(res.body, res);
  out.headers.set('content-security-policy', CSP);
  return out;
}

export default {
  async fetch(request, env, exec) {
    return withCsp(new URL(request.url), await route(request, env, exec));
  },
};

async function route(request, env, exec) {
  const url = new URL(request.url);
  if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return homeRoute(request, env);
  // 주문 페이지 껍데기 원본(/index.html)은 리다이렉트 없이 그대로 낸다. Pages는 /index.html을 /로 돌려보내는데(308),
  // /는 위의 미러 첫 화면이라 페이지 버전 다시 계산(손님 화면 확인 항목, verify-page, 손님 AI)이 다른 파일을 받게 된다(2026-12-01 리허설에서 발견).
  // _worker.js는 페이지 빌드 목록에 없어 이 줄을 더해도 가게가 체인에 약속한 페이지 버전은 그대로다.
  if (url.pathname === '/index.html' && (request.method === 'GET' || request.method === 'HEAD')) return env.ASSETS.fetch(new URL('/', url));
  if (url.pathname === '/notify') {
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
    return notifyRoute(request, env, exec);
  }
  // 원격 MCP. 비교 도구가 받는 다른 앱 가격(손님 관측값)은 응답 계산에만 쓰고 버린다. 요청 본문을 기록하지 않는다(작업기록 3.68).
  if (url.pathname === '/mcp') {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST', ...CORS } });
    const cardHtml = async () => { const r = await env.ASSETS.fetch(new URL('/card.html', request.url)); if (!r.ok) throw new Error('카드 파일이 없습니다'); return r.text(); };
    const out = await makeMcpHandler({ ...(await ctx(request, env)), cardHtml })(await request.json());
    if (!out) return new Response(null, { status: 202, headers: CORS });
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', ...CORS } });
  }
  const s = url.pathname.match(/^\/s\/(\d+)(\/(sitemap\.xml|agent\.txt)?)?$/);
  if (s && (request.method === 'GET' || request.method === 'HEAD')) {
    if (!s[2]) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 308);
    return storeRoute(request, env, Number(s[1]), s[3], exec);
  }
  const res = await env.ASSETS.fetch(request);
  if (res.status !== 404) return res;
  // 껍데기는 /와 /store로 받는다. Pages는 /index.html·/store.html을 확장자 없는 주소로 돌려보낸다(2차).
  const sp = url.pathname.match(/^\/s\/(\d+)\//);
  if (sp) {
    const c = await ctx(request, env);
    if (!servesStore(c.config, Number(sp[1]))) return notServedOr503(c, request, env);
  }
  if (/^\/(s\/|me$|me\/)/.test(url.pathname)) return env.ASSETS.fetch(new URL('/', url));
  if (/^\/store(\/|$)/.test(url.pathname)) return env.ASSETS.fetch(new URL('/store', url));
  return res;
}
