// 손님 주문 페이지(명세 5.1). S1 가게, S2 비교·확인, S3 서명, S4 주문 상태, S5 내 주문.
// 금액은 core/order.mjs가 체인 가격표로 계산한다. 링크(# 뒤)의 내용은 믿지 않고 다시 검사한다.
import QRCode from 'qrcode';
import { keccak256, toHex, encodeFunctionData } from 'viem';
import {
  priceLines, encodeContent, orderHash, compare, checkSameOrder, conditionNotes, randomHex,
  b64urlEncode, b64urlDecode, STATUS, PAYMENT, paymentChoices, servesStore, mirrorStores,
} from '../../core/order.mjs';
import { seal } from '../../core/seal.mjs';
import { escrowAbi } from '../../core/abi.mjs';
import { walletStore, connect, deliveryCode, readFactoryAddressWith } from './wallet.js';
import { $, esc, won, kst, left, loadConfig, hydratePhotos, photoTag, sellerFooter, busy } from './ui.js';
import { optInputs, wireOptInputs } from './opts.js';
import { mountAiPanel } from './ai-links.js';
import { notifyNewOrder } from '../../core/alert.mjs';
import { moneyLine, trustCard, fillTrust } from './trust.js';

const app = $('#app');
let BRAND = {}; // 미러의 brand.json(loadConfig가 읽는다)
const wallets = walletStore('customer', { rpName: () => BRAND.name });
const LOCAL_ORDERS = 'zo.orders.v1';
const localOrders = () => { try { return JSON.parse(localStorage.getItem(LOCAL_ORDERS)) || {}; } catch { return {}; } };
const saveLocalOrder = (o) => { const all = localOrders(); all[o.orderId] = o; localStorage.setItem(LOCAL_ORDERS, JSON.stringify(all)); };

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
    if (p[0] === 'me') return await myOrders(config, reader);
    const mine = mirrorStores(config);
    if (mine.length === 1) return location.replace(`/s/${mine[0]}/`);
    app.innerHTML = `<div class="card"><h1>${esc(BRAND.name || '')} 주문 페이지</h1><p>가게의 QR이나 링크로 들어오세요.</p><a href="/me">내 주문</a></div>`;
  } catch (e) {
    showError(e);
  }
}

// ---------- S1 가게 ----------
async function storePage(config, reader, storeId) {
  const store = await reader.readStore(storeId);
  const ssr = serverPage();
  ssr?.remove();
  const cart = [];
  const groupsOf = (item) => (store.menu.optGroups || []).filter((g) => (item.opt || []).includes(g.id));
  app.innerHTML = `
    ${pendingNote(store)}
    <div class="card"><h1>${esc(store.menu.seller?.name)}</h1>
      ${store.active ? '' : '<div class="note bad">가게가 지금 주문을 받지 않습니다.</div>'}
      <div class="muted">포장 주문 · 가격은 가게가 체인에 올린 값입니다</div></div>
    ${store.menu.items.map((it) => `
      <div class="card item" data-id="${it.id}">
        ${photoTag(it)}
        <div><b>${esc(it.name)}</b> <span class="num">${won(store.prices[it.id])}</span> ${store.soldOut[it.id] ? '<span class="pill bad">품절</span>' : ''}
        <div class="muted">${esc(it.desc)}</div>
        ${groupsOf(it).map((g) => `<div class="opts"><span class="muted">${esc(g.name)}${g.min ? ' (필수)' : ''}</span>
          ${optInputs(it.id, g, (o) => (store.optPrices[o.id] ? `+${won(store.optPrices[o.id])}` : ''))}</div>`).join('')}
        <button class="add" ${store.soldOut[it.id] || !store.active ? 'disabled' : ''}>담기</button></div>
      </div>`).join('')}
    <div class="card sticky"><div id="cart" class="muted">담은 메뉴가 없습니다</div><button id="go" disabled>주문 확인</button> <a href="/me">내 주문</a></div>
    ${sellerFooter(store.menu, config, BRAND)}`;
  // 다음부터 AI 대화로 주문하기: Claude에 연결하기, AI에 기억시키기(작업기록 3.34)
  const ai = document.createElement('div');
  ai.className = 'card';
  app.append(ai);
  mountAiPanel(ai, { storeId, storeName: store.menu.seller?.name, defaultStoreId: config.storeId }).catch(() => ai.remove());
  // 서버가 그린 본문은 지우지 않고 접어서 아래에 둔다. 판매자 정보·가게 조건·AI 에이전트용 정보가 화면에도 남는다.
  if (ssr) {
    const box = document.createElement('details');
    box.className = 'card ssr-box';
    box.innerHTML = '<summary>가게 페이지 정보(판매자, 가게 조건, AI 에이전트용 정보)</summary>';
    box.append(ssr);
    app.append(box);
  }
  wireOptInputs(app);
  hydratePhotos(app);
  const draw = () => {
    const priced = priceLines(store, cart);
    $('#cart').innerHTML = cart.length ? `${priced.detail.map((d) => `${esc(d.name)}${d.optNames.length ? `(${esc(d.optNames.join(', '))})` : ''} × ${d.qty}`).join(', ')} · <b>${won(priced.total)}</b>` : '담은 메뉴가 없습니다';
    $('#go').disabled = !cart.length || priced.errors.length > 0;
  };
  app.querySelectorAll('.item').forEach((el) => {
    el.querySelector('.add').onclick = () => {
      const optIds = [...el.querySelectorAll('input:checked')].map((i) => Number(i.value));
      cart.push({ itemId: Number(el.dataset.id), qty: 1, optIds });
      draw();
    };
  });
  $('#go').onclick = () => {
    location.href = `/s/${storeId}/c#${b64urlEncode({ v: 1, lines: cart.map((l) => [l.itemId, l.qty, l.optIds]) })}`;
  };
}

// ---------- S2 비교·확인, S3 서명 ----------
function parseFragment() {
  const h = location.hash.slice(1);
  if (!h) return null;
  const f = b64urlDecode(h);
  return { lines: (f.lines || []).map(([itemId, qty, optIds]) => ({ itemId, qty, optIds: optIds || [] })), obs: f.obs || null };
}

function obsRow(obs) {
  if (!obs) return `<tr><td>다른 채널</td><td class="num">모름</td><td class="muted">다른 채널 가격을 모릅니다</td></tr>`;
  const src = { gemini: '제미나이가 읽은 손님 화면', receipt: '영수증', capture: '화면 캡처', posted: '가게 게시값' }[obs.src] || obs.src;
  return `<tr><td>${esc(obs.ch === 'baemin' ? '배달의민족' : obs.ch)}</td><td class="num">${won(obs.total)}</td>
    <td class="muted">${esc(src)}<br>${esc(obs.at)}${obs.payMethodDiscount === 'excluded' ? '<br>결제 수단 할인 반영 전' : ''}</td></tr>`;
}

function geminiPrompt(store, detail, url) {
  const posted = store.menu.posted?.baemin || {};
  const items = detail.map((d) => `- ${posted[d.itemId]?.name || d.name}${d.optNames.length ? ` (옵션: ${d.optNames.join(', ')})` : ''} ${d.qty}개`).join('\n');
  return `배달의민족 앱에서 "${store.menu.seller?.name}" 가게의 포장 주문으로 아래 메뉴를 장바구니에 담고, 결제 직전 화면의 금액 내역(메뉴 금액, 할인, 총 결제 금액)을 알려 줘. 결제는 하지 마.\n${items}\n그다음 이 주소 끝의 #뒤 내용을 결과로 바꾼 링크를 만들어 줘: ${url}`;
}

async function confirmPage(config, reader, storeId) {
  const frag = parseFragment();
  if (!frag || !frag.lines.length) { app.innerHTML = '<div class="card">주문 내용이 없습니다. 가게 화면에서 메뉴를 담아 주세요.</div>'; return; }
  const store = await reader.readStore(storeId);
  const priced = priceLines(store, frag.lines);
  const obs = frag.obs;
  let verdict = compare(priced.total, null);
  let mismatch = null;
  if (obs) {
    const same = checkSameOrder(priced.detail, { items: obs.items?.map((i) => ({ qty: i.qty, opts: i.opts || [] })) });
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
  app.innerHTML = `
    ${pendingNote(store)}
    <div class="card"><h1>주문 확인</h1><div class="muted">${esc(store.menu.seller?.name)} · 포장</div>
      <table><tr><th></th><th>메뉴</th><th>옵션</th><th class="num">수량</th><th class="num">금액</th></tr>
      ${priced.detail.map((d) => `<tr><td>${photoTag(store.menu.items.find((i) => i.id === d.itemId), 'thumb')}</td><td>${esc(d.name)}</td><td>${esc(d.optNames.join(', ') || '없음')}</td><td class="num">${d.qty}</td><td class="num">${won(d.amount)}</td></tr>`).join('')}</table>
      ${priced.errors.length ? `<div class="note bad">${priced.errors.map(esc).join('<br>')}</div>` : ''}
      <table style="margin-top:12px"><tr><th>채널</th><th class="num">총액</th><th>출처·시각</th></tr>
        <tr><td><b>직주문</b></td><td class="num big">${won(priced.total)}</td><td class="muted">체인 가격표, 이 화면의 코드가 계산</td></tr>
        ${obsRow(obs)}</table>
      ${mismatch ? `<p class="bad">같은 주문이 아니라 비교하지 않습니다: ${esc(mismatch)}</p>` : obs ? `<p class="${verdict.verdict === 'direct' ? 'good' : 'muted'}">${esc(verdict.message)}</p>` : ''}
      ${obs ? '' : `<button class="ghost" id="gem">제미나이로 배민 가격 확인(요청 문구 복사)</button>`}
    </div>
    <div class="card"><h2>가게 조건</h2>
      <ul class="cond">
        <li>가게가 <b>${p.acceptWindow / 60}분</b> 안에 접수하지 않으면 주문은 자동으로 취소됩니다.</li>
        <li>접수 뒤 준비 완료 전에 취소하면 <b>음식값의 ${p.cookFeeBps / 100}%</b>를 가게가 받습니다(선결제일 때 나머지를 환불). 수수료가 아닙니다.</li>
        <li>준비 완료 뒤 <b>${p.pickupWindow / 60}분</b> 안에 찾아가지 않으면 노쇼로 처리됩니다. 선결제면 음식이 이미 준비돼 대금이 가게에 남습니다. 이 가게와 거래한 적이 있으면 <b>음식값 전부</b>, 처음이면 <b>음식값의 ${Number(p.noShowFeeBps ?? 0) / 100}%</b>를 가게가 받고 나머지는 환불합니다. 매장 결제면 기록만 남습니다.</li>
        <li>준비 예상 ${p.prepTime / 60}분.</li>
        ${p.firstPrepaidOnly ? `<li>이 가게는 <b>처음 주문하는 손님에게 선결제만</b> 받습니다${first ? '' : '(이미 거래한 손님이라 매장 결제도 됩니다)'}.</li>` : ''}</ul>
        ${!pay.length && p.firstPrepaidOnly ? '<div class="note">이 가게는 처음 손님에게 선결제만 받는데, 지금 선결제 링크가 없어 주문할 수 없습니다. 매장에 문의하세요.</div>' : ''}
      ${conditionNotes(p).map((n) => `<div class="note">${esc(n)}</div>`).join('')}
      <p class="row">결제 방식 <select id="pay">${pay.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select></p>
      <p class="note" id="money">${esc(moneyLine(pay[0]?.[0], config))}</p>
      <p><textarea id="note" rows="2" placeholder="요청 사항(가게만 볼 수 있게 암호화됩니다)" maxlength="200"></textarea></p>
      <div id="wallet"></div>
      <p><button id="ok" ${priced.errors.length || !store.active || !pay.length ? 'disabled' : ''}>${won(priced.total)} 승인하고 주문</button> <a href="/s/${storeId}/">메뉴로</a></p>
      <div class="muted">이 화면의 금액이 기준입니다. 에이전트가 대화에서 말한 금액과 다르면 이 화면을 따르세요. 승인은 지문·얼굴 인증 한 번이고, 수수료(가스)는 가스 기금이 냅니다.</div>
      <div id="err" class="bad"></div></div>
    ${trustCard(store, config)}
    ${sellerFooter(store.menu, config, BRAND)}`;
  hydratePhotos(app);
  $('#pay').onchange = () => { $('#money').textContent = moneyLine(Number($('#pay').value), config); };
  // 확인 항목의 완료 주문·페이지 버전은 체인·미러 파일을 더 읽어야 해서 화면을 띄운 뒤 채운다.
  (async () => {
    let address = null;
    try { if (wallets.load()) address = (await connect(config, reader, wallets.load())).address; } catch {}
    await fillTrust(store, reader, { address });
  })().catch(() => {});
  if ($('#gem')) $('#gem').onclick = async () => {
    await navigator.clipboard.writeText(geminiPrompt(store, priced.detail, location.href));
    $('#gem').textContent = '복사했습니다. 제미나이에 붙여 넣으세요';
  };
  await walletPanel(config, reader);
  $('#ok').onclick = async () => {
    const done = busy($('#ok'), '패스키 인증·전송 중…');
    $('#err').textContent = '';
    try {
      const w = wallets.load() || (await wallets.create(`${BRAND.name || location.hostname} 손님`));
      const { address, send } = await connect(config, reader, w);
      const index = (await reader.ordersOfCustomer(address, 0, 1000)).length;
      const code = deliveryCode(w.root, index);
      const payment = Number($('#pay').value);
      const content = { storeId, menuVersion: store.menuVersion, lines: frag.lines, pickupAt: 0, note: $('#note').value, foodAmount: priced.total, salt: randomHex(16) };
      const sealed = await seal(encodeContent(content), store.encPubKey);
      const receipt = await send([{ to: config.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: 'placeOrder', args: [{
        storeId: BigInt(storeId), payment, fulfil: 0, foodAmount: 0n, orderHash: orderHash(content), codeHash: keccak256(code),
        menuVersion: store.menuVersion, pickupAt: 0n, sealedContent: sealed,
      }] }) }]);
      const orderId = reader.orderIdFromLogs(receipt.logs);
      saveLocalOrder({ orderId, storeId, index, lines: frag.lines, total: priced.total, payment, storeName: store.menu.seller?.name });
      notifyStore(store.menu.notify, orderId);
      if (payment === 1 && store.menu.payLink) window.open(store.menu.payLink, '_blank');
      location.href = `/s/${storeId}/o/${orderId}`;
    } catch (e) {
      done();
      $('#err').textContent = e.message;
    }
  };
}

async function walletPanel(config, reader) {
  const el = $('#wallet');
  const w = wallets.load();
  if (w) { el.innerHTML = `<div class="muted">이 기기의 패스키 지갑으로 주문합니다${w.rootSource === 'prf' ? '' : ' (이 기기에서만 주문 코드를 다시 볼 수 있습니다)'}.</div>`; return; }
  el.innerHTML = `<div class="note">처음이면 "승인하고 주문"을 누를 때 패스키를 만듭니다. 다른 기기에서 쓰던 패스키가 있으면 <a href="#" id="rec">불러오기</a>.</div>`;
  $('#rec').onclick = async (ev) => {
    ev.preventDefault();
    try {
      await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a })));
      walletPanel(config, reader);
    } catch (e) { el.innerHTML += `<div class="bad">${esc(e.message)}</div>`; }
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
async function statusPage(config, reader, storeId, orderId) {
  const store = await reader.readStore(storeId);
  const w = wallets.load();
  let account = null;
  if (w) account = await connect(config, reader, w);
  // 상태 부분(#st)만 5초마다 다시 그린다. 아래 안내 칸(다음부터 AI 대화로 주문하기)은 처음 한 번 붙이고,
  // 내 주문이 정산 완료가 되면 "AI에 기억시키기"를 넣어 한 번 더 그린다(작업기록 3.38: 기억은 음식을 받은 뒤에만).
  app.innerHTML = '<div id="st"></div><div class="card" id="ai-panel"></div>';
  const st = $('#st');
  let panelFor;
  const panel = (completed) => {
    let el = $('#ai-panel');
    if (!el) { el = document.createElement('div'); el.className = 'card'; el.id = 'ai-panel'; app.append(el); }
    mountAiPanel(el, { storeId, storeName: store.menu.seller?.name, defaultStoreId: config.storeId, chainId: config.chainId, registry: config.registry, completed })
      .catch(() => $('#ai-panel')?.remove());
  };
  const draw = async () => {
    const o = await reader.readOrder(orderId);
    const now = await reader.now();
    const s = Number(o.status);
    const mine = account && o.customer.toLowerCase() === account.address.toLowerCase();
    const want = mine && s === 6 ? orderId : null; // 6 = 정산 완료(Settled)
    if (panelFor !== want) { panelFor = want; panel(want ? { orderId } : null); }
    let code = null;
    if (mine && (s === 3 || s === 4)) {
      const local = localOrders()[orderId];
      let index = local?.index;
      if (index == null) index = (await reader.ordersOfCustomer(account.address, 0, 1000)).map(Number).indexOf(orderId);
      const c = deliveryCode(w.root, index);
      if (keccak256(c) === o.codeHash) code = c;
    }
    const steps = [['주문', s >= 1], ['가게 접수', s >= 3 && s !== 7], ['준비 완료', s >= 4 && s !== 7], ['건넴', s === 6]];
    const d = o.deadlines;
    st.innerHTML = `
      <div class="card"><h1>주문 #${orderId} <span class="pill">${STATUS[s]}</span></h1>
        <div class="muted">${esc(store.menu.seller?.name)} · ${PAYMENT[Number(o.payment)]}${o.firstRelation ? ' · 이 가게와 첫 거래' : ''}</div>
        <p>${steps.map(([n, on]) => `<span class="${on ? 'good' : 'muted'}">${on ? '●' : '○'} ${n}</span>`).join(' → ')}</p>
        <table><tr><th>기한</th><th>시각</th><th></th></tr>
          ${s <= 2 ? `<tr><td>가게 접수 제한</td><td>${kst(d.accept)}</td><td class="muted">${left(d.accept, now)}</td></tr>` : ''}
          ${s === 3 && Number(d.ready) ? `<tr><td>준비 기한</td><td>${kst(d.ready)}</td><td class="muted">${left(d.ready, now)}</td></tr>` : ''}
          ${s === 4 && Number(d.noShow) ? `<tr><td>찾아갈 기한</td><td>${kst(d.noShow)}</td><td class="muted">${left(d.noShow, now)}</td></tr>` : ''}
        </table>
        ${Number(o.refundOwedBps) ? `<div class="note">가게가 결제액의 ${Number(o.refundOwedBps) / 100}%를 PG에서 환불해야 합니다${o.refundMarked ? '(가게가 환불했다고 표시함)' : ''}.</div>` : ''}
        ${code ? `<div class="card center"><h2>매장에서 이 QR을 보여주세요</h2><img id="qr" alt="주문 코드"></div>` : ''}
        ${mine && (s === 3 || s === 4) && !code ? '<div class="note">이 기기에서 주문 코드를 만들 수 없습니다. 주문한 기기에서 열어 주세요.</div>' : ''}
        <p>${mine && s >= 1 && s <= 3 ? `<button class="ghost" id="cancel">주문 취소</button>` : ''}
          <a href="/me">내 주문</a> · <a href="/s/${storeId}/">메뉴</a></p>
        <div id="err" class="bad"></div></div>`;
    if (code) $('#qr').src = await QRCode.toDataURL(code, { margin: 1, width: 260 });
    if ($('#cancel')) $('#cancel').onclick = async () => {
      const msg = s === 3 ? `가게가 이미 접수했습니다. 지금 취소하면 음식값의 ${Number(o.snap.cookFeeBps) / 100}%를 가게가 받습니다(선결제일 때). 취소할까요?` : '주문을 취소할까요?';
      if (!confirm(msg)) return;
      const done = busy($('#cancel'), '취소 중…');
      try {
        await account.send([{ to: config.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: 'cancel', args: [BigInt(orderId)] }) }]);
        draw();
      } catch (e) { done(); $('#err').textContent = e.message; }
    };
    return s;
  };
  const s = await draw();
  if (s < 5) setInterval(draw, 5000);
}

// ---------- S5 내 주문 ----------
async function myOrders(config, reader) {
  const w = wallets.load();
  if (!w) {
    app.innerHTML = '<div class="card"><h1>내 주문</h1><p>이 기기에 패스키 지갑이 없습니다.</p><button id="rec">다른 기기에서 쓰던 패스키 불러오기</button><div id="err" class="bad"></div></div>';
    $('#rec').onclick = async () => {
      try { await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a }))); route(); }
      catch (e) { $('#err').textContent = e.message; }
    };
    return;
  }
  const { address } = await connect(config, reader, w);
  const ids = (await reader.ordersOfCustomer(address, 0, 1000)).map(Number).reverse();
  const rows = await Promise.all(ids.slice(0, 30).map((id) => reader.readOrder(id)));
  const local = localOrders();
  app.innerHTML = `<div class="card"><h1>내 주문</h1>
    ${rows.length ? `<table><tr><th>주문</th><th>가게</th><th>상태</th><th></th></tr>${rows.map((o) => `<tr>
      <td><a href="/s/${o.storeId}/o/${o.orderId}">#${o.orderId}</a></td><td>${esc(local[o.orderId]?.storeName || `가게 ${o.storeId}`)}</td><td>${STATUS[Number(o.status)]}</td>
      <td>${local[o.orderId] ? `<a href="/s/${o.storeId}/c#${b64urlEncode({ v: 1, lines: local[o.orderId].lines.map((l) => [l.itemId, l.qty, l.optIds]) })}">다시 주문</a>` : ''}</td></tr>`).join('')}</table>` : '<p class="muted">아직 주문이 없습니다.</p>'}
    <p class="muted">홈 화면에 추가해 두면 다음부터 QR 없이 열 수 있습니다.</p></div>`;
}

route();
