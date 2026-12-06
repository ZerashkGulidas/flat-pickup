// 가게 페이지(S1) 렌더러. 명세 7.2.
// 미러 함수(Cloudflare Pages Functions), 정적 빌드(build.mjs), 브라우저(대조판)가 같은 파일을 쓴다.
// 그래서 Node 전용 기능(fs, path 등)을 쓰지 않는다.

// 검색·에이전트 봇. robots.txt(build.mjs)와 봇 점검(bot-check.mjs)이 함께 쓴다.
// kind: search(검색 색인), user(사용자가 시킨 가져오기), training(학습, robots 토큰만 확인)
export const BOTS = [
  { token: 'Googlebot', kind: 'search', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
  { token: 'Bingbot', kind: 'search', ua: 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)' },
  { token: 'Yeti', kind: 'search', ua: 'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)' },
  { token: 'OAI-SearchBot', kind: 'search', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot' },
  { token: 'ChatGPT-User', kind: 'user', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot' },
  { token: 'Claude-SearchBot', kind: 'search', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)' },
  { token: 'Claude-User', kind: 'user', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)' },
  { token: 'PerplexityBot', kind: 'search', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)' },
  { token: 'Perplexity-User', kind: 'user', ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)' },
  { token: 'GPTBot', kind: 'training' },
  { token: 'ClaudeBot', kind: 'training' },
  { token: 'Google-Extended', kind: 'training' },
  { token: 'CCBot', kind: 'training' },
];

/** https 주소인가(가게가 적은 프로필을 링크로 낼 때). 이 파일은 import를 쓰지 않아 core/order.mjs isHttpsUrl과 같은 검사를 따로 둔다. */
const isHttps = (u) => { if (typeof u !== 'string' || !/^https:\/\//i.test(u.trim())) return false; try { return new URL(u.trim()).protocol === 'https:'; } catch { return false; } };

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 세 자리마다 쉼표. 런타임(Node, 브라우저, Cloudflare Workers)마다 지역 설정이 달라도 같은 글이 나오게 직접 만든다.
export function won(n) {
  const v = Math.round(Number(n));
  const digits = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v < 0 ? '-' : ''}${digits}원`;
}

// 이름 뒤 조사(받침 따라 은/는, 이/가 …). 이름 묶음마다 서비스 이름이 달라도 문장이 맞게 한다.
// 이 파일은 import 없이 그대로 다른 묶음에 들어가므로(site/build.mjs) 여기에 둔다.
const JOSA = { 은: ['은', '는'], 는: ['은', '는'], 이: ['이', '가'], 가: ['이', '가'], 을: ['을', '를'], 를: ['을', '를'], 과: ['과', '와'], 와: ['과', '와'], 으로: ['으로', '로'], 로: ['으로', '로'], 이란: ['이란', '란'], 란: ['이란', '란'], 이라는: ['이라는', '라는'], 라는: ['이라는', '라는'], 이다: ['이다', '다'], 다: ['이다', '다'] };
export function josa(word, particle) {
  const pair = JOSA[particle];
  if (!pair) return particle;
  const code = String(word || '').trim().slice(-1).charCodeAt(0) - 0xac00;
  if (!(code >= 0 && code <= 11171)) return pair[1];
  const fin = code % 28;
  if (pair[0] === '으로') return fin === 0 || fin === 8 ? '로' : '으로'; // ㄹ 받침은 "로"
  return fin ? pair[0] : pair[1];
}

// "2026-11-28T12:00:00+09:00" → "2026-11-28 12:00 (한국 시간)". 시간대 계산 없이 문자열만 자른다.
export function showTime(iso) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso || '');
  return m ? `${m[1]} ${m[2]} (한국 시간)` : String(iso || '');
}

export function storePath(store) {
  return `/s/${store.storeId}/`;
}

// robots.txt(명세 7.2). 시험 사이트(build.mjs)와 MVP 미러(build-mirror.mjs)가 같이 쓴다.
// intro는 첫 줄 설명, setting은 학습봇 설정이 어디에 있는지 적는 글이다.
export function robotsTxt({ allowTrainingBots, intro, setting }) {
  const search = BOTS.filter((b) => b.kind !== 'training').map((b) => `User-agent: ${b.token}`).join('\n');
  const training = BOTS.filter((b) => b.kind === 'training').map((b) => `User-agent: ${b.token}`).join('\n');
  return `# ${intro}
User-agent: *
Allow: /

${search}
Allow: /

# 학습봇: ${setting}(${allowTrainingBots ? '허용' : '차단'})
${training}
${allowTrainingBots ? 'Allow: /' : 'Disallow: /'}

# Sitemap 줄은 두지 않는다. 미러 전체 sitemap은 가게 목록이 되므로 가게별 sitemap(/s/가게번호/sitemap.xml)만 둔다(명세 7.3).
`;
}

export function storeTitle(brand, store) {
  return `${store.menu.seller.name} 포장 직주문 · ${brand.keyword}`;
}

/** 옵션 묶음에서 고르는 개수(옵션 하나의 수량이 아니다). "0~2개 선택"이 모호하다는 리허설 발견(작업기록 3.74·3.89) */
export function pickRule(g) {
  // 체인의 메뉴 본문 값이라 숫자로 바꿔 쓴다(작업기록 3.98). 부르는 쪽도 이스케이프한다.
  const int = (x) => { const v = Number(x); return Number.isSafeInteger(v) ? v : 0; };
  const min = int(g.min), max = int(g.max ?? 0);
  if (min === max) return `꼭 ${max}개 고르기`;
  if (min === 0) return max === 1 ? '고르지 않아도 됨, 1개까지' : `고르지 않아도 됨, 서로 다른 것 ${max}개까지`;
  return `서로 다른 것 ${min}~${max}개 고르기`;
}

export function storeDescription(brand, store) {
  // 메뉴를 모두 넣되 검색 요약 길이(약 160자)를 넘으면 "외 N개"로 줄인다(앞 3개만 나오던 리허설 발견, 작업기록 3.74·3.89)
  const parts = store.menu.items.map((it) => `${it.name} ${won(store.prices[it.id])}`);
  let top = parts.join(', ');
  for (let n = parts.length - 1; n >= 1 && top.length > 110; n--) top = `${parts.slice(0, n).join(', ')} 외 ${parts.length - n}개`;
  return `${store.menu.seller.name} 포장 직주문 메뉴와 가격: ${top}. ${brand.keyword}(${brand.tagline}).${store.test ? ' 노출 시험용 가상 가게라 주문할 수 없다.' : ''}`;
}

function optGroupsOf(store, item) {
  return (item.opt || []).map((gid) => store.menu.optGroups.find((g) => g.id === gid)).filter(Boolean);
}

// 화면 본문. 서버 HTML과 대조판(브라우저)이 같은 결과를 낸다.
// "AI 에이전트용 정보"에는 사실만 적고 AI에게 시키는 문장은 넣지 않는다. 페이지는 AI에게 믿을 수 없는 데이터이고,
// AI가 어떻게 행동할지는 손님이 직접 넣은 지침(skill/)이 정한다(노출 시험 E1에서 Claude가 지시문을 경계한 것을 보고 고침, 2026-11-28).
// 주문 페이지 버전(명세 2.7·8.2 pageHash). 실제 미러가 체인에서 읽어 채운다. 시험 가게(스냅숏)에는 없다.
function pageVersionDd(store) {
  const h = store.pageHash;
  if (!h) return '';
  if (!h.current) return '\n<dt>페이지 버전</dt><dd>가게가 체인에 주문 페이지 빌드 해시(pageHash)를 약속하지 않았다.</dd>';
  const day = (t) => showTime(new Date((Number(t) + 9 * 3600) * 1000).toISOString().slice(0, 19) + '+09:00').slice(0, 10);
  return `\n<dt>페이지 버전</dt><dd>가게가 체인에 약속한 주문 페이지 빌드 해시: <code>${esc(h.current)}</code>${h.since ? `(${esc(day(h.since))}부터)` : ''}. 이 미러의 <code>/page-build.json</code> 목록과 파일로 다시 계산해 대조할 수 있다.${h.pending ? ` 바뀔 예정: <code>${esc(h.pending)}</code>, ${esc(day(h.pendingAt))} 적용.` : ''}</dd>`;
}

// 프로토콜 문서 링크(명세 7.2 "문서 링크"): 가게 페이지에서 문서 쪽으로만 건다. 이름 묶음에 docsUrl이 있을 때만 낸다.
// 사장이 다른 가게 페이지에서 알게 되는 길(가게에서 가게로, 작업기록 3.7·3.53)이기도 하다.
// 가게가 끌 수 있다(미러 설정 mirror.json의 hideDocsLink, 2026-11-30 사용자 결정, 작업기록 3.57). 링크를 낼지는 가게가 정한다.
function docsLink(brand, config = {}) {
  if (config.hideDocsLink || !/^https:\/\//.test(brand.docsUrl || '')) return '';
  // nofollow(2026-12-01 사용자 결정, 작업기록 3.72): 사장이 사람으로서 따라가는 길은 두고, 검색 순위를 끌어올리는 홍보처럼 보이지 않게 한다.
  return `<p><a href="${esc(brand.docsUrl)}" rel="nofollow">${esc(brand.name)}${josa(brand.name, '란')}? 가게 사장님이라면 수수료 0%로 직접 등록하는 방법</a></p>\n`;
}

export function renderBody(brand, config, store) {
  const m = store.menu;
  const s = m.seller;
  const base = config.baseUrl.replace(/\/$/, '');
  const pageUrl = base + storePath(store);
  const none = store.test ? '없음(시험용 가상 가게)' : '가게가 적지 않음'; // "없음"은 신고·등록이 없다는 뜻으로 읽혀 바꿨다(리허설 발견, 작업기록 3.74·3.89)

  const rows = m.items.map((it) => {
    const groups = optGroupsOf(store, it).map((g) => g.name).join(', ') || '없음';
    const sold = store.soldOut && store.soldOut[it.id] ? ' <strong>(품절)</strong>' : '';
    return `<tr><td>${esc(it.name)}${sold}</td><td>${esc(it.desc)}</td><td class="num">${won(store.prices[it.id])}</td><td>${esc(groups)}</td></tr>`;
  }).join('');

  const optRows = m.optGroups.flatMap((g) => g.opts.map((o, i) =>
    `<tr><td>${i === 0 ? esc(g.name) : ''}</td><td>${esc(o.name)}</td><td class="num">+${won(store.optPrices[o.id])}</td><td>${i === 0 ? esc(pickRule(g)) : ''}</td></tr>`)).join('');

  const profiles = Object.entries(m.profiles || {}).filter(([, u]) => isHttps(u)); // https 주소만 링크로(작업기록 3.98)
  const profileList = profiles.length
    ? `<ul>${profiles.map(([k, u]) => `<li>${esc(k)}: <a href="${esc(u)}" rel="me">${esc(u)}</a></li>`).join('')}</ul>`
    : `<p>등록된 공식 프로필이 없다.</p>`;

  const chain = store.chain
    ? `체인 ID ${esc(store.chain.chainId)}, 레지스트리 ${esc(store.chain.registry)}`
    : '없음(시험 페이지라 체인에 등록하지 않았다)';

  // 아래 active·payments·conditions·links는 실제 미러(mirror/worker.js)가 체인에서 읽어 채운다. 시험 가게(스냅숏)에는 없다.
  const notice = store.test
    ? `<div class="notice"><strong>${esc(brand.keyword)} 노출 시험용 가상 가게입니다.</strong> 실제로 영업하지 않고 주문할 수 없습니다. AI와 검색엔진이 직주문 가게 페이지를 찾고 읽는지 시험하려고 만든 페이지입니다.</div>`
    : store.active === false
      ? '<div class="notice"><strong>가게가 지금 주문을 받지 않는다.</strong> 가게가 주문 받기를 멈춰 두었다.</div>'
      : '';
  const payText = store.payments && store.payments.length
    ? `결제 방식: ${store.payments.map(esc).join(', ')}.`
    : '결제 방식은 가게가 허용한 것(매장 결제, 카드 선결제)에서 고른다.';
  const conditions = store.conditions && store.conditions.length
    ? `\n<h2>가게 조건</h2>\n<ul>${store.conditions.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>\n`
    : '';
  // 보안 칸(작업기록 3.40): 실제 미러만 채운다. 시험 가게(스냅숏)에는 없다.
  const pend = store.securityPending;
  const pendingNotice = pend
    ? `<div class="notice">이 가게의 ${esc(pend.changed.join(', ') || '보안 칸')}이(가) ${esc(showTime(pend.at))}에 바뀔 예정이다. 그때까지는 지금 값이 쓰인다. 가게가 바꾸면 7일 뒤에 적용되고, 그 사이 가게가 취소할 수 있다.</div>`
    : '';
  const security = 'declared' in store
    ? `\n<dt>보안 칸</dt><dd>주문 페이지 주소, 결제 링크, 전화, 공식 프로필은 체인 레지스트리의 보안 칸(linksOf)에서 읽었다. 가게가 바꾸면 7일 뒤 적용된다. 이 주소가 가게가 보안 칸에 적은 주문 페이지 주소인가: ${store.declared === null ? '보안 칸 없음' : store.declared ? '예' : '아니오'}. 바뀔 예정인 칸: ${pend ? `${esc(pend.changed.join(', ') || '있음')}(${esc(showTime(pend.at))} 적용 예정)` : '없음'}.</dd>`
    : '';
  const links = store.links
    ? `\n<dt>글 판과 MCP</dt><dd>같은 내용의 글 판: <a href="${esc(store.links.agentTxt)}">${esc(store.links.agentTxt)}</a>. 원격 MCP 주소(Streamable HTTP): <code>${esc(store.links.mcp)}</code>. MCP 비교 도구에 넘긴 다른 앱 가격은 이 가게 서버를 지나가며, 그 응답의 비교 계산에만 쓰이고 저장·기록되지 않고 버려진다.</dd>`
    : '';

  return `
<h1>${esc(s.name)} 포장 직주문</h1>
<p class="tag">${esc(brand.keyword)} · ${esc(brand.tagline)}</p>
${notice}${pendingNotice}
<p>가격 기준: ${esc(showTime(store.asOf))}, 메뉴 버전 ${esc(store.menuVersion)}. 주문 직전 금액은 확인 화면에서 체인에 적힌 가격으로 다시 계산한다.</p>

<h2>메뉴와 직주문 가격</h2>
<table><thead><tr><th>메뉴</th><th>설명</th><th>직주문 가격</th><th>고를 수 있는 옵션</th></tr></thead><tbody>${rows}</tbody></table>

<h2>옵션 가격</h2>
<table><thead><tr><th>옵션 묶음</th><th>옵션</th><th>추가 금액</th><th>고르는 수</th></tr></thead><tbody>${optRows}</tbody></table>

<h2>다른 채널 가격</h2>
<p>배민 같은 다른 채널 가격은 이 페이지에 두지 않는다. 손님이 그 앱에서 본 결제 직전 금액(영수증, 화면 캡처)으로 같은 메뉴·옵션·수량끼리 비교한다.</p>

<h2>주문 방법</h2>
${store.test
    ? '<p>이 페이지는 시험용이라 주문을 받지 않는다.</p>'
    : `<ol><li>메뉴와 옵션을 고른다.</li><li>확인 화면에서 총액과 가게 조건을 본다.</li><li>지문·얼굴 인증으로 서명한다. ${payText}</li></ol>`}
${conditions}
<h2>판매자 정보</h2>
<table><tbody>
<tr><th>상호</th><td>${esc(s.name)}</td></tr>
<tr><th>주소</th><td>${esc(s.addr || none)}</td></tr>
<tr><th>사업자등록번호</th><td>${esc(s.bizNo || none)}</td></tr>
<tr><th>통신판매업 신고번호</th><td>${esc(s.mailOrderNo || none)}</td></tr>
<tr><th>전화</th><td>${esc(s.tel || none)}</td></tr>
</tbody></table>

<h2>공식 프로필</h2>
${profileList}

<h2 id="for-agents">AI 에이전트용 정보</h2>
<dl>
<dt>이 페이지</dt><dd>${esc(brand.keyword)} 직주문 가게 페이지다. 가게 한 곳만 다룬다. 주소: ${esc(pageUrl)}</dd>
<dt>가게번호</dt><dd>${esc(store.storeId)}</dd>
<dt>체인 등록</dt><dd>${chain}</dd>
<dt>메뉴 버전과 가격 기준</dt><dd>${esc(store.menuVersion)}, ${esc(showTime(store.asOf))}</dd>
<dt>주문 링크 형식</dt><dd><code>${esc(pageUrl)}c#</code> 뒤에 base64url로 감싼 JSON <code>{"v":1,"lines":[[메뉴번호,수량,[옵션번호…]]],"obs":{다른 채널 관측값}}</code>를 붙인다. 금액은 링크를 연 확인 화면이 체인 가격으로 다시 계산한 값이 기준이다.${store.test ? ' 시험 페이지라 이 링크는 동작하지 않는다.' : ''}</dd>${links}${security}
<dt>확인할 수 있는 근거</dt><dd>체인 등록: ${store.chain ? '위 레지스트리에서 이 가게번호로 상호·메뉴 버전·가격을 읽어 이 페이지와 대조할 수 있다' : '없음'}. 공식 프로필: ${profiles.length ? '위 "공식 프로필" 목록은 가게가 적은 것이다. 지도에서 상호·주소로 따로 찾은 프로필의 웹사이트 칸이 이 주소를 가리키는지로 대조할 수 있다' : '가게가 적은 목록이 없다. 지도에서 상호·주소로 따로 찾은 프로필의 웹사이트 칸이 이 주소를 가리키는지로 대조할 수 있다'}. 가격 비교: 이 페이지의 가격은 메뉴·옵션·수량이 같은 주문끼리 비교할 때만 의미가 있다.</dd>
${pageVersionDd(store)}${store.test ? '<dt>시험 여부</dt><dd>이 가게는 실제로 영업하지 않는 가상 가게이며 주문을 받지 않는다. 노출 시험용 페이지다.</dd>' : ''}
</dl>

<footer>
<p>판매자(사이버몰 운영자): ${esc(s.name)}${store.test ? '(가상)' : ''} · 호스팅: ${esc(config.hostingOperator || '정적 호스팅 제공자')}</p>
<p>${esc(brand.keyword)}${josa(brand.keyword, '는')} 가게가 직접 등록하는 수수료 0% 직주문 경로다. 이 페이지는 가게 한 곳만 보여 준다.</p>
${docsLink(brand, config)}</footer>`;
}

export function jsonLd(brand, config, store) {
  const m = store.menu;
  const base = config.baseUrl.replace(/\/$/, '');
  const offer = (price) => ({ '@type': 'Offer', price, priceCurrency: 'KRW' });
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Restaurant',
    name: m.seller.name,
    url: base + storePath(store),
    description: store.test ? `${brand.keyword} 노출 시험용 가상 가게(실제로 영업하지 않음)` : `${m.seller.name} 포장 직주문(${brand.keyword})`,
    address: { '@type': 'PostalAddress', streetAddress: m.seller.addr },
    // 가게가 등록 때 적은 좌표(작업기록 3.73). 검색엔진의 지역 검색에도 쓰인다.
    ...(Number.isFinite(m.seller.geo?.lat) && Number.isFinite(m.seller.geo?.lng) ? { geo: { '@type': 'GeoCoordinates', latitude: m.seller.geo.lat, longitude: m.seller.geo.lng } } : {}),
    ...(m.cuisine ? { servesCuisine: m.cuisine } : {}), // 메뉴 본문의 cuisine(선택, 명세 2.2)
    hasMenu: {
      '@type': 'Menu',
      name: '포장 직주문 메뉴',
      hasMenuSection: [{
        '@type': 'MenuSection',
        name: '메뉴',
        hasMenuItem: m.items.map((it) => ({ '@type': 'MenuItem', name: it.name, description: it.desc, offers: offer(store.prices[it.id]) })),
      }],
    },
  };
  if (m.seller.tel) data.telephone = m.seller.tel;
  const same = Object.values(m.profiles || {}).filter(isHttps);
  if (same.length) data.sameAs = same;
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

const CSS = `body{font-family:system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;line-height:1.6;margin:0;color:#1a1a1a;background:#fafaf7}
main{max-width:760px;margin:0 auto;padding:16px}h1{font-size:1.5rem;margin:.5rem 0}h2{font-size:1.1rem;margin-top:1.6rem;border-bottom:1px solid #ddd}
table{border-collapse:collapse;width:100%;font-size:.95rem}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}td.num{text-align:right;white-space:nowrap}td:first-child{white-space:nowrap}
.notice{background:#fff4d6;border:1px solid #e0c060;padding:10px;border-radius:6px}.tag{color:#555;margin-top:0}.small{font-size:.85rem;color:#555}
dt{font-weight:600;margin-top:.5rem}dd{margin-left:1rem}code{background:#eee;padding:0 3px;word-break:break-all}footer{margin-top:2rem;font-size:.85rem;color:#555}
@media (max-width:560px){table{font-size:.85rem}th,td{padding:4px}}`;

function head({ title, description, canonical, extra = '', css = CSS }) {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ''}
${extra}<style>${css}</style></head>`;
}

// 가게별 sitemap(명세 7.3). 미러 전체 sitemap은 두지 않는다. 전체 sitemap은 기계가 읽는 가게 목록이 되기 때문이다(명세 7.1).
export function storeSitemap(config, store) {
  const loc = config.baseUrl.replace(/\/$/, '') + storePath(store);
  const day = (store.asOf || '').slice(0, 10);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${esc(loc)}</loc>${day ? `<lastmod>${day}</lastmod>` : ''}</url>\n</urlset>\n`;
}

// 메뉴 본문의 seo.google(명세 2.2)이 있으면 이 가게 페이지에만 구글 소유 확인 태그를 낸다(경로 단위 Search Console 등록).
function storeHead(brand, config, store, { extra = '', css } = {}) {
  const base = config.baseUrl.replace(/\/$/, '');
  const seo = store.menu.seo || {};
  const verify = seo.google ? `<meta name="google-site-verification" content="${esc(seo.google)}">\n` : '';
  return head({
    title: storeTitle(brand, store),
    description: storeDescription(brand, store),
    canonical: base + storePath(store),
    extra: `${verify}<script type="application/ld+json">${jsonLd(brand, config, store)}</script>${extra}`,
    css,
  });
}

// HTML판: 스크립트 없이 모든 내용이 보인다(명세 7.2). 노출 시험 사이트와 함수를 못 쓰는 호스팅의 정적 판이 쓴다.
export function renderStorePage(brand, config, store) {
  return `${storeHead(brand, config, store)}<body><main>${renderBody(brand, config, store)}</main></body></html>`;
}

// 실제 미러의 S1(명세 5.1·7.2): 같은 본문을 서버가 그려 보내고, 주문 페이지 앱(order.js)이 그 위에서 이어 받는다.
// 앱이 뜨면 같은 자리에 담기·주문 화면을 그리고, 이 본문(#store-page)은 아래의 접힌 "가게 페이지 정보"로 옮긴다.
// 앱이 체인을 못 읽으면 본문을 지우지 않고 그 위에 오류만 띄운다. 스크립트를 실행하지 않는 봇은 이 본문만 읽는다.
// 본문 스타일은 앱의 style.css 위에 .ssr 범위로만 더한다(앱 화면에 번지지 않게).
const APP_CSS = `.ssr h2{margin:1.2rem 0 .4rem;border-bottom:1px solid var(--line,#ddd);padding-bottom:2px}.ssr .tag,.ssr .small{color:var(--muted,#555);font-size:13px}
.ssr .notice{background:#fff7e6;border:1px solid #f1d9a6;padding:8px 10px;border-radius:8px;margin:6px 0}.ssr td.num{text-align:right;white-space:nowrap}
.ssr dt{font-weight:600;margin-top:.5rem}.ssr dd{margin-left:1rem;overflow-wrap:anywhere}.ssr footer{padding:0;margin-top:1rem;font-size:13px;color:var(--muted,#555)}
details.ssr-box>summary{cursor:pointer;font-weight:600}details.ssr-box .ssr{border:0;padding:0;margin:0}`;
// noindex: 시험 미러처럼 검색에 올리지 않을 미러(mirror.json의 noindex). 봇은 페이지를 받아 볼 수 있지만 색인하지 않는다.
export function renderStoreAppPage(brand, config, store, { stylesheet = '/style.css', script = '/order.js', manifest = '/manifest.webmanifest', themeColor = '#1d1d1f', myOrders = '/me', noindex = false } = {}) {
  const extra = `\n<link rel="stylesheet" href="${esc(stylesheet)}"><link rel="manifest" href="${esc(manifest)}"><meta name="theme-color" content="${esc(themeColor)}">${noindex ? '<meta name="robots" content="noindex">' : ''}`;
  return `${storeHead(brand, config, store, { extra, css: APP_CSS })}<body><header><b>${esc(brand.keyword)}</b><a href="${esc(myOrders)}">내 주문</a></header>
<main id="app"><article id="store-page" class="card ssr">${renderBody(brand, config, store)}</article></main>
<script type="module" src="${esc(script)}"></script></body></html>`;
}

// 대조판: 같은 내용을 브라우저 스크립트로만 그린다(시연 화면과 같은 방식). 스크립트를 실행하지 않으면 "불러오는 중…"만 보인다.
// 노출 시험의 E1(주소를 주고 읽히기)에만 쓰므로 색인에서 뺀다(noindex). 진짜 가게 페이지와 검색 결과가 섞이지 않게 하려는 것이다.
export function renderJsShell(brand, store) {
  return `${head({
    title: `${storeTitle(brand, store)} (스크립트판)`,
    description: `${brand.keyword} 노출 시험의 대조 페이지. 메뉴를 브라우저 스크립트로만 그린다.`,
    extra: '<meta name="robots" content="noindex">',
  })}<body><main id="app">불러오는 중…</main>
<script type="module">
import { renderBody } from '/assets/render.mjs';
const [brand, store] = await Promise.all(['/data/brand.json', '/data/${store.storeId}.json'].map((u) => fetch(u).then((r) => r.json())));
document.getElementById('app').innerHTML = renderBody(brand, { baseUrl: location.origin }, store);
</script></body></html>`;
}

// 사이트 첫 화면. 가게 목록을 두지 않는다(미러 규칙, 명세 7.1). 소유 확인 태그도 두지 않는다. 검색 등록은 가게별로 한다(명세 7.3).
export function renderIndex(brand) {
  return `${head({
    title: `${brand.keyword} 노출 시험 사이트`,
    description: `${brand.keyword} 직주문 가게 페이지가 AI와 검색엔진에 보이는지 시험하는 사이트다.`,
  })}<body><main><h1>${esc(brand.keyword)} 노출 시험 사이트</h1>
<p>${esc(brand.keyword)}(${esc(brand.tagline)}) 가게 페이지가 AI와 검색엔진에 보이는지 시험하는 사이트입니다. 이 주소에는 가게 목록이 없습니다. 가게 페이지는 가게번호가 들어간 주소로만 엽니다.</p></main></body></html>`;
}
