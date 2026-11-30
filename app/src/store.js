// 가게 웹앱(명세 5.2). G1 등록, G2 주문(접수 1회), G3 준비 완료, G4 코드 확인(QR 스캔), G5 예외, G6 관리.
// 주문 내용은 가게 패스키의 PRF에서 만든 키로만 풀린다. 총액은 손님 페이지와 같은 코드(core/order.mjs)로 다시 계산한다.
import { bytesToHex, encodeFunctionData, toHex } from 'viem';
import { priceLines, decodeContent, orderHash, STATUS, PAYMENT, RECOMMENDED, servesStore, mirrorStores, mirrorKey, canonicalMirror, splitLinks, LINK_NAMES, checkDraft, POSTED_CHANNELS } from '../../core/order.mjs';
import { subscribeThisDevice, existingDeviceTarget } from '../../core/webpush.mjs';
import { createOrderKey, orderSignerFor, loadOrderKey, webCryptoOrderSigner } from './orderkey.js';
import { scanQr } from './qr.js';
import { unseal, keyPairFromSeed } from '../../core/seal.mjs';
import { registryAbi, escrowAbi } from '../../core/abi.mjs';
import { walletStore, connect, readFactoryAddressWith } from './wallet.js';
import { $, esc, won, kst, left, loadConfig, resetConfig, busy } from './ui.js';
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
const ACCOUNT_ABI = [{ type: 'function', name: 'setOrderKey', inputs: [{ type: 'bytes32' }, { type: 'bytes32' }], outputs: [], stateMutability: 'nonpayable' }];
const setOrderKeyCall = (acct, x, y) => ({ to: acct.address, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: 'setOrderKey', args: [x, y] }) });
const pushTargetCall = (reader, storeId, target) => call(reader.reg, 'addPushTarget', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(target)))]);

/** 검색엔진에 가게 페이지를 알린다(IndexNow, 빙·네이버 등). 사장이 할 일이 없다(작업기록 3.59). 응답은 읽지 않는다(no-cors). */
function pingIndexNow(config, storeId) {
  if (!config.indexNowKey) return;
  const url = `${location.origin}/s/${storeId}/`;
  fetch(`https://api.indexnow.org/indexnow?url=${encodeURIComponent(url)}&key=${encodeURIComponent(config.indexNowKey)}`, { mode: 'no-cors' }).catch(() => {});
}

async function main() {
  const { config, rawConfig, reader, brand } = await loadConfig();
  BRAND = brand || {};
  const w = wallets.load();
  // 처음 온 사장은 바로 등록 화면을 본다. 패스키는 "등록하기"를 누를 때 만든다(리허설 #1, 작업기록 3.64).
  if (!w) return registerPage(config, reader, null, null);
  const acct = await connect(config, reader, w);
  // 이 기기의 주문 처리 키가 체인에 등록된 키와 같으면 접수·준비 완료·코드 확인은 인증 없이 그 키로 보낸다(작업기록 3.62).
  try { const signer = await orderSignerFor(acct.address, reader); if (signer) await acct.setOrderSigner(signer); } catch {}
  const keys = await keyPairFromSeed(w.root);
  let storeId = Number(localStorage.getItem(STORE_KEY)) || 0;
  if (!storeId) {
    const mine = await reader.pub.readContract({ ...reader.reg, functionName: 'storesOf', args: [acct.address] });
    storeId = Number(mine.at(-1) ?? 0);
    if (storeId) localStorage.setItem(STORE_KEY, String(storeId));
  }
  if (!storeId) return registerPage(config, reader, acct, keys);
  const ctx = { config, rawConfig, reader, acct, keys, storeId };
  if (location.pathname.startsWith('/store/manage')) return managePage(ctx);
  return ordersPage(ctx);
}

const call = (c, functionName, args) => ({ to: c.address, data: encodeFunctionData({ abi: c.abi, functionName, args }) });


// ---------- G1 등록 ----------
// 아이폰은 홈 화면에 추가한 앱(iOS 16.4 이상)에서만 웹 푸시를 받는다. 사장에게 폰 종류를 묻지 않게 가게 웹앱이 알아보고 안내한다(작업기록 3.63).
function iosInfo() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!ios) return null;
  const m = ua.match(/OS (\d+)_(\d+)/);
  const ver = m ? Number(m[1]) + Number(m[2]) / 100 : 99;
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  return { ver, standalone };
}
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
function pushHint() {
  const ios = iosInfo();
  if (ios && ios.ver < 16.04) return '<div class="note">이 아이폰(iOS 16.4 미만)은 웹 푸시를 받지 못합니다. 주문은 가게 웹앱을 열어 두고 확인하세요.</div>';
  if (ios && !ios.standalone) return '<div class="note">아이폰은 홈 화면 앱에서만 알림을 받습니다. 사파리 공유 버튼 → "홈 화면에 추가" → 홈 화면의 아이콘으로 이 화면을 다시 열고 알림을 켜세요. 지금 등록하고 나중에 켜도 됩니다.</div>';
  if (!pushSupported()) return '<div class="note">이 브라우저는 웹 푸시를 받지 못합니다. 최신 크롬이나 사파리를 쓰세요.</div>';
  return '';
}

/** 초안 JSON을 사장이 읽을 표로. 형식이 틀리면 무엇이 틀렸는지. */
function draftPreview(text) {
  if (!text.trim()) return '';
  let d;
  try { d = JSON.parse(text); } catch { return '<div class="note bad">초안 형식이 맞지 않습니다. AI가 준 한 줄을 그대로 붙여 넣었는지 확인하세요.</div>'; }
  const check = checkDraft(d);
  const items = d.items || [];
  const groups = new Map((d.optGroups || []).map((g) => [g.id, g]));
  const price = (id) => d.prices?.items?.[id];
  const optPrice = (id) => d.prices?.opts?.[id] ?? 0;
  const missing = items.filter((i) => !(price(i.id) > 0)).map((i) => i.name);
  const rows = items.map((i) => {
    const opts = (i.opt || []).map((gid) => groups.get(gid)).filter(Boolean)
      .map((g) => `${esc(g.name)}: ${g.opts.map((o) => `${esc(o.name)}${optPrice(o.id) ? ` +${won(optPrice(o.id))}` : ''}`).join(', ')}`).join('<br>');
    const posted = Array.isArray(d.posted) ? '' : Object.entries(d.posted || {}).map(([ch, m]) => (m?.[i.id]?.price ? `${esc(POSTED_CHANNELS[ch] || ch)} ${won(m[i.id].price)}${m[i.id].pickupDiscount ? `(포장 할인 -${won(m[i.id].pickupDiscount)})` : ''}` : '')).filter(Boolean).join(', ');
    return `<tr><td>${esc(i.name)}${i.desc ? `<div class="muted small">${esc(i.desc)}</div>` : ''}</td><td class="num">${price(i.id) > 0 ? won(price(i.id)) : '<b class="bad">없음</b>'}</td><td class="small">${opts}${posted ? `<div class="muted">게시 가격: ${posted}</div>` : ''}</td></tr>`;
  }).join('');
  const s = d.seller || {};
  const warn = [];
  if (d.payLink) warn.push(`결제 링크 <code>${esc(d.payLink)}</code>가 들어 있습니다. 가게가 계약한 PG의 링크가 맞는지 확인하세요. 아니면 지우세요.`);
  if (d.mirrors || d.mirror) warn.push('주문 페이지 주소가 들어 있습니다. 이 미러 주소가 아니면 지우세요.');
  if (d.notify) warn.push('알림 칸(ntfy)이 들어 있습니다. 직접 정한 것이 아니면 지우세요.');
  const errs = check.errors.map((e) => `<div class="note bad">고쳐야 함: ${esc(e)}</div>`).join('');
  const warns = check.warnings.map((w) => `<div class="note">${esc(w)}</div>`).join('');
  if (missing.length && !check.errors.length) warn.push(`가격이 없는 메뉴: ${esc(missing.join(', '))}`);
  return errs + warns + `<div class="card small"><b>${esc(s.name || '(상호 없음)')}</b> ${s.addr ? `· ${esc(s.addr)}` : ''}${s.bizNo ? ` · 사업자 ${esc(s.bizNo)}` : ''}${d.cuisine ? ` · ${esc(d.cuisine)}` : ''}
    <table>${rows || '<tr><td class="muted">메뉴 없음</td></tr>'}</table>
    ${warn.map((w) => `<div class="note bad">${w}</div>`).join('')}</div>`;
}

const DRAFT_KEY = 'zo.store.draft.v1';
const loadDraft = () => { try { return localStorage.getItem(DRAFT_KEY) || ''; } catch { return ''; } };
const saveDraft = (v) => { try { if (v) localStorage.setItem(DRAFT_KEY, v); else localStorage.removeItem(DRAFT_KEY); } catch {} };

function registerPage(config, reader, acct, keys) {
  app.innerHTML = `<div class="card"><h1>가게 등록</h1>
    <p class="muted">등록 도우미(AI)가 준 초안을 붙여 넣고 아래 표를 확인한 뒤 "등록하기"를 누르세요. 이 값은 체인에 공개됩니다.</p>
    <p><button class="ghost" id="paste">붙여 넣기</button></p>
    <textarea id="menu" rows="4" placeholder='AI가 준 초안을 여기에 붙여 넣으세요({"v":1, "seller":…}로 시작하는 한 줄)'></textarea>
    <div id="preview"></div>
    <details><summary>운영 값: 권장값 그대로(바꾸려면 누르세요)</summary>
    <p class="muted small">권장값: 접수 제한 10분, 준비 시간 20분, 찾아갈 기한 60분, 조리 중 취소 위약률 30%, 첫 주문 노쇼 때 가게 몫 50%, 매장 결제.
      위약률과 노쇼 몫은 선결제(PG) 주문에만 쓰입니다. 매장 결제는 체인에 돈이 없어 적용되지 않습니다.</p>
    <div class="row">접수 제한 <input id="acc" type="number" value="${RECOMMENDED.acceptWindow / 60}" min="1" max="30" size="3">분
      준비 시간 <input id="prep" type="number" value="20" min="0" max="180" size="3">분
      찾아갈 기한 <input id="pick" type="number" value="${RECOMMENDED.pickupWindow / 60}" min="30" max="360" size="3">분
      조리 중 취소 위약률(선결제) <input id="fee" type="number" value="${RECOMMENDED.cookFeeBps / 100}" min="0" max="30" size="3">%
      첫 주문 노쇼 때 가게 몫(선결제) <input id="nsfee" type="number" value="${RECOMMENDED.noShowFeeBps / 100}" min="0" max="50" size="3">%</div>
    <div class="row">결제 <label><input type="checkbox" id="pInStore" checked> 매장 결제</label> <label><input type="checkbox" id="pPg"> PG 선결제(초안에 가게 PG 결제 링크 payLink 필요)</label></div>
    <div class="row"><label><input type="checkbox" id="pFirst"> 처음 주문하는 손님은 선결제만(노쇼가 잦을 때. 나중에 관리 화면에서 바로 켜고 끌 수 있습니다)</label></div>
    <div class="row muted small">지역 코드 <input id="region" type="number" value="0" size="6"> (지역별 가게 목록용. 지금은 쓰지 않으니 0으로 두세요)</div></details>
    <h2>새 주문 알림</h2>
    <p class="muted">이 휴대폰으로 새 주문과 보안 알림을 받습니다(웹 푸시). 나중에 켜도 됩니다.</p>
    ${pushHint()}
    <p><button class="ghost" id="push">이 휴대폰에서 알림 켜기</button> <span id="push-state" class="muted"></span></p>
    <div id="claim" class="note" hidden></div>
    <p><button id="reg">등록하기(지문·얼굴 인증)</button></p><div id="err" class="bad"></div>
    <div class="muted">${acct ? '' : '처음이면 등록하기를 누를 때 이 휴대폰에 가게 계정(패스키)을 만들고 이어서 서명합니다. 비밀번호도 회원가입도 없습니다. '}등록과 이후 모든 처리의 수수료(가스)는 가스 기금이 냅니다. ${esc(BRAND.name || '프로토콜')} 수수료는 0원입니다.</div>
    ${acct ? '' : '<p class="small"><a href="#" id="rec">다른 기기에서 쓰던 가게 계정 불러오기</a></p>'}</div>`;
  // 이 미러 주소를 다른 가게가 먼저 적었는지(선점) 본다. 설정에 가게번호를 적은 미러는 보지 않는다(작업기록 3.62).
  const pinned = mirrorStores(config).length > 0;
  const block = (html) => { const c = $('#claim'); c.hidden = false; c.innerHTML = html; $('#reg').disabled = true; };
  const canon = canonicalMirror(location.origin);
  // 배포별 주소(hash.name.pages.dev)나 자기 도메인에서 등록하면 패스키가 그 주소에 묶이고, 미러 주소를 자동으로 적을 수 없다(작업기록 3.62).
  if (!pinned && !canon) block(`이 주소(<code>${esc(location.origin)}</code>)에서는 가게를 자동으로 연결하지 않습니다. Cloudflare 프로젝트의 <code>이름.pages.dev</code> 주소에서 <code>/store</code>를 열어 등록하세요.`);
  else if (!pinned && canon.alias) block(`이 주소는 배포마다 생기는 주소입니다. 패스키가 이 주소에 묶이므로 <a href="${esc(canon.origin)}/store">${esc(canon.origin)}/store</a>에서 등록하세요.`);
  else if (!pinned) {
    reader.storeByMirror(location.origin).then((taken) => {
      if (!taken) return;
      block(`이 주소(<code>${esc(location.origin)}</code>)는 이미 가게 ${taken}이 먼저 적었습니다. 여기서 등록하면 손님 주문 페이지가 열리지 않습니다.
        Cloudflare에서 다른 이름으로 프로젝트를 새로 만들어 같은 묶음을 올리고, 그 주소의 <code>/store</code>에서 다시 시작하세요.`);
    }).catch(() => {});
  }
  if ($('#rec')) $('#rec').onclick = async (ev) => {
    ev.preventDefault();
    try { await wallets.recover(readFactoryAddressWith(reader, config), async (a) => Boolean(await reader.pub.getCode({ address: a }))); main(); }
    catch (e) { $('#err').textContent = e.message; }
  };
  // 초안 미리보기(작업기록 3.63·3.64): 사장이 JSON을 읽지 않고 표로 확인한다. 화면을 다시 불러와도 붙여 넣은 초안이 남는다.
  const showPreview = () => { saveDraft($('#menu').value.trim()); $('#preview').innerHTML = draftPreview($('#menu').value); };
  $('#menu').value = loadDraft();
  showPreview();
  $('#menu').addEventListener('input', showPreview);
  $('#paste').onclick = async () => {
    try { $('#menu').value = (await navigator.clipboard.readText()).trim(); showPreview(); }
    catch { $('#err').textContent = '붙여 넣기를 허용하지 않았습니다. 칸을 길게 눌러 붙여 넣으세요.'; }
  };
  if (!pushSupported()) $('#push').disabled = true;
  let pushTarget = null;
  const pushOn = (t) => { pushTarget = t; $('#push-state').textContent = '켜짐(등록할 때 함께 올립니다)'; $('#push').disabled = true; };
  // 화면을 다시 불러와도 이 기기에서 켠 알림이 살아 있으면 이어서 쓴다(리허설 #1: 다시 불러온 뒤 알림 0곳).
  existingDeviceTarget().then((t) => { if (t) pushOn(stripReused(t)); }).catch(() => {});
  $('#push').onclick = async () => {
    $('#err').textContent = '';
    try { pushOn(stripReused(await subscribeThisDevice())); } catch (e) { $('#err').textContent = e.message; }
  };
  $('#reg').onclick = async () => {
    $('#err').textContent = '';
    let draft;
    try { draft = JSON.parse($('#menu').value); } catch { $('#err').textContent = '초안 형식이 맞지 않습니다. AI가 준 한 줄을 그대로 붙여 넣으세요'; return; }
    const check = checkDraft(draft);
    if (check.errors.length) { $('#err').textContent = `초안을 고쳐야 합니다(아래 표의 빨간 줄을 AI에게 보여 주세요): ${check.errors[0]}`; return; }
    const { prices, ...menu } = draft;
    const items = menu.items.map((i) => ({ id: i.id, price: BigInt(prices.items?.[i.id] ?? 0) }));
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
    const done = busy($('#reg'), acct ? '서명·등록 중…' : '가게 계정 만드는 중…');
    try {
      // 처음이면 여기서 패스키를 만든다(인증 1~2번). 이어서 등록 서명(인증 1번).
      if (!acct) {
        const w = await wallets.create(`${BRAND.name || location.hostname} 가게`);
        acct = await connect(config, reader, w);
        keys = await keyPairFromSeed(w.root);
      }
      const body = bytesToHex(new TextEncoder().encode(JSON.stringify(split.menu)));
      const linksBody = bytesToHex(new TextEncoder().encode(JSON.stringify(split.links)));
      const calls = [call(reader.reg, 'registerWithLinks', [body, items, opts, Number($('#region').value), keys.publicKey, params, linksBody])];
      // 같은 서명 한 번으로 함께 하는 일(작업기록 3.62). 새 가게번호는 지금 가게 수 + 1이다.
      // 그 사이 다른 가게가 먼저 등록하면 묶음 전체가 실패하고, 다시 누르면 된다.
      const next = (await reader.pub.readContract({ ...reader.reg, functionName: 'storeCount' })) + 1n;
      // ① 주문 페이지 버전(명세 2.7·8.2): 이 미러의 빌드 해시를 약속한다.
      const ph = await mirrorPageHash();
      if (ph) calls.push(call(reader.reg, 'setPageHash', [next, ph]));
      // ② 이 미러 주소를 이 가게의 것으로 적는다. 미러가 가게번호를 체인에서 찾으므로 미러를 다시 올리지 않는다.
      if (!pinned) calls.push(call(reader.reg, 'claimMirror', [next, mirrorKey(location.origin)]));
      // ③ 새 주문 알림 받을 곳(웹 푸시)
      if (pushTarget) calls.push(pushTargetCall(reader, next, pushTarget));
      // ④ 주문 처리 키: 이 기기 안의 꺼낼 수 없는 키. 접수·준비 완료·코드 확인을 인증 없이 한다.
      const ok = await createOrderKey(acct.address);
      calls.push(setOrderKeyCall(acct, ok.x, ok.y));
      done();
      busy($('#reg'), '서명·등록 중…');
      await acct.send(calls);
      await acct.setOrderSigner(webCryptoOrderSigner(ok.privateKey));
      localStorage.setItem(STORE_KEY, String(next));
      saveDraft('');
      resetConfig();
      if (!pinned || mirrorStores(config).includes(Number(next))) pingIndexNow(config, next);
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
// 등록 묶음이 이 미러 주소를 가게의 것으로 적으므로(작업기록 3.62) 보통은 이 카드가 뜨지 않는다. 남이 주소를 먼저 적었거나(선점)
// 설정에 다른 가게번호를 적은 미러일 때만 뜬다. 그때는 가게번호를 넣은 설정으로 다시 올리는 길을 남긴다.
function mirrorConfigCard(config, storeId, rawConfig) {
  if (servesStore(config, storeId)) return '';
  const base = rawConfig || config;
  const url = URL.createObjectURL(new Blob([JSON.stringify({ ...base, stores: undefined, storeId }, null, 2)], { type: 'application/json' }));
  return `<div class="card note" id="mirror-config"><b>이 주소에서는 손님 주문 페이지가 열리지 않습니다.</b>
    이 미러 주소를 다른 가게가 먼저 적었거나, 이 미러 설정이 다른 가게번호를 가리킵니다. Cloudflare에서 다른 이름으로 프로젝트를 새로 만들어 같은 묶음을 올리는 것이 가장 쉽습니다.
    이 주소를 꼭 써야 하면 아래 파일로 미러 폴더의 <code>mirror.json</code>을 바꿔 같은 프로젝트에 다시 올리세요.
    <p><a class="button" href="${url}" download="mirror.json">가게번호 ${storeId}를 넣은 mirror.json 받기</a></p></div>`;
}

const stripReused = (t) => { const { reused, ...target } = t; return target; };

/** 알림·주문 처리 키 상태 줄(주문 화면 맨 위). */
async function deviceCard(ctx) {
  const { reader, acct, storeId } = ctx;
  const [targets, store, onchainKey, localKey] = await Promise.all([
    reader.pushTargets(storeId).catch(() => []), reader.readStore(storeId), reader.orderKeyOf(acct.address), loadOrderKey(acct.address),
  ]);
  const ntfy = store.menu.notify?.ntfy;
  // 등록된 키가 이 기기 것이 아니면 알린다. 다른 기기에서 키를 만들었거나(계정당 키 하나, 마지막 기기), 직접 만든 것이 아니면 털린 것이다.
  const foreign = onchainKey && !acct.usesOrderKey;
  return `<div class="card small" id="device"><b>새 주문 알림</b> 웹 푸시 ${targets.length}곳${ntfy ? ` · ntfy <code>${esc(ntfy)}</code>` : ''}
    <button class="ghost" id="push-add">이 기기에서 알림 켜기</button><br>
    <b>주문 처리</b> ${acct.usesOrderKey ? '이 기기의 주문 처리 키로 접수·준비 완료·코드 확인을 인증 없이 합니다.' : '지금은 접수·준비 완료·코드 확인마다 지문·얼굴 인증을 합니다.'}
    ${acct.usesOrderKey ? '' : '<button class="ghost" id="ok-add">이 기기에 주문 처리 키 만들기(패스키 서명)</button>'}
    ${foreign ? `<div class="note bad">다른 기기의 주문 처리 키가 등록돼 있습니다${localKey ? '(이 기기의 키와 다름)' : ''}. 계정당 키는 하나라 마지막으로 만든 기기만 인증 없이 처리합니다. 직접 만든 것이 아니면 "관리"에서 지우세요.</div>` : ''}</div>`;
}
function wireDeviceCard(ctx, after) {
  const { reader, acct, storeId } = ctx;
  const onErr = (e) => { $('#err').textContent = e.message; };
  if ($('#push-add')) $('#push-add').onclick = async () => {
    const done = busy($('#push-add'), '구독 중…');
    try {
      const t = await subscribeThisDevice();
      // 같은 구독이 이미 체인에 있으면 칸을 더 쓰지 않는다(칸은 최대 8개, 빼기 없음).
      const onchain = await reader.pushTargets(storeId).catch(() => []);
      if (t.reused && onchain.some((x) => x.e === t.e)) { done(); $('#err').textContent = '이 기기는 이미 알림을 받습니다.'; return; }
      await acct.send([pushTargetCall(reader, storeId, stripReused(t))]);
      after();
    } catch (e) { done(); onErr(e); }
  };
  if ($('#ok-add')) $('#ok-add').onclick = async () => {
    const done = busy($('#ok-add'), '서명 중…');
    try {
      const ok = await createOrderKey(acct.address);
      await acct.send([setOrderKeyCall(acct, ok.x, ok.y)]);
      await acct.setOrderSigner(webCryptoOrderSigner(ok.privateKey));
      after();
    } catch (e) { done(); onErr(e); }
  };
}

async function ordersPage(ctx) {
  const { reader, acct, storeId } = ctx;
  let seen = new Set(JSON.parse(sessionStorage.getItem('zo.seen') || '[]'));
  let device = await deviceCard(ctx).catch(() => '');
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
        <div class="muted">가게 번호 ${storeId} · 손님 주문 페이지 <a href="/s/${storeId}/">/s/${storeId}/</a></div></div>
      ${device}
      ${mirrorConfigCard(ctx.config, storeId, ctx.rawConfig)}
      ${pendingCard(store)}
      ${open.length ? '' : '<div class="card muted">진행 중인 주문이 없습니다.</div>'}
      ${open.map((o, i) => orderCard(o, details[i], now)).join('')}
      <div class="card"><h2>지난 주문</h2><table>${orders.filter((o) => Number(o.status) > 4).map((o) => `<tr><td>#${o.orderId}</td><td>${STATUS[Number(o.status)]}</td><td>${PAYMENT[Number(o.payment)]}</td><td>${Number(o.refundOwedBps) ? `환불 의무 ${Number(o.refundOwedBps) / 100}%${o.refundMarked ? '(표시함)' : ` <button class="ghost" data-act="refunded" data-id="${o.orderId}">PG에서 환불함</button>`}` : ''}</td></tr>`).join('') || '<tr><td class="muted">없음</td></tr>'}</table></div>
      <div id="err" class="bad"></div>`;
    bind(ctx, draw);
    wireCancelLinks(ctx, draw);
    wireDeviceCard(ctx, async () => { device = await deviceCard(ctx); draw(); });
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
  const run = async (btn, label, calls, viaOrderKey = false) => {
    const done = busy(btn, label);
    try { await (viaOrderKey ? acct.sendOrder(calls) : acct.send(calls)); await redraw(); } catch (e) { done(); $('#err').textContent = e.message; }
  };
  app.querySelectorAll('button[data-act]').forEach((b) => {
    const id = BigInt(b.dataset.id);
    b.onclick = async () => {
      const act = b.dataset.act;
      // 접수·준비 완료·코드 확인은 주문 처리 키로(있으면 인증 없음). 거절·취소·노쇼·환불 표시는 패스키로.
      if (act === 'accept') return run(b, '접수 중…', [call(esc_, 'accept', [id, ZERO32])], true);
      if (act === 'ready') return run(b, '처리 중…', [call(esc_, 'markReady', [id])], true);
      if (act === 'reject') { if (confirm('이 주문을 취소할까요? 손님에게 전액 환불(선결제면 PG 환불 의무)로 기록됩니다.')) return run(b, '취소 중…', [call(esc_, 'storeCancel', [id])]); return; }
      if (act === 'noshow') return run(b, '처리 중…', [call(esc_, 'claimNoShow', [id])]);
      if (act === 'refunded') return run(b, '기록 중…', [call(esc_, 'markRefunded', [id, ZERO32])]);
      if (act === 'code') {
        const v = app.querySelector(`input[data-code="${b.dataset.id}"]`).value.trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(v)) { $('#err').textContent = '코드 형식이 아닙니다'; return; }
        return run(b, '확인 중…', [call(esc_, 'submitCode', [id, v])], true);
      }
      if (act === 'scan') return scan(b, app.querySelector(`div[data-scan="${b.dataset.id}"]`), (code) => run(b, '확인 중…', [call(esc_, 'submitCode', [id, code])], true));
    };
  });
}

/** 카메라로 손님 QR을 읽는다(app/src/qr.js: BarcodeDetector가 없으면 jsQR). */
async function scan(btn, box, onCode) {
  try { await scanQr(box, /^0x[0-9a-fA-F]{64}$/, onCode); }
  catch (e) { $('#err').textContent = `${e.message} 손님 화면의 코드를 붙여 넣으세요.`; }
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
    ${served ? '' : mirrorConfigCard(config, storeId, ctx.rawConfig)}
    <h2>주문 처리 키</h2>
    <p class="muted">접수·준비 완료·코드 확인을 지문·얼굴 인증 없이 하게 하는 이 기기 안의 키입니다. 돈이 걸린 일, 취소, 노쇼, 메뉴, 보안 칸은 이 키로 할 수 없습니다.
      휴대폰을 잃어버렸으면 다른 기기에서 패스키로 키를 지우세요.</p>
    <p>${acct.usesOrderKey ? '이 기기의 키가 등록돼 있습니다.' : '이 기기의 키가 등록돼 있지 않습니다.'}
      <button class="ghost" id="ok-clear">등록된 키 지우기(패스키 서명)</button></p>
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
  $('#ok-clear').onclick = () => run($('#ok-clear'), [setOrderKeyCall(acct, ZERO32, ZERO32)]);
  wireCancelLinks(ctx, () => managePage(ctx));
}

main().catch((e) => { app.innerHTML = `<div class="card bad">${esc(e.message)}</div>`; });
