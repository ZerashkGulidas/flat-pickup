// 손님 주문 페이지(명세 5.1). S1 가게, S2 비교·확인, S3 서명, S4 주문 상태, S5 내 주문.
// 금액은 core/order.mjs가 체인 가격표로 계산한다. 링크(# 뒤)의 내용은 믿지 않고 다시 검사한다.
import QRCode from 'qrcode';
import { keccak256, toHex, encodeFunctionData } from 'viem';
import {
  priceLines, encodeContent, orderHash, compare, checkSameOrder, conditionNotes, randomHex,
  b64urlEncode, b64urlDecode, STATUS, PAYMENT, paymentChoices, servesStore, mirrorStores, isHttpsUrl,
} from '../../core/order.mjs';
import { seal } from '../../core/seal.mjs';
import { escrowAbi } from '../../core/abi.mjs';
import { walletStore, connect, deliveryCode, readFactoryAddressWith, checkWallet } from './wallet.js';
import { $, esc, won, kst, left, hm, loadConfig, hydratePhotos, photoTag, sellerFooter, busy, showErr } from './ui.js';
import { optInputs, wireOptInputs } from './opts.js';
import { mountAiPanel } from './ai-links.js';
import { moveInPage, moveOutPage, moveOutMissing } from './move.js';
import { notifyNewOrder } from '../../core/alert.mjs';
import { moneyLine, trustCard, fillTrust } from './trust.js';
import { mountBackup, needsBackup } from './backup.js';
import { fundPage } from './fund.js';

const app = $('#app');
let BRAND = {}; // 미러의 brand.json(loadConfig가 읽는다)
const wallets = walletStore('customer', { rpName: () => BRAND.name });
// 이 기기에 남기는 내 주문 기록(주문 번호 → 담은 메뉴·금액·주문 순번). 체인에 없는 것만 적는다.
// 주문 번호는 에스크로마다 1부터라, 같은 미러 주소에 새 버전 컨트랙트판이 올라오면 옛 기록과 번호가 겹친다(작업기록 3.100).
// 그래서 에스크로 주소를 함께 적고, 읽을 때 에스크로와 가게번호가 체인의 그 주문과 맞는 기록만 쓴다(앞 판 기록은 에스크로가 없다).
const LOCAL_ORDERS = 'zo.orders.v1';
const allLocalOrders = () => { try { return JSON.parse(localStorage.getItem(LOCAL_ORDERS)) || {}; } catch { return {}; } };
const saveLocalOrder = (config, o) => { const all = allLocalOrders(); all[o.orderId] = { ...o, escrow: config.escrow }; localStorage.setItem(LOCAL_ORDERS, JSON.stringify(all)); };
/** 체인의 주문 o(readOrder 결과)에 맞는 이 기기 기록. 없거나 다른 배포·다른 가게의 기록이면 null. */
function localOrderFor(config, o, all = allLocalOrders()) {
  const l = all[Number(o.orderId)];
  if (!l || Number(l.storeId) !== Number(o.storeId)) return null;
  if (l.escrow && String(l.escrow).toLowerCase() !== String(config.escrow).toLowerCase()) return null;
  return l;
}

// 보안 칸 변경 예정(작업기록 3.40). 결제 링크·주소·전화가 바뀔 예정이면 S1·S2 위에 알린다. 적용 전까지는 지금 값을 쓴다.
const pendingNote = (store) => (store.security?.pendingAt
  ? `<div class="card note">이 가게의 ${esc(store.security.changed.join(', ') || '보안 칸')}이(가) ${kst(store.security.pendingAt)}에 바뀔 예정입니다. 그때까지는 지금 값이 쓰입니다. 가게가 직접 바꾼 것인지 궁금하면 매장에 물어보세요.</div>`
  : '');

// S1은 미러 함수가 그린 가게 본문(#store-page, site/render.mjs)을 품고 온다(명세 5.1·7.2). 체인을 못 읽어도 그 본문은 지우지 않는다.
const serverPage = () => document.getElementById('store-page');
function showError(e) {
  const card = `<div class="card bad">${esc(e.shortMessage || e.message)}</div>`;
  if (serverPage()) app.insertAdjacentHTML('afterbegin', card);
  else app.innerHTML = card;
}

async function route() {
  let loaded;
  try { loaded = await loadConfig(); } catch (e) { return showError(e); }
  const { config, reader } = loaded;
  BRAND = loaded.brand || {};
  await checkWallet(wallets, reader, config); // 옛 배포의 계정 주소가 남아 있으면 지운다(작업기록 3.100)
  const p = location.pathname.split('/').filter(Boolean);
  try {
    // 미러는 자기 가게번호만 다룬다(명세 7.2). 미러 함수도 막지만, 함수 없는 정적 미러를 위해 여기서도 막는다.
    if (p[0] === 's' && p[1] && !servesStore(config, Number(p[1]))) {
      app.innerHTML = '<div class="card"><h1>이 미러가 다루지 않는 가게입니다</h1><p>가게의 QR이나 영수증의 주소로 들어오세요.</p></div>';
      return;
    }
    if (p[0] === 's' && p[1] && !p[2]) return await storePage(config, reader, Number(p[1]));
    if (p[0] === 's' && p[2] === 'c') return await confirmPage(config, reader, Number(p[1]));
    if (p[0] === 's' && p[2] === 'o' && p[3]) return await statusPage(config, reader, Number(p[1]), Number(p[3]));
    if (p[0] === 's' && p[2] === 'fund') return await fundPage(app, { config, reader, storeId: Number(p[1]) });
    // 계정 옮기기(작업기록 3.71): 옮겨 오는 중인 지갑은 옮기기 화면으로
    if (wallets.load()?.pendingMove && !(p[0] === 'me' && p[1] === 'move-in')) return location.replace('/me/move-in');
    if (p[0] === 'me' && p[1] === 'move-in') return moveInPage(app, { wallets, label: `${BRAND.name || location.hostname} 손님`, reader, config, onDone: () => location.replace('/me') });
    if (p[0] === 'me' && p[1] === 'move-out') return await moveOutCustomer(config, reader);
    if (p[0] === 'me' && p[1] === 'backup') return await customerBackup(config, reader);
    if (p[0] === 'me') return await myOrders(config, reader);
    const mine = mirrorStores(config);
    if (mine.length === 1) return location.replace(`/s/${mine[0]}/`);
    app.innerHTML = `<div class="card"><h1>${esc(BRAND.name || '')} 주문 페이지</h1><p>가게의 QR이나 링크로 들어오세요.</p><a href="/me">내 주문</a></div>`;
  } catch (e) {
    showError(e);
  }
}

// ---------- S1 가게 ----------
/** 장바구니 줄 [itemId, qty, optIds]를 같은 메뉴·옵션끼리 합친다. */
const lineKey = (l) => `${Number(l.itemId)}:${[...l.optIds].map(Number).sort((a, b) => a - b).join(',')}`;
function addLine(cart, line) {
  const k = lineKey(line);
  const same = cart.find((l) => lineKey(l) === k);
  if (same) same.qty += line.qty;
  else cart.push({ ...line, optIds: [...line.optIds] });
}
const cartFragment = (cart) => b64urlEncode({ v: 1, lines: cart.map((l) => [l.itemId, l.qty, l.optIds]) });

async function storePage(config, reader, storeId) {
  const store = await reader.readStore(storeId);
  const ssr = serverPage();
  ssr?.remove();
  // 확인 화면에서 "메뉴 고치기"로 돌아오면 #(장바구니)가 붙어 온다. 담은 것을 되살린다(작업기록 3.67).
  const cart = [];
  try { (parseFragment()?.lines || []).forEach((l) => addLine(cart, l)); } catch {}
  const groupsOf = (item) => (store.menu.optGroups || []).filter((g) => (item.opt || []).includes(g.id));
  app.innerHTML = `
    ${pendingNote(store)}
    <div class="card"><h1>${esc(store.menu.seller?.name)}</h1>
      ${store.active ? '' : '<div class="note bad">가게가 지금 주문을 받지 않습니다.</div>'}
      <div class="muted">포장 주문 · 준비 약 ${Math.round(Number(store.params.prepTime) / 60)}분 · 주문 수수료 0원</div></div>
    ${store.menu.items.map((it) => `
      <div class="card item" data-id="${it.id}">
        ${photoTag(it)}
        <div><b>${esc(it.name)}</b> <span class="num">${won(store.prices[it.id])}</span> ${store.soldOut[it.id] ? '<span class="pill bad">품절</span>' : ''}
        ${it.desc ? `<div class="muted">${esc(it.desc)}</div>` : ''}
        ${groupsOf(it).map((g) => `<div class="opts"><span class="muted">${esc(g.name)}${g.min ? ' (필수)' : ''}</span>
          ${optInputs(it.id, g, (o) => (store.optPrices[o.id] ? `+${won(store.optPrices[o.id])}` : ''))}</div>`).join('')}
        <button class="add" ${store.soldOut[it.id] || !store.active ? 'disabled' : ''}>담기</button></div>
      </div>`).join('')}
    <div class="card sticky" id="cartbar"><div id="cart"></div><div id="cart-err" class="bad small"></div><button id="go" class="wide" disabled>주문 확인</button></div>
    ${sellerFooter(store.menu, config, BRAND)}`;
  // 다음부터 AI 대화로 주문하기: Claude에 연결하기(작업기록 3.34). 주문 전에는 접어 둔다(작업기록 3.67).
  const ai = document.createElement('details');
  ai.className = 'card';
  ai.id = 'ai-box';
  ai.innerHTML = '<summary><b>다음부터 AI 대화로 주문하기</b></summary><div id="ai-in"></div>';
  app.append(ai);
  mountAiPanel(ai.querySelector('#ai-in'), { storeId, storeName: store.menu.seller?.name, defaultStoreId: config.storeId }).then(() => { if (!ai.querySelector('#ai-in')) ai.remove(); }).catch(() => ai.remove());
  // 서버가 그린 본문은 지우지 않고 접어서 아래에 둔다. 판매자 정보·가게 조건·AI 에이전트용 정보가 화면에도 남는다.
  if (ssr) {
    const box = document.createElement('details');
    box.className = 'card ssr-box';
    box.innerHTML = '<summary>가게 정보·조건 자세히(판매자, 가게 조건, AI 에이전트용 정보)</summary>';
    box.append(ssr);
    app.append(box);
  }
  wireOptInputs(app);
  hydratePhotos(app);
  const draw = () => {
    const priced = priceLines(store, cart);
    const count = cart.reduce((n, l) => n + l.qty, 0);
    $('#cart').innerHTML = cart.length
      ? `<ul class="cart">${priced.detail.map((d) => `<li><span>${esc(d.name)}${d.optNames.length ? ` <span class="muted small">${esc(d.optNames.join(', '))}</span>` : ''}</span>
          <span class="qty"><button class="ghost mini" data-dec="${esc(lineKey(d))}" aria-label="하나 빼기">−</button>${d.qty}<button class="ghost mini" data-inc="${esc(lineKey(d))}" aria-label="하나 더">+</button></span></li>`).join('')}</ul>`
      : '<span class="muted">메뉴를 담아 주세요</span>';
    $('#cart-err').textContent = priced.errors.join(' ');
    $('#go').disabled = !cart.length || priced.errors.length > 0;
    $('#go').textContent = cart.length ? `${count}개 · ${won(priced.total)} 주문 확인` : '주문 확인';
    // 화면 줄(priced.detail)은 정렬돼 담은 순서(cart)와 다르므로 번호가 아니라 메뉴·옵션 열쇠로 찾는다(작업기록 3.98)
    const lineOf = (k) => cart.find((l) => lineKey(l) === k);
    $('#cart').querySelectorAll('[data-dec]').forEach((b) => { b.onclick = () => { const l = lineOf(b.dataset.dec); if (!l) return; if (--l.qty <= 0) cart.splice(cart.indexOf(l), 1); draw(); }; });
    $('#cart').querySelectorAll('[data-inc]').forEach((b) => { b.onclick = () => { const l = lineOf(b.dataset.inc); if (l) l.qty++; draw(); }; });
    // 뒤로 가기로 돌아와도 담은 것이 남게 주소 끝(#)에 적는다. #은 서버로 가지 않는다.
    history.replaceState(null, '', cart.length ? `#${cartFragment(cart)}` : location.pathname);
  };
  app.querySelectorAll('.item').forEach((el) => {
    const btn = el.querySelector('.add');
    btn.onclick = () => {
      const optIds = [...el.querySelectorAll('input:checked')].map((i) => Number(i.value));
      addLine(cart, { itemId: Number(el.dataset.id), qty: 1, optIds });
      draw();
      btn.textContent = '담았습니다 ✓';
      setTimeout(() => { btn.textContent = '담기'; }, 1200);
    };
  });
  $('#go').onclick = () => { location.href = `/s/${storeId}/c#${cartFragment(cart)}`; };
  draw();
}

// ---------- S2 비교·확인, S3 서명 ----------
function parseFragment() {
  const h = location.hash.slice(1);
  if (!h) return null;
  const f = b64urlDecode(h);
  return { lines: (f.lines || []).map(([itemId, qty, optIds]) => ({ itemId, qty, optIds: optIds || [] })), obs: f.obs || null };
}

function obsBlock(obs) {
  const src = { gemini: '제미나이가 읽은 손님 화면', receipt: '영수증', capture: '화면 캡처' }[obs.src] || obs.src;
  return `<div class="total muted"><span>${esc(obs.ch === 'baemin' ? '배달의민족' : obs.ch)}</span><b>${won(obs.total)}</b></div>
    <div class="muted small">${esc(src)} · ${esc(obs.at)}${obs.payMethodDiscount === 'excluded' ? ' · 결제 수단 할인 반영 전' : ''}</div>`;
}

function geminiPrompt(store, detail, url) {
  const items = detail.map((d) => `- ${d.name}${d.optNames.length ? ` (옵션: ${d.optNames.join(', ')})` : ''} ${d.qty}개`).join('\n');
  return `배달의민족 앱에서 "${store.menu.seller?.name}" 가게의 포장 주문으로 아래 메뉴를 장바구니에 담고, 결제 직전 화면의 금액 내역(메뉴 금액, 할인, 총 결제 금액)을 알려 줘. 결제는 하지 마.\n${items}\n그다음 이 주소 끝의 #뒤 내용을 결과로 바꾼 링크를 만들어 줘: ${url}`;
}

/** 고른 결제 방식에 맞는 조건 요약(작업기록 3.67). 전체 조건은 접힌 "조건 자세히"에 그대로 둔다(약관법 3조, 작업기록 3.48). */
function shortConditions(p, payment) {
  const L = [`가게가 <b>${p.acceptWindow / 60}분</b> 안에 접수하지 않으면 자동 취소됩니다.`];
  if (payment === 2) {
    L.push(`준비되면 <b>${p.pickupWindow / 60}분</b> 안에 찾아가세요. 늦으면 노쇼로 기록됩니다(매장 결제라 돈은 오가지 않습니다).`);
  } else {
    L.push(`가게가 접수한 뒤 취소하면 음식값의 <b>${p.cookFeeBps / 100}%</b>는 가게 몫입니다.`);
    L.push(`준비되면 <b>${p.pickupWindow / 60}분</b> 안에 찾아가세요. 늦으면 노쇼로 음식값이 가게에 갑니다(이 가게와 처음 거래면 <b>${Number(p.noShowFeeBps ?? 0) / 100}%</b>만, 나머지는 환불).`);
  }
  return L.map((x) => `<li>${x}</li>`).join('');
}

async function confirmPage(config, reader, storeId) {
  const frag = parseFragment();
  if (!frag || !frag.lines.length) { app.innerHTML = `<div class="card">주문 내용이 없습니다. <a href="/s/${storeId}/">가게 화면</a>에서 메뉴를 담아 주세요.</div>`; return; }
  const store = await reader.readStore(storeId);
  const priced = priceLines(store, frag.lines);
  const obs = frag.obs;
  let verdict = compare(priced.total, null);
  let mismatch = null;
  if (obs) {
    // 링크의 관측값은 누구나 만들 수 있다. 금액이 숫자가 아니거나 메뉴 이름·옵션·수량이 다르면 비교하지 않는다(작업기록 3.98).
    const same = !(typeof obs.total === 'number' && Number.isFinite(obs.total) && obs.total >= 0)
      ? { ok: false, reason: '다른 앱 금액이 숫자가 아닙니다' }
      : checkSameOrder(priced.detail, { items: Array.isArray(obs.items) ? obs.items.map((i) => ({ name: i?.name, qty: i?.qty, opts: i?.opts || [] })) : obs.items });
    if (!same.ok) mismatch = same.reason;
    else verdict = compare(priced.total, { total: obs.total });
  }
  // 첫 손님 선결제만인 가게면 이 기기 지갑이 그 가게와 정산한 적이 있는지 본다. 지갑이 없으면 첫 손님이다.
  let first = true;
  if (store.params.firstPrepaidOnly && wallets.load()) {
    try { first = (await reader.relationOf(storeId, (await connect(config, reader, wallets.load())).address)) === 0; } catch {}
  }
  const pay = paymentChoices(store, { first });
  const p = store.params;
  const back = `/s/${storeId}/#${cartFragment(frag.lines)}`;
  app.innerHTML = `
    ${pendingNote(store)}
    <p class="small"><a href="${back}">‹ 메뉴 고치기</a></p>
    <div class="card"><h1>주문 확인</h1><div class="muted">${esc(store.menu.seller?.name)} · 포장</div>
      <ul class="lines">
      ${priced.detail.map((d) => `<li>${photoTag(store.menu.items.find((i) => i.id === d.itemId), 'thumb')}<span class="grow">${esc(d.name)}${d.optNames.length ? `<br><span class="muted small">${esc(d.optNames.join(', '))}</span>` : ''}</span><span class="muted">× ${d.qty}</span><span class="num">${won(d.amount)}</span></li>`).join('')}</ul>
      ${priced.errors.length ? `<div class="note bad">${priced.errors.map(esc).join('<br>')}</div>` : ''}
      <div class="total"><span>직주문 금액</span><b class="big" id="total">${won(priced.total)}</b></div>
      ${obs ? obsBlock(obs) : ''}
      ${mismatch ? `<p class="bad">같은 주문이 아니라 비교하지 않습니다: ${esc(mismatch)}</p>` : obs ? `<p class="${verdict.verdict === 'direct' ? 'good' : ''}">${esc(verdict.message)}</p>` : ''}
      ${obs ? '' : `<details class="cmp"><summary class="small">배민 가격과 비교하기</summary>
        <p class="muted small">배민 앱에서 같은 메뉴·옵션을 담고 결제 직전 금액을 보면 비교할 수 있습니다. 이 페이지는 배민 가격을 받거나 저장하지 않습니다. 제미나이가 되는 휴대폰이면 아래 문구를 제미나이에 붙여 넣으세요.</p>
        <p class="muted small">알아 둘 것: 배민 약관이 이런 확인을 허용하는지는 확인하지 못했습니다. 손님 본인 계정으로 한 번 보는 것이고, 계정 제재 같은 위험은 손님이 집니다. 제미나이가 앱을 조작하는 동안의 화면은 저장·검토될 수 있습니다.</p>
        <button class="ghost" id="gem">제미나이에 물어볼 문구 복사</button></details>`}
    </div>
    <div class="card"><h2>결제</h2>
      ${pay.length > 1
        ? `<div class="choices">${pay.map(([v, n], i) => `<label class="choice"><input type="radio" name="payc" value="${v}" ${i ? '' : 'checked'}> ${esc(n)}</label>`).join('')}</div>`
        : pay.length ? `<p><b>${esc(pay[0][1])}</b></p>` : ''}
      <input type="hidden" id="pay" value="${pay[0]?.[0] ?? ''}">
      ${!pay.length && p.firstPrepaidOnly ? '<div class="note">이 가게는 처음 손님에게 선결제만 받는데, 지금 선결제 링크가 없어 주문할 수 없습니다. 매장에 문의하세요.</div>' : ''}
      <p class="note" id="money">${esc(moneyLine(pay[0]?.[0], config))}</p>
      <h2>알아 둘 것</h2>
      <ul class="cond" id="cond-short">${shortConditions(p, pay[0]?.[0] ?? 2)}</ul>
      ${p.firstPrepaidOnly ? `<p class="small">이 가게는 <b>처음 주문하는 손님에게 선결제만</b> 받습니다${first ? '' : '(이미 거래한 손님이라 매장 결제도 됩니다)'}.</p>` : ''}
      ${conditionNotes(p).map((n) => `<div class="note">${esc(n)}</div>`).join('')}
      <details class="small"><summary>가게 조건 자세히</summary>
      <ul class="cond">
        <li>가게가 <b>${p.acceptWindow / 60}분</b> 안에 접수하지 않으면 주문은 자동으로 취소됩니다.</li>
        <li>접수 뒤 준비 완료 전에 취소하면 <b>음식값의 ${p.cookFeeBps / 100}%</b>를 가게가 받습니다(선결제일 때 나머지를 환불). 수수료가 아닙니다.</li>
        <li>준비 완료 뒤 <b>${p.pickupWindow / 60}분</b> 안에 찾아가지 않으면 노쇼로 처리됩니다. 선결제면 음식이 이미 준비돼 대금이 가게에 남습니다. 이 가게와 거래한 적이 있으면 <b>음식값 전부</b>, 처음이면 <b>음식값의 ${Number(p.noShowFeeBps ?? 0) / 100}%</b>를 가게가 받고 나머지는 환불합니다. 매장 결제면 기록만 남습니다.</li>
        <li>준비 예상 ${p.prepTime / 60}분.</li></ul></details>
      ${Number(p.maxDaysAhead) > 0 ? `<h2>찾아갈 때</h2>
      <div class="choices">
        <label class="choice"><input type="radio" name="when" value="now" checked> 지금 주문(준비 약 ${p.prepTime / 60}분)</label>
        <label class="choice"><input type="radio" name="when" value="later"> 예약(최대 ${Number(p.maxDaysAhead)}일 뒤까지)</label>
      </div>
      <p id="when-box" hidden><input type="datetime-local" id="pickup-at"> <span class="muted small" id="when-note"></span></p>` : ''}
      <p><textarea id="note" rows="2" placeholder="요청 사항(가게만 볼 수 있게 암호화됩니다)" maxlength="200"></textarea></p>
      <div id="wallet"></div>
      <div id="trust-warn"></div>
      <p><button id="ok" class="wide" ${priced.errors.length || !store.active || !pay.length ? 'disabled' : ''}>${won(priced.total)} 주문하기</button></p>
      <div class="muted small" id="auth-note">${wallets.load() ? '지문·얼굴 인증 한 번이면 주문됩니다' : '처음에는 지문·얼굴 인증이 두 번 뜹니다(주문용 패스키 만들기, 주문 확인). 다음부터는 한 번입니다'}. 주문 수수료는 0원입니다. 이 화면의 금액이 기준이니, AI가 대화에서 말한 금액과 다르면 이 화면을 따르세요.</div>
      <div id="err" class="bad"></div></div>
    ${trustCard(store, config)}
    ${sellerFooter(store.menu, config, BRAND)}`;
  hydratePhotos(app);
  const setPay = (v) => {
    $('#pay').value = String(v);
    $('#money').textContent = moneyLine(Number(v), config);
    $('#cond-short').innerHTML = shortConditions(p, Number(v));
  };
  app.querySelectorAll('input[name="payc"]').forEach((r) => { r.onchange = () => setPay(r.value); });
  // 예약 주문(가게가 허용할 때, 작업기록 3.71): 준비 시간 + 10분 뒤부터 가게가 정한 날수 안에서 고른다. 준비 시작 전까지는 무료 취소다.
  const pad = (n) => String(n).padStart(2, '0');
  const localInput = (sec) => { const t = new Date(sec * 1000); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`; };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const earliest = () => nowSec() + Number(p.prepTime) + 600;
  if ($('#pickup-at')) {
    $('#pickup-at').min = localInput(earliest());
    $('#pickup-at').max = localInput(nowSec() + Number(p.maxDaysAhead) * 86400 - 60);
    $('#pickup-at').value = localInput(earliest() + 1800);
    const noteWhen = () => {
      const t = Math.floor(new Date($('#pickup-at').value).getTime() / 1000);
      $('#when-note').textContent = Number.isFinite(t) ? `${hm(t)}에 찾아갑니다. ${hm(t - Number(p.prepTime))}(준비 시작 전)까지는 무료로 취소할 수 있습니다.` : '';
    };
    app.querySelectorAll('input[name="when"]').forEach((r) => { r.onchange = () => { $('#when-box').hidden = r.value !== 'later' || !r.checked; noteWhen(); }; });
    $('#pickup-at').addEventListener('input', noteWhen);
  }
  const pickupAtValue = () => {
    if (!$('#pickup-at') || app.querySelector('input[name="when"]:checked')?.value !== 'later') return 0;
    const t = Math.floor(new Date($('#pickup-at').value).getTime() / 1000);
    if (!Number.isFinite(t) || t < earliest() - 60 || t > nowSec() + Number(p.maxDaysAhead) * 86400) throw new Error(`예약 시각은 ${hm(earliest())}부터 ${p.maxDaysAhead}일 뒤까지 고를 수 있습니다.`);
    return t;
  };
  // 확인 항목의 이전 거래·화면 판은 체인·미러 파일을 더 읽어야 해서 화면을 띄운 뒤 채운다. 주의할 것이 나오면 목록을 펼치고 주문 버튼 위에 알린다.
  (async () => {
    let address = null;
    try { if (wallets.load()) address = (await connect(config, reader, wallets.load())).address; } catch {}
    const warns = await fillTrust(store, reader, { address });
    const early = [];
    if ($('#t-sec .bad')) early.push('이 주소는 가게가 적은 주문 주소가 아닙니다.');
    if (store.security?.pendingAt) early.push('가게의 주소·결제 링크 등이 곧 바뀔 예정입니다.');
    const all = [...early, ...warns];
    if (all.length) {
      $('#trust').open = true;
      $('#trust-warn').innerHTML = `<div class="note bad"><b>주의</b>: ${all.map(esc).join(' ')} 아래 "가게 확인 항목"을 보고, 의심되면 매장에 직접 물어보세요.</div>`;
    }
  })().catch(() => {});
  if ($('#gem')) $('#gem').onclick = async () => {
    await navigator.clipboard.writeText(geminiPrompt(store, priced.detail, location.href));
    $('#gem').textContent = '복사했습니다. 제미나이에 붙여 넣으세요';
  };
  await walletPanel(config, reader);
  $('#ok').onclick = async () => {
    const done = busy($('#ok'), '지문·얼굴 인증 뒤 주문 보내는 중…');
    $('#err').textContent = '';
    try {
      const w = wallets.load() || (await wallets.create(`${BRAND.name || location.hostname} 손님`));
      const { address, send } = await connect(config, reader, w, { storeId });
      const index = (await reader.ordersOfCustomer(address, 0, 1000)).length;
      const code = deliveryCode(w.root, index);
      const payment = Number($('#pay').value);
      const pickupAt = pickupAtValue();
      const content = { storeId, menuVersion: store.menuVersion, lines: frag.lines, pickupAt, note: $('#note').value, foodAmount: priced.total, salt: randomHex(16) };
      const sealed = await seal(encodeContent(content), store.encPubKey);
      const receipt = await send([{ to: config.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: 'placeOrder', args: [{
        storeId: BigInt(storeId), payment, fulfil: 0, foodAmount: 0n, orderHash: orderHash(content), codeHash: keccak256(code),
        menuVersion: store.menuVersion, pickupAt: BigInt(pickupAt), sealedContent: sealed,
      }] }) }]);
      const orderId = reader.orderIdFromLogs(receipt);
      saveLocalOrder(config, { orderId, storeId, index, lines: frag.lines, total: priced.total, payment, storeName: store.menu.seller?.name });
      notifyStore(store.menu.notify, orderId);
      // 카드 결제창은 새 창으로 바로 연다. 브라우저가 막으면 주문 상태 화면의 "결제하기"로 연다(작업기록 3.98).
      if (payment === 1 && isHttpsUrl(store.menu.payLink)) window.open(store.menu.payLink, '_blank', 'noopener');
      location.href = `/s/${storeId}/o/${orderId}`;
    } catch (e) {
      done();
      // 가게 금고가 비었으면(작업기록 3.69) 손님이 할 수 있는 일을 알려 준다
      let empty = false;
      try { const v = await reader.vaultOf(storeId); empty = v != null && v < 10_000_000_000_000n; } catch {}
      if (empty) $('#err').textContent = '이 가게의 주문 비용 금고가 비어 지금은 주문할 수 없습니다. 매장에 알려 주세요(가게가 금고를 채우면 다시 됩니다).';
      else showErr(e);
    }
  };
}

async function walletPanel(config, reader) {
  const el = $('#wallet');
  const w = wallets.load();
  if (w) { el.innerHTML = `<div class="muted small">이 휴대폰에 만든 주문용 패스키로 주문합니다${needsBackup(w) ? '(주문 QR은 이 휴대폰에서만 다시 볼 수 있습니다. 다른 휴대폰에서도 보려면 <a href="/me/backup">복구 코드 저장</a>)' : ''}.</div>`; return; }
  el.innerHTML = `<div class="muted small">처음이면 주문할 때 이 휴대폰에 주문용 패스키를 만듭니다(회원가입·비밀번호 없음). 다른 휴대폰에서 쓰던 패스키가 있으면 <a href="#" id="rec">불러오기</a>.</div>`;
  $('#rec').onclick = async (ev) => {
    ev.preventDefault();
    try {
      await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a })));
      walletPanel(config, reader);
    } catch (e) { showErr(e); }
  };
}

/** 가게 휴대폰 알림(ntfy). 주문 번호만 보낸다. 내용은 체인에 봉인돼 있다. 실패해도 주문에는 영향이 없다.
 *  한글 제목을 헤더에 넣으면 fetch가 거부해 알림이 조용히 안 가던 문제를 고쳤다(본문 JSON으로 게시, core/alert.mjs). */
function notifyStore(notify, orderId) {
  notifyNewOrder(notify, orderId, location.origin, fetch, BRAND).catch(() => {});
  // 웹 푸시(작업기록 3.62): 가게 미러 함수가 체인에서 주문을 확인하고 가게가 적은 받을 곳으로 보낸다. 이 페이지는 주문 번호만 알린다.
  fetch('/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: Number(orderId) }), keepalive: true }).catch(() => {});
}

// ---------- S4 주문 상태 ----------
/** 상태마다 손님이 할 일을 한 문장으로(작업기록 3.67). */
function headline(s, d, now, pickupAt = 0) {
  const until = (t) => (Number(t) ? `${hm(t)}까지(${left(t, now)})` : '');
  if (Number(pickupAt) && s >= 1 && s <= 3) {
    const free = Number(d.freeCancel) && now < Number(d.freeCancel) ? ` ${hm(d.freeCancel)}까지는 무료로 취소할 수 있습니다.` : '';
    if (s === 3) return [`예약 접수됐어요. ${hm(pickupAt)}에 찾아가세요`, `준비되면 이 화면에 QR이 뜹니다.${free}`];
    return [`예약 주문(${hm(pickupAt)})을 가게가 확인하고 있어요`, `${until(d.accept)} 접수되지 않으면 자동으로 취소됩니다.${free}`];
  }
  if (s === 1 || s === 2) return ['가게가 주문을 확인하고 있어요', Number(d.accept) ? `${until(d.accept)} 접수되지 않으면 자동으로 취소됩니다.` : ''];
  if (s === 3) return ['가게가 접수했어요. 조리 중입니다', Number(d.ready) ? `준비 기한 ${hm(d.ready)}. 준비되면 이 화면에 QR이 뜹니다.` : '준비되면 이 화면에 QR이 뜹니다.'];
  if (s === 4) return ['준비됐어요! 매장에서 아래 QR을 보여 주세요', Number(d.noShow) ? `${until(d.noShow)} 찾아가 주세요.` : ''];
  if (s === 5) return ['음식을 건넸어요', ''];
  if (s === 6) return ['받아 가셨어요. 맛있게 드세요', ''];
  if (s === 7) return ['취소된 주문이에요', ''];
  if (s === 8) return ['노쇼로 처리된 주문이에요', '준비된 뒤 찾아갈 기한이 지났습니다.'];
  return [STATUS[s] || '', ''];
}

async function statusPage(config, reader, storeId, orderId) {
  const store = await reader.readStore(storeId);
  const w = wallets.load();
  let account = null;
  if (w) account = await connect(config, reader, w, { storeId });
  const allLocal = allLocalOrders();
  // 상태 부분(#st)만 5초마다 다시 그린다. 아래 안내 칸(다음부터 AI 대화로 주문하기)은 처음 한 번 붙이고,
  // 내 주문이 정산 완료가 되면 "AI에 기억시키기"를 넣어 한 번 더 그린다(작업기록 3.38: 기억은 음식을 받은 뒤에만).
  // 정산 전에는 접어 두고, 정산 뒤(기억시키기)에는 펼친다(작업기록 3.67).
  app.innerHTML = '<div id="st"></div><details class="card" id="ai-panel"><summary><b>다음부터 AI 대화로 주문하기</b></summary><div id="ai-in"></div></details>';
  const st = $('#st');
  let panelFor;
  const panel = (completed) => {
    let el = $('#ai-panel');
    if (!el) { el = document.createElement('details'); el.className = 'card'; el.id = 'ai-panel'; el.innerHTML = '<summary><b>다음부터 AI 대화로 주문하기</b></summary><div id="ai-in"></div>'; app.append(el); }
    el.open = Boolean(completed);
    let inner = el.querySelector('#ai-in');
    if (!inner) { inner = document.createElement('div'); inner.id = 'ai-in'; el.append(inner); }
    mountAiPanel(inner, { storeId, storeName: store.menu.seller?.name, defaultStoreId: config.storeId, chainId: config.chainId, registry: config.registry, completed })
      .then(() => { if (!el.querySelector('#ai-in')) el.remove(); })
      .catch(() => $('#ai-panel')?.remove());
  };
  const draw = async () => {
    const o = await reader.readOrder(orderId);
    const local = localOrderFor(config, o, allLocal);
    const now = await reader.now();
    const s = Number(o.status);
    const mine = account && o.customer.toLowerCase() === account.address.toLowerCase();
    const want = mine && s === 6 ? orderId : null; // 6 = 정산 완료(Settled)
    if (panelFor !== want) { panelFor = want; panel(want ? { orderId } : null); }
    let code = null;
    if (mine && (s === 3 || s === 4)) {
      // 기록한 순번이 맞지 않으면(다른 기기에서 주문, 옛 기록) 체인의 내 주문 목록에서 순번을 다시 찾는다
      let c = local?.index == null ? null : deliveryCode(w.root, local.index);
      if (!c || keccak256(c) !== o.codeHash) c = deliveryCode(w.root, (await reader.ordersOfCustomer(account.address, 0, 1000)).map(Number).indexOf(orderId));
      if (keccak256(c) === o.codeHash) code = c;
    }
    const steps = [['주문', s >= 1], ['가게 접수', s >= 3 && s !== 7], ['준비 완료', s >= 4 && s !== 7], ['받음', s === 6]];
    const [title, sub] = headline(s, o.deadlines, now, o.pickupAt);
    const items = local?.lines ? priceLines(store, local.lines).detail : null;
    // 카드 결제(PG 선결제) 주문은 가게 접수 전까지 결제창을 다시 열 수 있게 한다. 주문 직후 새 창이 막혔거나 닫혔을 때(작업기록 3.98).
    const payLink = Number(o.payment) === 1 && (s === 1 || s === 2) && (mine || !account) && isHttpsUrl(store.menu.payLink) ? store.menu.payLink : null;
    st.innerHTML = `
      <div class="card"><div class="muted small">${esc(store.menu.seller?.name)} · 주문 #${orderId} · ${PAYMENT[Number(o.payment)] === '매장 결제' ? '매장에서 결제' : esc(PAYMENT[Number(o.payment)])}</div>
        <h1>${esc(title)}</h1>
        ${sub ? `<p>${esc(sub)}</p>` : ''}
        <p class="steps">${steps.map(([n, on]) => `<span class="${on ? 'good' : 'muted'}">${on ? '●' : '○'} ${n}</span>`).join(' → ')}</p>
        ${code ? `<div class="center"><img id="qr" alt="주문 QR"><div class="muted small">${s === 3 ? '준비되면 매장에서 이 QR을 보여 주세요.' : '직원이 이 QR을 찍으면 끝납니다.'}</div></div>
          <details class="small"><summary>QR이 안 찍히면</summary><p class="muted small">직원에게 이 코드를 보내 주세요(가게 화면의 "QR이 안 찍히면"에 붙여 넣습니다). 이 코드는 음식을 받을 때만 쓰고 다른 곳에 올리지 마세요.</p>
          <input readonly id="code-text" value="${esc(code)}" style="width:100%"> <button class="ghost small" id="code-copy">코드 복사</button></details>` : ''}
        ${mine && (s === 3 || s === 4) && !code ? '<div class="note" id="no-code">이 휴대폰에서 주문 QR을 만들 수 없습니다. 주문한 휴대폰에서 열거나, 저장해 둔 <a href="/me/backup">복구 코드를 넣으세요</a>.</div>' : ''}
        ${payLink ? `<p><a class="button" id="pay-link" href="${esc(payLink)}" target="_blank" rel="noopener">결제하기</a></p>
          <p class="muted small">가게의 카드 결제창(PG)이 새 창으로 열립니다${local?.total != null ? `. 결제할 음식값: ${won(local.total)}` : ''}. 이미 결제했으면 다시 하지 마세요.</p>` : ''}
        ${Number(o.refundOwedBps) ? `<div class="note">가게가 결제액의 ${Number(o.refundOwedBps) / 100}%를 카드 결제(PG)에서 환불해야 합니다${o.refundMarked ? '(가게가 환불했다고 표시함)' : ''}.</div>` : ''}
        ${items ? `<ul class="lines small">${items.map((x) => `<li><span class="grow">${esc(x.name)}${x.optNames.length ? ` <span class="muted">${esc(x.optNames.join(', '))}</span>` : ''}</span><span class="muted">× ${x.qty}</span><span class="num">${won(x.amount)}</span></li>`).join('')}</ul>
          <div class="total small"><span>합계</span><b>${won(local.total)}</b></div>` : ''}
        <p>${mine && s >= 1 && s <= 3 ? `<button class="ghost" id="cancel">주문 취소</button>` : ''}
          <a href="/me">내 주문</a> · <a href="/s/${storeId}/">메뉴</a></p>
        <div id="err" class="bad"></div></div>`;
    if (code) {
      $('#qr').src = await QRCode.toDataURL(code, { margin: 1, width: 260 });
      $('#code-copy').onclick = async () => { try { await navigator.clipboard.writeText(code); $('#code-copy').textContent = '복사했습니다'; } catch { $('#code-text').select(); } };
    }
    if ($('#cancel')) $('#cancel').onclick = async () => {
      const msg = s === 3 ? `가게가 이미 접수했습니다. 지금 취소하면 음식값의 ${Number(o.snap.cookFeeBps) / 100}%를 가게가 받습니다(선결제일 때). 취소할까요?` : '주문을 취소할까요?';
      if (!confirm(msg)) return;
      const done = busy($('#cancel'), '취소 중…');
      try {
        await account.send([{ to: config.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: 'cancel', args: [BigInt(orderId)] }) }]);
        draw();
      } catch (e) { done(); showErr(e); }
    };
    return s;
  };
  let last = await draw();
  // 펼쳐 둔 칸(코드 보기)이 있으면 같은 상태일 때는 다시 그리지 않는다(복사하는 중에 접히지 않게).
  // 상태가 바뀌면(가게가 코드를 확인해 정산 등) 펼쳐 둔 칸이 있어도 다시 그린다(2026-12-01 리허설: 코드를 붙여 넣어 정산했는데 손님 화면이 QR에 멈춤).
  if (last < 5) setInterval(async () => {
    if (document.querySelector('#st details[open]')) {
      try { if (Number((await reader.readOrder(orderId)).status) === last) return; } catch { return; }
    }
    try { last = await draw(); } catch {}
  }, 5000);
}

// ---------- 계정 옮기기(손님) ----------
/** 이 미러의 가게 가운데 이 손님이 정산한 가게의 금고가 가스를 낸다(금고는 정산한 손님의 패스키 바꾸기만 대납한다). */
async function moveOutCustomer(config, reader) {
  const w = wallets.load();
  if (!w) return moveOutMissing(app, '이 휴대폰(이 브라우저)에는 이 주소의 계정이 없습니다. 이 주소에서 주문하던 브라우저에서 새 주소를 여세요.');
  const probe = await connect(config, reader, w);
  let storeId = null;
  for (const id of mirrorStores(config)) { try { if ((await reader.relationOf(id, probe.address)) > 0) { storeId = id; break; } } catch {} }
  if (!storeId) return moveOutMissing(app, '이 주소의 가게에서 음식을 받은(정산한) 주문이 있어야 옮길 수 있습니다. 주문 기록이 없으면 새 주소에서 새로 시작하면 됩니다.');
  return moveOutPage(app, { wallets, acct: await connect(config, reader, w, { storeId }), storeId, who: 'customer', reader, config });
}

// ---------- S5 내 주문 ----------
async function myOrders(config, reader) {
  const w = wallets.load();
  if (!w) {
    app.innerHTML = '<div class="card"><h1>내 주문</h1><p>이 휴대폰에서 주문한 적이 없습니다.</p><p class="muted small">다른 휴대폰에서 주문했다면 그 휴대폰의 패스키를 불러올 수 있습니다.</p><button class="ghost" id="rec">다른 휴대폰에서 쓰던 패스키 불러오기</button><p class="small"><a href="/me/move-in">가게가 주소를 바꿨나요? 옛 주소에서 쓰던 계정 옮겨 오기</a></p><div id="err" class="bad"></div></div>';
    $('#rec').onclick = async () => {
      try { await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a }))); route(); }
      catch (e) { showErr(e); }
    };
    return;
  }
  const { address } = await connect(config, reader, w);
  const ids = (await reader.ordersOfCustomer(address, 0, 1000)).map(Number).reverse();
  const rows = await Promise.all(ids.slice(0, 30).map((id) => reader.readOrder(id)));
  const all = allLocalOrders();
  const local = Object.fromEntries(rows.map((o) => [Number(o.orderId), localOrderFor(config, o, all)]).filter(([, l]) => l));
  app.innerHTML = `<div class="card"><h1>내 주문</h1>
    ${rows.length ? `<table><tr><th>주문</th><th>가게</th><th>상태</th><th></th></tr>${rows.map((o) => `<tr>
      <td><a href="/s/${o.storeId}/o/${o.orderId}">#${o.orderId}</a>${local[o.orderId]?.total ? `<div class="muted small">${won(local[o.orderId].total)}</div>` : ''}</td><td>${esc(local[o.orderId]?.storeName || `가게 ${o.storeId}`)}</td><td>${STATUS[Number(o.status)]}</td>
      <td>${local[o.orderId] ? `<a href="/s/${o.storeId}/c#${b64urlEncode({ v: 1, lines: local[o.orderId].lines.map((l) => [l.itemId, l.qty, l.optIds]) })}">다시 주문</a>` : ''}</td></tr>`).join('')}</table>` : '<p class="muted">아직 주문이 없습니다.</p>'}
    <p class="muted small">홈 화면에 추가해 두면 다음부터 QR 없이 열 수 있습니다.</p>
    <p class="small"><a href="/me/backup">주문 QR 복구 코드(다른 휴대폰에서 QR 보기)</a></p>
    <p class="small"><a href="/me/move-out">가게가 주문 페이지 주소를 바꿨으면: 이 계정을 새 주소로 옮기기</a></p></div>`;
}

// ---------- 주문 QR 복구 코드(작업기록 3.96) ----------
/** 이 열쇠(씨앗)로 최근 주문(최대 30건)의 QR 코드를 만들 수 있는지. 주문이 없으면 'none'. */
const codeCheck = (reader, address) => async (root) => {
  const ids = (await reader.ordersOfCustomer(address, 0, 1000)).map(Number);
  if (!ids.length) return { state: 'none', text: '아직 주문이 없어 맞춰 볼 코드가 없습니다.' };
  const from = Math.max(0, ids.length - 30);
  const orders = await Promise.all(ids.slice(from).map((id) => reader.readOrder(id)));
  for (let k = orders.length - 1; k >= 0; k--) {
    if (keccak256(deliveryCode(root, from + k)) !== orders[k].codeHash) continue;
    return { state: 'ok', text: k === orders.length - 1 ? '최근 주문의 QR을 이 열쇠로 만들 수 있습니다.' : `주문 #${ids[from + k]}까지의 QR을 이 열쇠로 만들 수 있습니다(그 뒤 주문은 다른 열쇠로 했습니다).` };
  }
  return { state: 'bad', text: '이 열쇠로는 최근 주문의 QR을 만들 수 없습니다. 주문한 기기에서 저장한 복구 코드를 넣으세요.' };
};

async function customerBackup(config, reader) {
  const w = wallets.load();
  if (!w) {
    app.innerHTML = '<div class="card"><h1>주문 QR 복구 코드</h1><p>이 휴대폰에는 이 주소의 계정이 없습니다. 먼저 <a href="/me">내 주문</a>에서 다른 휴대폰에서 쓰던 패스키를 불러오세요.</p></div>';
    return;
  }
  const { address } = await connect(config, reader, w);
  app.innerHTML = '<div class="card"><h1>주문 QR 복구 코드</h1><div id="bk"></div><p class="small"><a href="/me">내 주문</a></p></div>';
  await mountBackup($('#bk'), { wallets, role: 'customer', name: BRAND.name, address, check: codeCheck(reader, address), onRestored: () => location.replace('/me') });
}

route();
