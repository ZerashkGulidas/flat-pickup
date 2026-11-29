// 가게 웹앱(명세 5.2). G1 등록, G2 주문(접수 1회), G3 준비 완료, G4 코드 확인(QR 스캔), G5 예외, G6 관리.
// 주문 내용은 가게 패스키의 PRF에서 만든 키로만 풀린다. 총액은 손님 페이지와 같은 코드(core/order.mjs)로 다시 계산한다.
import { bytesToHex, encodeFunctionData, toHex } from 'viem';
import { priceLines, decodeContent, orderHash, STATUS, PAYMENT, RECOMMENDED, servesStore, splitLinks, LINK_NAMES } from '../../core/order.mjs';
import { unseal, keyPairFromSeed } from '../../core/seal.mjs';
import { registryAbi, escrowAbi } from '../../core/abi.mjs';
import { walletStore, connect, readFactoryAddressWith } from './wallet.js';
import { $, esc, won, kst, left, loadConfig, busy } from './ui.js';
import { PAGE_BUILD_PATH } from '../../core/page-build.mjs';

/** 이 미러가 내는 주문 페이지 빌드 해시(/page-build.json, 명세 8.2). 없으면 null. */
async function mirrorPageHash() {
  try { const r = await fetch(PAGE_BUILD_PATH, { cache: 'no-store' }); return r.ok ? (await r.json()).hash : null; } catch { return null; }
}

const app = $('#app');
let BRAND = {}; // 미러의 brand.json(loadConfig가 읽는다)
const wallets = walletStore('store', { rpName: () => BRAND.name });
const STORE_KEY = 'zo.store.id.v1';
const ZERO32 = toHex(0, { size: 32 });

async function main() {
  const { config, reader, brand } = await loadConfig();
  BRAND = brand || {};
  const w = wallets.load();
  if (!w) return welcome(config, reader);
  const acct = await connect(config, reader, w);
  const keys = await keyPairFromSeed(w.root);
  let storeId = Number(localStorage.getItem(STORE_KEY)) || 0;
  if (!storeId) {
    const mine = await reader.pub.readContract({ ...reader.reg, functionName: 'storesOf', args: [acct.address] });
    storeId = Number(mine.at(-1) ?? 0);
    if (storeId) localStorage.setItem(STORE_KEY, String(storeId));
  }
  if (!storeId) return registerPage(config, reader, acct, keys);
  const ctx = { config, reader, acct, keys, storeId };
  if (location.pathname.startsWith('/store/manage')) return managePage(ctx);
  return ordersPage(ctx);
}

const call = (c, functionName, args) => ({ to: c.address, data: encodeFunctionData({ abi: c.abi, functionName, args }) });

// ---------- 처음: 패스키 ----------
function welcome(config, reader) {
  app.innerHTML = `<div class="card"><h1>가게 시작</h1>
    <p>이 휴대폰의 지문·얼굴 인증(패스키)으로 가게 계정을 만듭니다. 비밀번호도, 회원가입 서버도 없습니다.</p>
    <p><button id="new">패스키로 가게 계정 만들기</button> <button class="ghost" id="rec">다른 기기에서 쓰던 가게 계정 불러오기</button></p>
    <div class="note">홈 화면에 추가해 두세요. 아이폰은 홈 화면에 추가해야 알림을 받을 수 있습니다.</div><div id="err" class="bad"></div></div>`;
  $('#new').onclick = async () => {
    const done = busy($('#new'), '패스키 만드는 중…');
    try { await wallets.create(`${BRAND.name || location.hostname} 가게`); main(); } catch (e) { done(); $('#err').textContent = e.message; }
  };
  $('#rec').onclick = async () => {
    try { await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a }))); main(); }
    catch (e) { $('#err').textContent = e.message; }
  };
}

// ---------- G1 등록 ----------
const SAMPLE = {
  v: 1,
  seller: { name: '상호 OO점', bizNo: '000-00-00000', mailOrderNo: '제0000-지역-0000호', addr: '주소', tel: '전화' },
  notify: { ntfy: 'zo-' + Math.random().toString(36).slice(2, 12) },
  items: [{ id: 1, name: '메뉴 이름', desc: '', img: '', opt: [] }],
  optGroups: [],
  posted: {},
  prices: { items: { 1: 10000 }, opts: {} },
};
function registerPage(config, reader, acct, keys) {
  app.innerHTML = `<div class="card"><h1>가게 등록</h1>
    <p class="muted">등록 도우미(AI)가 만든 초안을 붙여 넣고 확인하세요. 아래 값은 체인에 공개됩니다. 가격 단위는 원입니다.</p>
    <textarea id="menu" rows="16">${esc(JSON.stringify(SAMPLE, null, 2))}</textarea>
    <h2>운영 값 (권장값)</h2>
    <div class="row">접수 제한 <input id="acc" type="number" value="${RECOMMENDED.acceptWindow / 60}" min="1" max="30" size="3">분
      준비 시간 <input id="prep" type="number" value="20" min="0" max="180" size="3">분
      찾아갈 기한 <input id="pick" type="number" value="${RECOMMENDED.pickupWindow / 60}" min="30" max="360" size="3">분
      조리 중 취소 위약률 <input id="fee" type="number" value="${RECOMMENDED.cookFeeBps / 100}" min="0" max="30" size="3">%
      첫 주문 노쇼 때 가게 몫 <input id="nsfee" type="number" value="${RECOMMENDED.noShowFeeBps / 100}" min="0" max="50" size="3">%</div>
    <div class="row">결제 <label><input type="checkbox" id="pInStore" checked> 매장 결제</label> <label><input type="checkbox" id="pPg"> PG 선결제(메뉴에 payLink 필요)</label>
      지역 코드 <input id="region" type="number" value="0" size="6"></div>
    <div class="row"><label><input type="checkbox" id="pFirst"> 처음 주문하는 손님은 선결제만(노쇼가 잦을 때. 나중에 관리 화면에서 바로 켜고 끌 수 있습니다)</label></div>
    <p><button id="reg">등록하기(패스키 서명)</button></p><div id="err" class="bad"></div>
    <div class="muted">등록과 이후 모든 처리의 수수료(가스)는 가스 기금이 냅니다. ${esc(BRAND.name || '프로토콜')} 수수료는 0원입니다.</div></div>`;
  $('#reg').onclick = async () => {
    $('#err').textContent = '';
    let draft;
    try { draft = JSON.parse($('#menu').value); } catch { $('#err').textContent = '메뉴 JSON 형식이 맞지 않습니다'; return; }
    const { prices, ...menu } = draft;
    if (!prices || !menu.items?.length || !menu.seller?.name) { $('#err').textContent = '상호, 메뉴, 가격(prices)이 필요합니다'; return; }
    const items = menu.items.map((i) => ({ id: i.id, price: BigInt(prices.items?.[i.id] ?? 0) }));
    if (items.some((i) => i.price <= 0n)) { $('#err').textContent = '모든 메뉴에 가격이 있어야 합니다'; return; }
    const opts = (menu.optGroups || []).flatMap((g) => g.opts.map((o) => ({ id: o.id, price: BigInt(prices.opts?.[o.id] ?? 0) })));
    const payments = ($('#pInStore').checked ? 4 : 0) | ($('#pPg').checked ? 2 : 0);
    const params = {
      acceptWindow: Number($('#acc').value) * 60, prepTime: Number($('#prep').value) * 60, readyGrace: 30 * 60,
      pickupWindow: Number($('#pick').value) * 60, disputeWindow: RECOMMENDED.disputeWindow, cookFeeBps: Number($('#fee').value) * 100,
      noShowFeeBps: Number($('#nsfee').value) * 100,
      bondBps: 5000, payments, firstPrepaidOnly: $('#pFirst').checked, maxDaysAhead: 0, arbitrator: '0x0000000000000000000000000000000000000000',
    };
    // 주소·결제 링크·전화·공식 프로필·새 위치는 보안 칸으로 따로 올린다(작업기록 3.40). 바꾸면 7일 뒤 적용된다.
    // 주문 페이지 주소는 이 미러를 기본으로 하고, 초안에 mirrors(비상 미러 포함)를 적었으면 그것을 쓴다.
    const split = splitLinks(menu, { mirrors: [location.origin] });
    const done = busy($('#reg'), '서명·등록 중…');
    try {
      const body = bytesToHex(new TextEncoder().encode(JSON.stringify(split.menu)));
      const linksBody = bytesToHex(new TextEncoder().encode(JSON.stringify(split.links)));
      const calls = [call(reader.reg, 'registerWithLinks', [body, items, opts, Number($('#region').value), keys.publicKey, params, linksBody])];
      // 주문 페이지 버전(명세 2.7·8.2): 이 미러의 빌드 해시를 같은 서명으로 약속한다. 새 가게번호는 지금 가게 수 + 1이다.
      // 그 사이 다른 가게가 먼저 등록하면 묶음 전체가 실패하고, 다시 누르면 된다.
      const ph = await mirrorPageHash();
      if (ph) {
        const next = (await reader.pub.readContract({ ...reader.reg, functionName: 'storeCount' })) + 1n;
        calls.push(call(reader.reg, 'setPageHash', [next, ph]));
      }
      await acct.send(calls);
      main();
    } catch (e) { done(); $('#err').textContent = e.message; }
  };
}

// ---------- G2~G5 주문 ----------
async function openOrder(ctx, store, o) {
  try {
    const sealed = await ctx.reader.sealedContentOf(o);
    const c = await decodeContent(await unseal(sealed, ctx.keys.publicKey, ctx.keys.privateKey));
    const priced = priceLines(store, c.lines);
    const hashOk = orderHash(c) === o.orderHash;
    const totalOk = priced.total === c.foodAmount && priced.errors.length === 0;
    return { c, priced, ok: hashOk && totalOk, why: !hashOk ? '주문 해시가 맞지 않습니다' : !totalOk ? `금액이 맞지 않습니다(다시 계산 ${won(priced.total)}, 주문 ${won(c.foodAmount)})` : '' };
  } catch (e) {
    return { ok: false, why: '주문 내용을 풀지 못했습니다(이 가게 키로 봉인되지 않음)' };
  }
}

// 보안 칸 변경 대기(작업기록 3.40). 가게 키가 털리면 도둑이 결제 링크·주소를 바꿀 수 있으므로, 바뀔 예정을 늘 맨 위에 보이고
// 주인이 대기 기간 안에 취소할 수 있게 한다. 손님 페이지와 손님 AI도 같은 예정을 본다.
function pendingCard(store) {
  const sec = store.security;
  if (!sec?.pendingAt) return '';
  const what = sec.changed.length ? sec.changed.join(', ') : '보안 칸';
  return `<div class="card note" id="pending"><b>${esc(what)} 변경 대기 중</b> · ${kst(sec.pendingAt)}에 적용됩니다.
    <div class="muted">직접 바꾼 것이 아니면 가게 키가 털렸을 수 있습니다. 바로 취소하고, 패스키를 쓰는 계정(구글·애플)을 점검하세요.</div>
    ${sec.pending ? `<pre class="small">${esc(JSON.stringify(sec.pending, null, 2))}</pre>` : ''}${sec.pendingEncKey ? `<div class="muted small">새 주문 암호화 키: <code>${esc(sec.pendingEncKey)}</code></div>` : ''}
    <button class="ghost" id="cancel-links">이 변경 취소(패스키 서명)</button></div>`;
}
function wireCancelLinks(ctx, after) {
  const btn = $('#cancel-links');
  if (!btn) return;
  btn.onclick = async () => {
    const done = busy(btn, '서명·전송 중…');
    try { await ctx.acct.send([call(ctx.reader.reg, 'cancelLinks', [BigInt(ctx.storeId)])]); after(); } catch (e) { done(); $('#err').textContent = e.message; }
  };
}

// 가게가 미러를 먼저 올리고(가게번호 모름) 등록한 뒤에는, 미러 설정에 가게번호를 적어 다시 올려야 손님 주문 페이지가 열린다(명세 7.2 가게별 미러).
// 사장이 JSON을 손으로 고치지 않게, 가게번호를 채운 mirror.json을 내려받게 한다(리허설 사장 경로, 작업기록 3.53).
function mirrorConfigCard(config, storeId) {
  if (servesStore(config, storeId)) return '';
  const url = URL.createObjectURL(new Blob([JSON.stringify({ ...config, stores: undefined, storeId }, null, 2)], { type: 'application/json' }));
  return `<div class="card note" id="mirror-config"><b>손님 주문 페이지를 열려면 한 번 더 올려야 합니다.</b>
    이 미러는 아직 가게 ${storeId}를 다루지 않습니다. 아래 파일을 받아 미러 폴더의 <code>mirror.json</code>을 바꾸고, 같은 Cloudflare 프로젝트에 폴더를 다시 올리세요.
    <p><a class="button" href="${url}" download="mirror.json">가게번호 ${storeId}를 넣은 mirror.json 받기</a></p></div>`;
}

async function ordersPage(ctx) {
  const { reader, acct, storeId } = ctx;
  let seen = new Set(JSON.parse(sessionStorage.getItem('zo.seen') || '[]'));
  const draw = async () => {
    const store = await reader.readStore(storeId);
    const ids = (await reader.ordersOfStore(storeId, 0, 1000)).map(Number).reverse().slice(0, 30);
    const orders = await Promise.all(ids.map((id) => reader.readOrder(id)));
    const now = await reader.now();
    const open = orders.filter((o) => Number(o.status) >= 1 && Number(o.status) <= 4);
    const fresh = open.filter((o) => Number(o.status) <= 2 && !seen.has(o.orderId));
    if (fresh.length && document.visibilityState === 'visible') { try { navigator.vibrate?.(300); } catch {} }
    fresh.forEach((o) => seen.add(o.orderId));
    sessionStorage.setItem('zo.seen', JSON.stringify([...seen]));
    const details = await Promise.all(open.map((o) => openOrder(ctx, store, o)));
    app.innerHTML = `
      <div class="card"><h1>${esc(store.menu.seller?.name)} <span class="pill">${store.active ? '영업 중' : '주문 받지 않음'}</span></h1>
        <div class="muted">가게 번호 ${storeId} · 새 주문 알림: ntfy 앱에서 <code>${esc(store.menu.notify?.ntfy || '-')}</code> 구독</div></div>
      ${mirrorConfigCard(ctx.config, storeId)}
      ${pendingCard(store)}
      ${open.length ? '' : '<div class="card muted">진행 중인 주문이 없습니다.</div>'}
      ${open.map((o, i) => orderCard(o, details[i], now)).join('')}
      <div class="card"><h2>지난 주문</h2><table>${orders.filter((o) => Number(o.status) > 4).map((o) => `<tr><td>#${o.orderId}</td><td>${STATUS[Number(o.status)]}</td><td>${PAYMENT[Number(o.payment)]}</td><td>${Number(o.refundOwedBps) ? `환불 의무 ${Number(o.refundOwedBps) / 100}%${o.refundMarked ? '(표시함)' : ` <button class="ghost" data-act="refunded" data-id="${o.orderId}">PG에서 환불함</button>`}` : ''}</td></tr>`).join('') || '<tr><td class="muted">없음</td></tr>'}</table></div>
      <div id="err" class="bad"></div>`;
    bind(ctx, draw);
    wireCancelLinks(ctx, draw);
    // 보안 알림을 누르면 /store#pending으로 온다. 취소 칸으로 바로 보낸다(작업기록 3.45).
    if (location.hash === '#pending') $('#pending')?.scrollIntoView({ block: 'start' });
  };
  await draw();
  setInterval(() => { if (document.visibilityState === 'visible' && !document.querySelector('button[disabled], input:focus')) draw(); }, 8000);
}

function orderCard(o, d, now) {
  const s = Number(o.status);
  const id = o.orderId;
  const items = d.priced ? d.priced.detail.map((x) => `<li>${esc(x.name)}${x.optNames.length ? ` (${esc(x.optNames.join(', '))})` : ''} × ${x.qty} <span class="num">${won(x.amount)}</span></li>`).join('') : '';
  const dl = o.deadlines;
  const deadline = s <= 2 ? `접수 제한 ${left(dl.accept, now)}` : s === 3 ? `준비 기한 ${left(dl.ready, now)}` : `손님 픽업 기한 ${left(dl.noShow, now)}`;
  const noShowDue = s === 4 && now > Number(dl.noShow);
  return `<div class="card"><h2>#${id} <span class="pill">${STATUS[s]}</span> <span class="muted">${PAYMENT[Number(o.payment)]}${o.firstRelation ? ' · 첫 손님' : ''} · ${deadline}</span></h2>
    ${d.ok ? `<ul>${items}</ul><div class="big">${won(d.c.foodAmount)}</div>${d.c.note ? `<div class="note">요청: ${esc(d.c.note)}</div>` : ''}` : `<div class="note bad">${esc(d.why)}. 접수하지 마세요(기한이 지나면 자동 취소됩니다).</div>`}
    <p>
      ${s <= 2 && d.ok ? `<button data-act="accept" data-id="${id}">접수</button>` : ''}
      ${s <= 2 ? `<button class="ghost" data-act="reject" data-id="${id}">거절</button>` : ''}
      ${s === 3 ? `<button data-act="ready" data-id="${id}">준비 완료</button> <button class="ghost" data-act="reject" data-id="${id}">품절 등으로 취소</button>` : ''}
      ${s === 4 ? `<button data-act="scan" data-id="${id}">손님 QR 스캔</button> <input placeholder="또는 코드 붙여넣기" data-code="${id}" size="16"> <button class="ghost" data-act="code" data-id="${id}">코드 확인</button>` : ''}
      ${noShowDue ? `<button class="ghost" data-act="noshow" data-id="${id}">노쇼 처리</button>` : ''}
    </p><div data-scan="${id}"></div></div>`;
}

function bind(ctx, redraw) {
  const { acct, reader } = ctx;
  const esc_ = reader.esc;
  const run = async (btn, label, calls) => {
    const done = busy(btn, label);
    try { await acct.send(calls); await redraw(); } catch (e) { done(); $('#err').textContent = e.message; }
  };
  app.querySelectorAll('button[data-act]').forEach((b) => {
    const id = BigInt(b.dataset.id);
    b.onclick = async () => {
      const act = b.dataset.act;
      if (act === 'accept') return run(b, '접수 중…', [call(esc_, 'accept', [id, ZERO32])]);
      if (act === 'ready') return run(b, '처리 중…', [call(esc_, 'markReady', [id])]);
      if (act === 'reject') { if (confirm('이 주문을 취소할까요? 손님에게 전액 환불(선결제면 PG 환불 의무)로 기록됩니다.')) return run(b, '취소 중…', [call(esc_, 'storeCancel', [id])]); return; }
      if (act === 'noshow') return run(b, '처리 중…', [call(esc_, 'claimNoShow', [id])]);
      if (act === 'refunded') return run(b, '기록 중…', [call(esc_, 'markRefunded', [id, ZERO32])]);
      if (act === 'code') {
        const v = app.querySelector(`input[data-code="${b.dataset.id}"]`).value.trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(v)) { $('#err').textContent = '코드 형식이 아닙니다'; return; }
        return run(b, '확인 중…', [call(esc_, 'submitCode', [id, v])]);
      }
      if (act === 'scan') return scan(b, app.querySelector(`div[data-scan="${b.dataset.id}"]`), (code) => run(b, '확인 중…', [call(esc_, 'submitCode', [id, code])]));
    };
  });
}

/** 카메라로 손님 QR을 읽는다(BarcodeDetector). 지원하지 않는 브라우저는 코드 붙여넣기를 쓴다. */
async function scan(btn, box, onCode) {
  if (!('BarcodeDetector' in window)) { $('#err').textContent = '이 브라우저는 QR 스캔을 지원하지 않습니다. 손님 화면의 코드를 붙여 넣으세요.'; return; }
  const video = document.createElement('video');
  video.setAttribute('playsinline', '');
  video.style.width = '100%';
  box.replaceChildren(video);
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  video.srcObject = stream;
  await video.play();
  const det = new BarcodeDetector({ formats: ['qr_code'] });
  const stop = () => { stream.getTracks().forEach((t) => t.stop()); box.replaceChildren(); };
  const tick = async () => {
    const codes = await det.detect(video).catch(() => []);
    const v = codes.map((c) => c.rawValue).find((x) => /^0x[0-9a-fA-F]{64}$/.test(x));
    if (v) { stop(); onCode(v); } else if (video.srcObject) requestAnimationFrame(tick);
  };
  tick();
}

// ---------- G6 관리 ----------
/** 체인의 메뉴 본문(보안 칸을 뺀 것). readStore는 보안 칸을 합쳐 돌려주므로 다시 나눈다. */
function menuBodyOf(store) {
  return JSON.parse(JSON.stringify(splitLinks(store.menu).menu));
}

async function managePage(ctx) {
  const { config, reader, acct, storeId } = ctx;
  const store = await reader.readStore(storeId);
  // 미러는 자기 가게번호만 다룬다(명세 7.2). 이 미러가 이 가게를 다루지 않으면 손님 주문 페이지가 404다.
  const served = servesStore(config, storeId);
  app.innerHTML = `<div class="card"><h1>관리</h1>
    <p><button id="active">${store.active ? '주문 받지 않기' : '주문 다시 받기'}</button></p>
    <p><button class="ghost" id="first">${store.params.firstPrepaidOnly ? '처음 손님도 매장 결제 받기' : '처음 손님은 선결제만 받기'}</button>
      <span class="muted">지금: ${store.params.firstPrepaidOnly ? '처음 주문하는 손님은 선결제만' : '처음 손님도 매장 결제 가능'}. 바로 적용됩니다(진행 중인 주문은 그대로). 대기 중인 다른 조건 변경이 있으면 함께 취소됩니다.</span></p>
    <h2>품절</h2>${store.menu.items.map((i) => `<label class="row"><input type="checkbox" data-sold="${i.id}" ${store.soldOut[i.id] ? 'checked' : ''}> ${esc(i.name)}</label>`).join('')}
    <h2>가격</h2>${store.menu.items.map((i) => `<div class="row">${esc(i.name)} <input type="number" data-price="${i.id}" value="${store.prices[i.id]}" size="8">원</div>`).join('')}
    <p><button id="save">가격 저장(메뉴 버전이 오릅니다)</button></p>
    <p class="muted">가게 주문 페이지: <a href="/s/${storeId}/">/s/${storeId}/</a> · 조건 변경 중 손님에게 불리한 것은 7일 뒤 적용됩니다.</p>
    <h2>메뉴 본문</h2>
    <p class="muted">메뉴 이름·설명·옵션·판매자 정보·다른 채널 게시 가격·검색 등록 값입니다(보안 칸은 아래에 따로). 저장하면 메뉴 버전이 오릅니다. 새 메뉴를 더했으면 저장 뒤 가격도 넣으세요.</p>
    <p class="row">구글 Search Console 확인 값 <input id="seo-google" value="${esc(store.menu.seo?.google || '')}" size="28" placeholder="HTML 태그의 content 값"> <button class="ghost" id="save-seo">넣기</button></p>
    <details><summary>메뉴 본문 직접 고치기(JSON)</summary>
      <textarea id="menu-body" rows="14">${esc(JSON.stringify(menuBodyOf(store), null, 2))}</textarea>
      <p><button id="save-menu">메뉴 본문 저장(메뉴 버전이 오릅니다)</button></p></details>
    <h2>주문 페이지 버전</h2>
    <p class="muted">이 미러가 내는 주문 페이지 빌드의 해시를 체인에 약속합니다. 손님 AI와 검증 도구가 미러 파일과 대조합니다. 처음은 바로, 바꾸면 7일 뒤 적용되고 그 사이 아래 대기 변경 취소로 되돌릴 수 있습니다.</p>
    <div id="page-version" class="muted">확인 중…</div>
    <h2>보안 칸</h2>
    <p class="muted">${esc(Object.values(LINK_NAMES).join(', '))}입니다. 처음 설정은 바로, 그 뒤 바꾸면 7일 뒤 적용됩니다. 그 사이 취소할 수 있습니다.</p>
    ${pendingCard(store)}
    <textarea id="links" rows="7">${esc(JSON.stringify(store.security?.active || { mirrors: [location.origin] }, null, 2))}</textarea>
    <p><button id="save-links">보안 칸 바꾸기(7일 뒤 적용)</button></p>
    ${served ? '' : `<div class="note">이 미러는 아직 가게 ${storeId}를 다루지 않습니다. 미러 설정(mirror.json)의 storeId에 ${storeId}를 넣어 가게 자신의 미러로 다시 올려야 손님 주문 페이지가 열립니다.</div>`}
    <div id="err" class="bad"></div></div>`;
  const run = async (btn, calls) => {
    const done = busy(btn, '서명·전송 중…');
    try { await acct.send(calls); managePage(ctx); } catch (e) { done(); $('#err').textContent = e.message; }
  };
  $('#active').onclick = () => run($('#active'), [call(reader.reg, 'setActive', [BigInt(storeId), !store.active])]);
  // 첫 손님 선결제만(작업기록 3.49): 선결제 수단(PG)이 없으면 켤 수 없다(컨트랙트가 NoPayment로 거부).
  $('#first').onclick = () => {
    if (!store.params.firstPrepaidOnly && !(Number(store.params.payments) & 3)) { $('#err').textContent = '선결제(PG)를 허용해야 켤 수 있습니다'; return; }
    run($('#first'), [call(reader.reg, 'updateParams', [BigInt(storeId), { ...store.params, firstPrepaidOnly: !store.params.firstPrepaidOnly }])]);
  };
  app.querySelectorAll('input[data-sold]').forEach((cb) => {
    cb.onchange = () => run(cb, [call(reader.reg, 'setSoldOut', [BigInt(storeId), [Number(cb.dataset.sold)], cb.checked])]);
  });
  $('#save').onclick = () => {
    const items = [...app.querySelectorAll('input[data-price]')].map((i) => ({ id: Number(i.dataset.price), price: BigInt(i.value) }));
    run($('#save'), [call(reader.reg, 'setPrices', [BigInt(storeId), items, []])]);
  };
  const saveMenu = (btn, body) => {
    if (!body?.items?.length || !body.seller?.name) { $('#err').textContent = '메뉴(items)와 상호(seller.name)가 필요합니다'; return; }
    const { menu } = splitLinks(body); // 보안 칸 이름의 칸이 섞여 있으면 메뉴 본문에서 뺀다(보안 칸은 setLinks로만)
    run(btn, [call(reader.reg, 'updateMenu', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(menu)))])]);
  };
  $('#save-seo').onclick = () => {
    const v = $('#seo-google').value.trim();
    if (v && !/^[A-Za-z0-9_-]{10,100}$/.test(v)) { $('#err').textContent = '확인 값은 HTML 태그의 content="…" 안의 값만 넣습니다'; return; }
    const body = menuBodyOf(store);
    body.seo = { ...(body.seo || {}), google: v || undefined };
    if (!v) delete body.seo.google;
    saveMenu($('#save-seo'), body);
  };
  $('#save-menu').onclick = () => {
    let body;
    try { body = JSON.parse($('#menu-body').value); } catch { $('#err').textContent = '메뉴 본문 JSON 형식이 맞지 않습니다'; return; }
    saveMenu($('#save-menu'), body);
  };
  // 주문 페이지 버전: 체인 약속과 이 미러의 빌드 해시를 나란히 보이고, 다르면 약속 버튼을 낸다.
  mirrorPageHash().then((mine) => {
    const ph = store.pageHash || {};
    const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '없음');
    const same = mine && ph.current && mine.toLowerCase() === ph.current.toLowerCase();
    const pendingSame = mine && ph.pending && mine.toLowerCase() === ph.pending.toLowerCase();
    $('#page-version').innerHTML = `체인에 약속한 버전: <code>${esc(short(ph.current))}</code>${ph.since ? ` (${esc(kst(ph.since))}부터)` : ''}${ph.pending ? `, 바뀔 예정 <code>${esc(short(ph.pending))}</code> ${esc(kst(ph.pendingAt))} 적용` : ''}<br>
      이 미러의 빌드: <code>${esc(short(mine))}</code> ${same ? '<span class="good">같음</span>' : ''}
      ${mine && !same && !pendingSame ? `<p><button id="set-page">이 미러의 버전으로 약속하기${ph.current ? '(7일 뒤 적용)' : ''}</button></p>` : ''}`;
    if ($('#set-page')) $('#set-page').onclick = () => run($('#set-page'), [call(reader.reg, 'setPageHash', [BigInt(storeId), mine])]);
  });
  $('#save-links').onclick = () => {
    let l;
    try { l = JSON.parse($('#links').value); } catch { $('#err').textContent = '보안 칸 JSON 형식이 맞지 않습니다'; return; }
    run($('#save-links'), [call(reader.reg, 'setLinks', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(l)))])]);
  };
  wireCancelLinks(ctx, () => managePage(ctx));
}

main().catch((e) => { app.innerHTML = `<div class="card bad">${esc(e.message)}</div>`; });
