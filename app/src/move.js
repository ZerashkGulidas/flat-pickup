// 계정 옮기기(명세 5.4, 작업기록 3.71·3.102). 손님·가게 공용.
// 패스키는 주문 페이지 주소(도메인)에 묶여, 가게가 주문 페이지 주소를 바꾸면 새 주소에서는 옛 패스키를 쓸 수 없다.
// 그래서 계정(주소, 주문 기록, 가게 소유, 단골 관계)은 그대로 두고 서명하는 패스키만 바꾼다(ZeroAccount.setSigner).
//
// 순서(2026-12-06부터 창끼리 주고받기, 복사·붙여 넣기 없음):
//   ① 새 주소 "옮겨 오기"(/me/move-in, 가게 /store/move-in): 이 주소용 새 패스키를 만든다.
//   ② "옛 주소 열어 서명하기": 옛 주소의 "다른 주소로 옮기기"(?to=새 주소)를 새 창으로 연다. 두 창은 브라우저 안에서 주고받는다(postMessage).
//      브라우저가 보낸 쪽 주소를 보증하므로, 새 주소는 새 공개키를 그 옛 주소 창에만 보내고 옛 주소는 새 주소 창에서 온 공개키만 받는다.
//   ③ 옛 주소에서 서명(setSigner) → 계정 주소와 씨앗을 새 주소 창에만 보낸다 → 새 주소가 팩토리 accountOf로 확인하고 저장한다
//      → 옛 주소는 이 주소의 기록을 지우고 창을 닫는다.
// 옛 주소가 받는 새 주소(작업기록 3.101): 가게가 체인 보안 칸 mirrors에 적은 주문 페이지 주소만. 손님은 적용 중인 목록만,
// 가게 주인은 바뀔 예정인 목록도. 목록에 없는 새 주소로 가게 계정을 옮기려면 사장이 옛 주소 화면에서 새 주소를 직접 적어 확인하고,
// 같은 서명으로 그 주소를 목록 앞에 넣는다. 남이 보낸 링크 하나로 계정(가게 소유·금고·주문 내용 열쇠)을 넘기게 하는 경로를 만들지 않기 위해서다.
// 예전의 코드 복사·붙여 넣기는 뺐다: 코드 1이 어느 주소에서 왔는지 확인할 수 없어 "이 코드를 붙여 넣으세요" 피싱을 막지 못했다.
// 씨앗(root)은 배달 코드(손님)와 주문 내용 복호화 키(가게)의 바탕이라 함께 옮긴다. 새 패스키의 PRF로는 다시 만들 수 없어 이 기기에 저장한다.
import { encodeFunctionData, hexToBytes, bytesToHex } from 'viem';
import { $, esc, busy, showErr } from './ui.js';
import { splitPublicKey } from '../../core/account.mjs';
import { factoryAbi, registryAbi } from '../../core/abi.mjs';
import { canonicalMirror, mirrorStores } from '../../core/order.mjs';

const SET_SIGNER = [{ type: 'function', name: 'setSigner', inputs: [{ type: 'bytes32' }, { type: 'bytes32' }], outputs: [], stateMutability: 'nonpayable' }];
const T = { READY: 'zo-move-ready', KEY: 'zo-move-key', SIGNED: 'zo-move-signed', DONE: 'zo-move-done', FAIL: 'zo-move-fail' };
const PATHS = { store: { in: '/store/move-in', out: '/store/move-out' }, customer: { in: '/me/move-in', out: '/me/move-out' } };
// 옛 주소 화면에서 사장이 직접 적은 새 주소(가게 주인, 목록에 없는 새 주소). 이 브라우저의 옛 주소에만 남고 1시간 뒤에는 다시 적는다.
const TYPED_KEY = 'zo.move.to.v1';
const TYPED_MS = 60 * 60 * 1000;

/** 주문 페이지 주소의 origin. https만(로컬 시험은 http://localhost도). 주소창처럼 "이름.pages.dev"만 적어도 된다. 아니면 null. */
export function siteOrigin(text) {
  let s = String(text || '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    const local = u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || u.hostname === '127.0.0.1';
    return u.protocol === 'https:' || (local && u.protocol === 'http:') ? u.origin : null;
  } catch { return null; }
}
/** 같은 주문 페이지인가. Cloudflare Pages의 배포별·브랜치 주소는 프로젝트 주소로 합친다(canonicalMirror). */
const siteKey = (o) => { try { return canonicalMirror(o)?.origin || o; } catch { return o; } };
const sameSite = (a, b) => Boolean(a && b) && siteKey(a) === siteKey(b);

const linksJson = (hex) => { try { return hex && hex !== '0x' ? JSON.parse(new TextDecoder().decode(hexToBytes(hex))) : null; } catch { return null; } };
async function linksOf(reader, id) {
  const [now, next, at] = await reader.pub.readContract({ ...reader.reg, functionName: 'linksOf', args: [BigInt(id)] });
  return { active: linksJson(now), pending: Number(at) ? linksJson(next) : null };
}

/** 가게들이 체인 보안 칸 mirrors에 적은 주문 페이지 주소(origin). pending이면 바뀔 예정인 목록도 넣는다. 못 읽은 가게는 건너뛴다. */
export async function chainMirrors(reader, storeIds, { pending = true } = {}) {
  const out = [];
  for (const id of storeIds) {
    let l;
    try { l = await linksOf(reader, id); } catch { continue; }
    for (const m of [...(l.active?.mirrors || []), ...(pending ? l.pending?.mirrors || [] : [])]) {
      const o = siteOrigin(m);
      if (o && !out.some((x) => sameSite(x, o))) out.push(o);
    }
  }
  return out;
}

const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a));
const isRoot = (r) => /^0x[0-9a-fA-F]{64}$/.test(String(r));

// 새 주소 쪽 창 주고받기 상태(화면을 다시 그려도 듣기는 한 번만 붙인다)
const inbound = { popup: null, peer: null, onMessage: null };
window.addEventListener('message', (ev) => inbound.onMessage?.(ev));

/**
 * ① ② 새 주소에서 옮겨 오기. who: 'customer' | 'store'. label: 패스키 이름. onDone(): 옮기기를 마친 뒤 부른다(화면 다시 그리기).
 * 옛 주소 후보: 이 미러가 다루는 가게들이 체인에 적은 주문 페이지 주소(이 주소 빼고). 가게 주인은 새 주소에 아직 가게번호가 없을 수 있어
 * 옛 주소를 직접 적을 수 있다(링크의 ?from=이 채워 둔다). 받는 값은 옛 주소 창에서 온 것만 받고 체인에서 다시 확인한다.
 */
export async function moveInPage(app, { wallets, label, reader, config, who = 'customer', onDone }) {
  const w = wallets.load();
  if (w && !w.pendingMove) {
    app.innerHTML = '<div class="card"><h1>계정 옮겨 오기</h1><p>이 휴대폰에는 이 주소의 계정이 이미 있습니다. 옮겨 오려면 먼저 이 주소에서 쓰던 계정이 없어야 합니다.</p></div>';
    return;
  }
  const hint = siteOrigin(new URLSearchParams(location.search).get('from'));
  let cands = [];
  try { cands = (await chainMirrors(reader, mirrorStores(config))).filter((o) => !sameSite(o, location.origin)); } catch {}
  const pick = cands.find((o) => sameSite(o, hint)) || cands[0] || null;
  const typed = who === 'store';
  const fromUi = typed
    ? `<label class="text">옛 주문 페이지 주소 <input id="from" inputmode="url" autocapitalize="off" value="${esc(pick || hint || '')}" placeholder="가게이름.pages.dev"></label>`
    : cands.length > 1
      ? cands.map((o) => `<label class="choice"><input type="radio" name="from" value="${esc(o)}" ${o === pick ? 'checked' : ''}> ${esc(o)}</label>`).join('')
      : cands.length
        ? `<p>옛 주소: <b>${esc(pick)}</b></p>`
        : '<p class="note">이 주소의 가게가 체인에 적은 다른 주문 페이지 주소가 없습니다. 가게가 새 주소를 적은 뒤(손님 보호 대기 뒤 적용) 다시 오세요.</p>';
  app.innerHTML = `<div class="card"><h1>다른 주소에서 쓰던 계정 옮겨 오기</h1>
    <p class="muted small">가게가 주문 페이지 주소를 바꿨을 때 씁니다. 주문 기록, 가게, 단골 관계가 그대로 이어집니다. 이 주소에서 패스키를 만들고, 옛 주소를 새 창으로 열어 서명하면 끝납니다. 옛 주소를 쓰던 브라우저에서 여세요.</p>
    <h2><span class="stepno">1</span>이 주소용 패스키 만들기</h2>
    ${w ? '<p class="good">✓ 만들었습니다</p>' : '<button class="wide" id="mk">이 주소용 패스키 만들기(지문·얼굴 인증)</button>'}
    <h2><span class="stepno">2</span>옛 주소에서 서명하기</h2>
    ${fromUi}
    <button class="wide" id="open-old" ${w && (typed || cands.length) ? '' : 'disabled'}>옛 주소 열어 서명하기</button>
    <p id="move-state" class="muted small"></p>
    <div id="err" class="bad"></div></div>`;
  const state = (t) => { $('#move-state').textContent = t; };
  if ($('#mk')) $('#mk').onclick = async () => {
    const done = busy($('#mk'), '패스키 만드는 중…');
    try { await wallets.create(label); wallets.update({ pendingMove: true }); await moveInPage(app, { wallets, label, reader, config, who, onDone }); }
    catch (e) { done(); showErr(e); }
  };

  // 옛 주소가 서명한 뒤 보낸 계정 주소·씨앗: 이 기기의 새 패스키가 그 계정의 서명자로 체인에 적혔는지 본다(RPC가 늦을 수 있어 몇 번).
  async function finish(a, r) {
    if (!isAddr(a) || !isRoot(r)) throw new Error('옛 주소에서 받은 값의 형식이 맞지 않습니다.');
    const [qx, qy] = splitPublicKey(wallets.load().publicKey);
    for (let i = 0; ; i++) {
      const mapped = await reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'accountOf', args: [qx, qy] }).catch(() => null);
      if (mapped && mapped.toLowerCase() === String(a).toLowerCase()) break;
      if (i >= 9) throw new Error('옛 주소의 서명이 체인에서 아직 보이지 않습니다. 잠시 뒤 "옛 주소 열어 서명하기"를 다시 누르세요.');
      await new Promise((res) => setTimeout(res, 1500));
    }
    wallets.update({ address: a, root: r, rootSource: 'moved', factory: config.factory, pendingMove: undefined });
  }

  inbound.onMessage = async (ev) => {
    const { popup } = inbound;
    if (!popup || ev.source !== popup || !sameSite(ev.origin, inbound.peer)) return;
    inbound.peer = ev.origin; // 배포별 주소로 열렸으면 그 주소로 답한다(같은 프로젝트)
    const d = ev.data || {};
    if (d.t === T.READY) popup.postMessage({ t: T.KEY, k: wallets.load().publicKey }, ev.origin);
    else if (d.t === T.FAIL) { state(''); $('#err').textContent = String(d.msg || '옛 주소에서 옮기지 못했습니다.'); }
    else if (d.t === T.SIGNED) {
      state('확인하는 중…');
      try { await finish(d.a, d.r); } catch (e) { state(''); showErr(e); return; }
      popup.postMessage({ t: T.DONE }, ev.origin);
      inbound.popup = null;
      onDone();
    }
  };
  $('#open-old').onclick = () => {
    $('#err').textContent = '';
    const from = typed ? siteOrigin($('#from').value) : (document.querySelector('input[name="from"]:checked')?.value || pick);
    if (!from) { $('#err').textContent = typed ? '옛 주문 페이지 주소를 적으세요(예: 가게이름.pages.dev).' : '옛 주소를 고르세요.'; return; }
    if (sameSite(from, location.origin)) { $('#err').textContent = '지금 이 주소입니다. 옛 주소를 적으세요.'; return; }
    const popup = window.open(`${from}${PATHS[who].out}?to=${encodeURIComponent(location.origin)}`, 'zo-move');
    if (!popup) { $('#err').textContent = '새 창이 막혔습니다. 브라우저에서 이 주소의 팝업을 허용한 뒤 다시 누르세요.'; return; }
    Object.assign(inbound, { popup, peer: from });
    state(`옛 주소 창(${from})에서 "옮기기"를 누르세요. 서명이 끝나면 이 화면이 이어집니다.`);
  };
}

/**
 * ③ 옛 주소에서 다른 주소로 옮기기. acct: 지금 계정(connect 결과). storeId: 가스를 낼 가게 금고(가게는 자기 가게, 손님은 정산한 가게).
 * ?to=새 주소이고 새 주소 창이 열었으면 그 창과 주고받는다. 아니면 옮겨 갈 수 있는 새 주소를 보이고 거기서 시작하게 한다.
 */
export async function moveOutPage(app, { wallets, acct, storeId, who, reader, config }) {
  const owner = who === 'store';
  const ids = owner ? [storeId] : mirrorStores(config);
  // 옮겨 갈 수 있는 새 주소: 가게가 체인에 적은 주문 페이지 주소. 손님은 적용 중인 것만(가게가 취소할 수 있는 대기 중 변경으로는 옮기지 않는다).
  const allowed = (await chainMirrors(reader, ids, { pending: owner })).filter((o) => !sameSite(o, location.origin));
  const to = siteOrigin(new URLSearchParams(location.search).get('to'));
  const opener = window.opener;
  const typedBefore = () => { try { const t = JSON.parse(localStorage.getItem(TYPED_KEY)); return t && Date.now() - t.at < TYPED_MS ? t.to : null; } catch { return null; } };
  // 'ok': 목록에 있다. 'type': 가게 주인이 새 주소를 직접 적어 확인하면 같은 서명으로 목록에 넣는다. 'no': 옮기지 않는다.
  const verdict = (o) => (allowed.some((x) => sameSite(x, o)) ? 'ok' : owner ? 'type' : 'no');
  const notListed = (o) => `${esc(o)}는 가게가 체인에 적은 주문 페이지 주소가 아닙니다. 가게가 알려 준 새 주소인지 확인하세요. 이 계정은 옮기지 않았습니다.`;
  const caution = owner ? ' 주문 처리 키(인증 없이 접수)는 지워지니 새 주소에서 다시 설정하세요.' : '';

  if (!to || !opener) {
    const start = (o) => `${o}${PATHS[who].in}?from=${encodeURIComponent(location.origin)}`;
    app.innerHTML = `<div class="card"><h1>다른 주소로 옮기기</h1>
      <p class="muted small">가게가 주문 페이지 주소를 바꿨을 때, 이 계정(주문 기록, 가게, 단골 관계)을 새 주소의 패스키로 옮깁니다. 새 주소에서 시작합니다: 새 주소에서 패스키를 만들고 이 주소를 새 창으로 열어 서명합니다.${caution}</p>
      ${to ? '<p class="note">새 주소 화면의 "옛 주소 열어 서명하기"로 이 화면을 여세요.</p>' : ''}
      ${allowed.length ? allowed.map((o) => `<p><a class="button wide" href="${esc(start(o))}">${esc(o)}에서 옮겨 오기 시작</a></p>`).join('')
        : `<p class="note">${owner ? '가게가 적은 다른 주문 페이지 주소가 없습니다.' : '가게가 적은 다른 주문 페이지 주소가 아직 없습니다. 가게가 새 주소를 적으면(손님 보호 대기 뒤 적용) 여기에 나옵니다.'}</p>`}
      ${owner ? `<h3>목록에 없는 새 주소</h3>
        <p class="muted small">새 Cloudflare 프로젝트 주소를 직접 적으세요. 남이 보낸 링크로 가게 계정을 넘기지 않도록, 목록에 없는 주소는 여기서 사장이 적은 주소로만 옮깁니다(1시간 동안). 옮길 때 같은 서명으로 가게 주소 목록 앞에 넣습니다.</p>
        <label class="text">새 주문 페이지 주소 <input id="new-to" inputmode="url" autocapitalize="off" placeholder="새이름.pages.dev"></label>
        <button class="wide" id="go-new">새 주소에서 옮겨 오기 시작</button>` : ''}
      <div id="err" class="bad"></div></div>`;
    if ($('#go-new')) $('#go-new').onclick = () => {
      const o = siteOrigin($('#new-to').value);
      if (!o) { $('#err').textContent = '새 주소를 적으세요(예: 새이름.pages.dev).'; return; }
      if (sameSite(o, location.origin)) { $('#err').textContent = '지금 이 주소입니다.'; return; }
      localStorage.setItem(TYPED_KEY, JSON.stringify({ to: o, at: Date.now() }));
      location.href = start(o);
    };
    return;
  }

  // 새 주소 창이 연 창
  const post = (msg) => { try { opener.postMessage(msg, to); } catch {} };
  const v = verdict(to);
  if (v === 'no') {
    app.innerHTML = `<div class="card"><h1>다른 주소로 옮기기</h1><p class="bad">${notListed(to)}</p></div>`;
    post({ t: T.FAIL, msg: `${to}는 가게가 체인에 적은 주문 페이지 주소가 아니어서 옛 주소가 옮기지 않았습니다.` });
    return;
  }
  const preTyped = v === 'type' && sameSite(typedBefore(), to);
  app.innerHTML = `<div class="card"><h1>계정을 새 주소로 옮기기</h1>
    <p>이 ${owner ? '가게 ' : ''}계정을 <b>${esc(to)}</b>로 옮깁니다. 서명하면 이 주소에서는 더 쓸 수 없고 새 주소의 패스키로만 씁니다.${caution}</p>
    ${v === 'type' ? `<p class="note">이 새 주소는 아직 가게가 적은 주문 페이지 주소 목록에 없습니다. 같은 서명으로 목록 앞에 넣습니다(손님 보호 대기 뒤 적용).</p>
      ${preTyped ? '<p class="good small">✓ 이 주소 화면에서 직접 적은 새 주소와 같습니다</p>' : '<p class="muted small">남이 보낸 링크로 가게 계정을 넘기지 않도록 새 주소를 직접 적어 확인하세요.</p><label class="text">새 주소 <input id="typed" inputmode="url" autocapitalize="off" placeholder="새이름.pages.dev"></label>'}` : ''}
    <button class="wide" id="sign" disabled>새 주소 창을 기다리는 중…</button>
    <p id="move-state" class="muted small"></p>
    <div id="err" class="bad"></div></div>`;
  let key = null;
  let finished = false;
  const ready = setInterval(() => post({ t: T.READY }), 700);
  post({ t: T.READY });
  window.addEventListener('message', (ev) => {
    if (ev.source !== opener || ev.origin !== to) return;
    const d = ev.data || {};
    if (d.t === T.KEY && !key && !finished) {
      try { key = splitPublicKey(d.k); } catch { return; }
      clearInterval(ready);
      const b = $('#sign');
      b.disabled = false;
      b.textContent = '새 주소로 옮기기(지문·얼굴 인증)';
    } else if (d.t === T.DONE && finished) {
      // 새 주소가 확인하고 저장했다. 이 주소의 패스키로는 더 서명할 수 없으니 기록을 지우고 창을 닫는다.
      wallets.forget();
      try { localStorage.removeItem(TYPED_KEY); } catch {}
      $('#move-state').textContent = '다 옮겼습니다. 이 창을 닫습니다.';
      setTimeout(() => window.close(), 800);
    }
  });
  $('#sign').onclick = async () => {
    $('#err').textContent = '';
    if (!key) return;
    const calls = [];
    if (v === 'type') {
      if (!preTyped && !sameSite(siteOrigin($('#typed')?.value), to)) { $('#err').textContent = `새 주소를 직접 적어 확인하세요. 적은 주소가 ${to}와 다릅니다.`; return; }
      calls.push(await addMirrorCall(reader, storeId, to));
    }
    const done = busy($('#sign'), '서명하는 중…');
    try {
      // 이미 그 패스키로 옮긴 계정이면(서명 뒤 창이 끊긴 경우, 작업기록 3.98) 다시 서명하지 않고 값만 다시 보낸다.
      const now = await reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'accountOf', args: key }).catch(() => null);
      if (String(now).toLowerCase() !== String(acct.address).toLowerCase()) calls.push({ to: acct.address, data: encodeFunctionData({ abi: SET_SIGNER, functionName: 'setSigner', args: key }) });
      if (calls.length) await acct.send(calls, { storeId });
      finished = true;
      $('#sign').remove();
      $('#move-state').textContent = '옮겼습니다. 새 주소 창이 확인하면 이 창은 닫힙니다.';
      post({ t: T.SIGNED, a: acct.address, r: wallets.load().root });
    } catch (e) { done(); showErr(e); }
  };
}

/** 가게 주소 목록(보안 칸 mirrors) 앞에 새 주소를 넣는 호출. 다른 칸은 바뀔 예정인 값이 있으면 그것을 이어 쓴다(지우지 않는다). */
async function addMirrorCall(reader, storeId, to) {
  const l = await linksOf(reader, storeId);
  const base = l.pending || l.active || {};
  const mirrors = [to, ...(base.mirrors || []).filter((m) => !sameSite(m, to))].slice(0, 4);
  return { to: reader.reg.address, data: encodeFunctionData({ abi: registryAbi, functionName: 'setLinks', args: [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify({ ...base, mirrors })))] }) };
}

/** 옛 주소에 옮길 계정이 없을 때. 새 주소 창이 열었으면 그 창에도 알린다(새 주소 화면에 까닭이 보인다). */
export function moveOutMissing(app, msg) {
  app.innerHTML = `<div class="card"><h1>다른 주소로 옮기기</h1><p>${esc(msg)}</p></div>`;
  const to = siteOrigin(new URLSearchParams(location.search).get('to'));
  if (to && window.opener) { try { window.opener.postMessage({ t: T.FAIL, msg: `옛 주소: ${msg}` }, to); } catch {} }
}
