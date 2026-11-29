// 대화 안 카드(MCP Apps, 작업기록 3.33). Claude·ChatGPT 같은 대화창이 MCP 도구 결과 옆에 iframe으로 그린다.
// - 메뉴 카드(get_menu): 사진·가격·옵션을 보고 담은 뒤 "주문하기"를 누르면 주문 페이지(확인·승인 화면)를 연다.
// - 주문 카드(prepare_order): 담은 메뉴, 직주문 총액과 다른 채널 비교, "주문 페이지에서 승인" 버튼.
// 원칙: 카드에서는 결제하지 않는다. 대화 안 화면에서의 구매는 지원되지 않고(support.claude.com 13454812, 작업기록 3.25),
//   서명은 패스키가 묶인 주문 페이지에서만 한다. 금액은 주문 페이지와 같은 코드(core/order.mjs)로 계산한다.
// 사진은 미러의 /photos/(해시)에서 받는다(도구가 미러 주소를 resourceDomains로 선언). 해시 대조는 주문 페이지가 한다.
import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { priceLines, compare, b64urlEncode, won } from '../../core/order.mjs';
import { optInputs, wireOptInputs } from './opts.js';

const root = document.getElementById('root');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (iso) => { const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso || ''); return m ? `${m[1]} ${m[2]}` : String(iso || ''); };
const SRC = { gemini: '제미나이가 읽은 손님 화면', receipt: '영수증', capture: '화면 캡처', posted: '가게 게시값', agent: '에이전트가 받은 값' };

const app = new App({ name: 'store-card', version: '0.1.0' }, {}, { autoResize: true });
let data = null;

function theme(ctx) {
  if (ctx?.theme) document.documentElement.dataset.theme = ctx.theme;
}

function photo(origin, item) {
  const h = String(item?.img || '').replace(/^sha256-/, '');
  return /^[0-9a-f]{64}$/.test(h) ? `<img class="ph" src="${esc(origin)}/photos/${h}" alt="${esc(item.name)}">` : '<div class="ph none"></div>';
}

async function open(url, done = '주문 페이지를 열었습니다. 그 화면에서 금액을 확인하고 지문·얼굴 인증으로 승인하세요.') {
  const out = document.getElementById('linkout');
  try {
    const r = await app.openLink({ url });
    if (r?.isError) throw new Error('denied');
    out.textContent = done;
  } catch {
    out.innerHTML = `링크를 열지 못했습니다. 이 주소를 직접 여세요: <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`;
  }
}

// 내 주문: 주문 페이지(앱 안 브라우저)를 닫은 뒤에도 주문 상태·QR로 돌아오는 길(3.33).
function footer(d) {
  return `<p><button class="ghost" id="me">내 주문</button></p>
    <p class="muted small">결제는 이 카드가 아니라 주문 페이지에서 합니다. 주문한 뒤 창을 닫았으면 "내 주문"에서 상태와 QR을 다시 볼 수 있습니다. 판매자: ${esc(d.store.menu.seller?.name)} · ${esc(d.brand || '')} 수수료 0%</p>
    <p id="linkout" class="small"></p>`;
}
function wireFooter(d) {
  document.getElementById('me').onclick = () => open(`${d.origin}/me`, '내 주문을 열었습니다.');
}

function menuCard(d) {
  const s = d.store;
  const cart = [];
  const groupsOf = (it) => (s.menu.optGroups || []).filter((g) => (it.opt || []).includes(g.id));
  const posted = s.menu.posted?.baemin || {};
  root.innerHTML = `
    <div class="head"><b>${esc(s.menu.seller?.name)}</b> <span class="muted">포장 직주문</span>
      ${s.active ? '' : '<div class="bad">가게가 지금 주문을 받지 않습니다.</div>'}</div>
    ${s.menu.items.map((it) => `
      <div class="item" data-id="${it.id}">
        ${photo(d.origin, it)}
        <div class="body"><div><b>${esc(it.name)}</b> <span class="num">${won(s.prices[it.id])}</span>${s.soldOut[it.id] ? ' <span class="pill bad">품절</span>' : ''}</div>
          ${it.desc ? `<div class="muted small">${esc(it.desc)}</div>` : ''}
          ${posted[it.id] ? `<div class="muted small">배민(가게가 적은 값, ${esc(posted[it.id].at)}): ${won(posted[it.id].price - (posted[it.id].pickupDiscount || 0))}</div>` : ''}
          ${groupsOf(it).map((g) => `<div class="opts">${optInputs(it.id, g, (o) => (s.optPrices[o.id] ? `+${won(s.optPrices[o.id])}` : ''))}</div>`).join('')}
          <button class="add" ${s.soldOut[it.id] || !s.active ? 'disabled' : ''}>담기</button></div>
      </div>`).join('')}
    <div class="cart"><div id="cartline" class="muted">담은 메뉴가 없습니다</div><button id="go" disabled>주문하기</button></div>
    ${footer(d)}`;
  wireOptInputs(root);
  const draw = () => {
    const p = priceLines(s, cart);
    document.getElementById('cartline').innerHTML = cart.length ? `${p.detail.map((x) => `${esc(x.name)}${x.optNames.length ? `(${esc(x.optNames.join(', '))})` : ''} × ${x.qty}`).join(', ')} · <b>${won(p.total)}</b>` : '담은 메뉴가 없습니다';
    document.getElementById('go').disabled = !cart.length || p.errors.length > 0;
  };
  root.querySelectorAll('.item').forEach((el) => {
    el.querySelector('.add').onclick = () => {
      cart.push({ itemId: Number(el.dataset.id), qty: 1, optIds: [...el.querySelectorAll('input:checked')].map((i) => Number(i.value)) });
      draw();
    };
  });
  document.getElementById('go').onclick = () => open(`${d.origin}/s/${d.storeId}/c#${b64urlEncode({ v: 1, lines: cart.map((l) => [l.itemId, l.qty, l.optIds]) })}`);
  wireFooter(d);
}

function orderCard(d) {
  const s = d.store;
  const p = priceLines(s, d.lines);
  const mismatch = p.total !== d.direct; // 서버 계산과 카드 계산이 다르면 알린다(같은 코드라 같아야 한다)
  const obs = d.observation;
  const v = d.comparison || compare(p.total, null);
  root.innerHTML = `
    <div class="head"><b>${esc(s.menu.seller?.name)}</b> <span class="muted">포장 주문 확인</span></div>
    <table>${p.detail.map((x) => `<tr><td>${photo(d.origin, s.menu.items.find((i) => i.id === x.itemId))}</td><td>${esc(x.name)}${x.optNames.length ? `<div class="muted small">${esc(x.optNames.join(', '))}</div>` : ''}</td><td class="num">× ${x.qty}</td><td class="num">${won(x.amount)}</td></tr>`).join('')}</table>
    ${p.errors.length ? `<div class="bad">${p.errors.map(esc).join('<br>')}</div>` : ''}
    <table class="cmp">
      <tr><td><b>직주문</b></td><td class="num big">${won(p.total)}</td><td class="muted small">체인 가격표, 코드 계산</td></tr>
      ${obs ? `<tr><td>${esc(obs.channel === 'baemin' ? '배달의민족' : obs.channel)}</td><td class="num">${won(obs.total)}</td><td class="muted small">${esc(SRC[obs.source] || obs.source)}${obs.observedAt ? `<br>${esc(when(obs.observedAt))}` : ''}<br>결제 수단 할인 반영 전</td></tr>`
    : '<tr><td>다른 채널</td><td class="num">모름</td><td class="muted small">비교할 가격이 없습니다</td></tr>'}
    </table>
    <p class="${v.verdict === 'direct' ? 'good' : v.verdict === 'mismatch' ? 'bad' : 'muted'}">${esc(v.message)}</p>
    ${mismatch ? '<div class="bad">카드의 계산과 도구의 계산이 다릅니다. 주문 페이지의 금액을 따르세요.</div>' : ''}
    <button id="go" ${p.errors.length || !s.active ? 'disabled' : ''}>주문 페이지에서 확인·승인</button>
    ${footer(d)}`;
  document.getElementById('go').onclick = () => open(d.confirmUrl);
  wireFooter(d);
}

function render(result) {
  const d = result?.structuredContent;
  if (!d || !d.store) { root.innerHTML = '<p class="muted">표시할 내용이 없습니다.</p>'; return; }
  data = d;
  if (d.kind === 'order') orderCard(d);
  else menuCard(d);
}

app.ontoolresult = (r) => render(r);
app.onhostcontextchanged = (ctx) => theme(ctx);
await app.connect();
theme(app.getHostContext());
if (!data) root.innerHTML = '<p class="muted">불러오는 중…</p>';
