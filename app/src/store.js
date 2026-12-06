// 가게 웹앱(명세 5.2). G1 등록, G2 주문(접수 1회), G3 준비 완료, G4 코드 확인(QR 스캔), G5 예외, G6 관리.
// 주문 내용은 가게 패스키의 PRF에서 만든 키로만 풀린다. 총액은 손님 페이지와 같은 코드(core/order.mjs)로 다시 계산한다.
import { bytesToHex, encodeFunctionData, toHex, formatEther, formatGwei, parseGwei, parseEther } from 'viem';
import { capStatus } from '../../core/account.mjs';
import { priceLines, decodeContent, orderHash, STATUS, PAYMENT, RECOMMENDED, servesStore, mirrorStores, mirrorKey, canonicalMirror, splitLinks, LINK_NAMES, checkDraft, cleanMenu, checkLinks } from '../../core/order.mjs';
import { subscribeThisDevice, existingDeviceTarget } from '../../core/webpush.mjs';
import { createOrderKey, orderSignerFor, loadOrderKey, webCryptoOrderSigner } from './orderkey.js';
import { scanQr } from './qr.js';
import { VAULT_LOW_WEI } from '../../core/alert.mjs';
import { moveInPage, moveOutPage } from './move.js';
import { unseal, keyPairFromSeed } from '../../core/seal.mjs';
import { registryAbi, escrowAbi, vaultAbi } from '../../core/abi.mjs';
import QRCode from 'qrcode';
import { walletStore, connect, readFactoryAddressWith, checkWallet } from './wallet.js';
import { $, esc, won, kst, left, hm, loadConfig, resetConfig, busy, showErr, friendly } from './ui.js';
import { PAGE_BUILD_PATH } from '../../core/page-build.mjs';
import { regionOf, geoField, parseLatLng } from '../../core/near.mjs';
import { mountMenuForm } from './menu-form.js';
import { mountBackup, needsBackup, seedFromPasskey } from './backup.js';

/** 이 미러가 내는 주문 페이지 빌드 해시(/page-build.json, 명세 8.2). 없으면 null. */
async function mirrorPageHash() {
  try { const r = await fetch(PAGE_BUILD_PATH, { cache: 'no-store' }); return r.ok ? (await r.json()).hash : null; } catch { return null; }
}

const app = $('#app');
let BRAND = {}; // 미러의 brand.json(loadConfig가 읽는다)
// 손님에게 불리한 변경의 대기 시간(StoreRegistry.getBounds().unfavorableDelay). 본판은 7일, 리허설판은 0(바로, 작업기록 3.89)
const D = { on: true, after: '7일 뒤', at: '7일 뒤에', cancel: ' 그 사이 취소할 수 있습니다.' };
function setDelay(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n)) return;
  const t = n % 86400 === 0 ? `${n / 86400}일` : n % 3600 === 0 ? `${n / 3600}시간` : `${Math.max(1, Math.round(n / 60))}분`;
  Object.assign(D, n === 0 ? { on: false, after: '바로', at: '바로', cancel: '' } : { on: true, after: `${t} 뒤`, at: `${t} 뒤에`, cancel: ' 그 사이 취소할 수 있습니다.' });
}
const wallets = walletStore('store', { rpName: () => BRAND.name });
// 이 기기의 가게번호 기록: { registry, id }(앞 판은 번호만 적었다). 열 때마다 그 레지스트리에서 이 계정의 가게인지 확인한다(작업기록 3.100).
const STORE_KEY = 'zo.store.id.v1';
const sameAddr = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
function loadStoreRec() {
  const raw = localStorage.getItem(STORE_KEY);
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return { id: Number(raw) };
  try { const r = JSON.parse(raw); return Number(r?.id) > 0 ? { registry: r.registry, id: Number(r.id) } : null; } catch { return null; }
}
const saveStoreRec = (config, id) => localStorage.setItem(STORE_KEY, JSON.stringify({ registry: config.registry, id: Number(id) }));
/**
 * 이 계정의 가게번호. 기록이 있으면 지금 레지스트리에서 그 가게의 주인이 이 계정인지 보고, 아니면 버리고 체인에서 다시 찾는다.
 * 같은 미러 주소에 새 버전 컨트랙트판을 올리면 옛 레지스트리의 번호가 남아 있다(리허설 재배포에서 찾음). 지갑을 바꿨을 때도 같다.
 */
async function myStoreId(config, reader, account) {
  const rec = loadStoreRec();
  if (rec && (!rec.registry || sameAddr(rec.registry, config.registry))) {
    const owner = await reader.pub.readContract({ ...reader.reg, functionName: 'ownerOf', args: [BigInt(rec.id)] });
    if (sameAddr(owner, account)) {
      if (!rec.registry) saveStoreRec(config, rec.id);
      return rec.id;
    }
  }
  if (rec) localStorage.removeItem(STORE_KEY);
  const mine = await reader.pub.readContract({ ...reader.reg, functionName: 'storesOf', args: [account] });
  const id = Number(mine.at(-1) ?? 0);
  if (id) saveStoreRec(config, id);
  return id;
}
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
  try { setDelay((await reader.pub.readContract({ ...reader.reg, functionName: 'getBounds' })).unfavorableDelay); } catch {}
  const w = await checkWallet(wallets, reader, config);
  // 계정 옮겨 오기(작업기록 3.71): 가게가 주문 페이지 주소를 바꿨을 때 새 주소에서 옛 계정을 이어 쓴다.
  if (location.pathname.startsWith('/store/move-in') || w?.pendingMove) {
    return moveInPage(app, { wallets, label: `${BRAND.name || location.hostname} 가게`, reader, config, onDone: () => { localStorage.removeItem(STORE_KEY); location.replace('/store'); } });
  }
  // 처음 온 사장은 바로 등록 화면을 본다(리허설 #1, 작업기록 3.64).
  if (!w) return registerPage(config, reader, null, null);
  let acct = await connect(config, reader, w);
  const keys = await keyPairFromSeed(w.root);
  let storeId = await myStoreId(config, reader, acct.address);
  if (location.pathname.startsWith('/store/backup')) {
    if (storeId) acct = await connect(config, reader, w, { storeId, storeOwner: true });
    return backupPage({ config, reader, acct, keys, storeId });
  }
  if (!storeId) return registerPage(config, reader, acct, keys);
  // 등록 뒤의 모든 작업은 이 가게 금고가 낸다(작업기록 3.69)
  acct = await connect(config, reader, w, { storeId, storeOwner: true });
  // 이 기기의 주문 처리 키가 체인에 등록된 키와 같으면 접수·준비 완료·코드 확인은 인증 없이 그 키로 보낸다(작업기록 3.62).
  try { const signer = await orderSignerFor(acct.address, reader); if (signer) await acct.setOrderSigner(signer); } catch {}
  const ctx = { config, rawConfig, reader, acct, keys, storeId };
  if (location.pathname.startsWith('/store/move-out')) return moveOutPage(app, { wallets, acct, storeId, who: 'store', reader, config });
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

/** 초안 JSON을 사장이 읽을 표로. 형식이 틀리면 무엇이 틀렸는지. opts.forUpdate: 관리 화면의 메뉴 바꾸기(보안 칸 항목은 여기서 바뀌지 않는다). */
function draftPreview(text, { forUpdate = false } = {}) {
  if (!text.trim()) return '';
  let d;
  try { d = JSON.parse(text); } catch { return '<div class="note bad">초안 형식이 맞지 않습니다. AI가 준 한 줄(중괄호 {로 시작)만 그대로 붙여 넣었는지 확인하세요.</div>'; }
  const check = checkDraft(d);
  const items = d.items || [];
  const groups = new Map((d.optGroups || []).map((g) => [g.id, g]));
  const price = (id) => d.prices?.items?.[id];
  const optPrice = (id) => d.prices?.opts?.[id] ?? 0;
  const missing = items.filter((i) => !(price(i.id) > 0)).map((i) => i.name);
  const rows = items.map((i) => {
    const opts = (i.opt || []).map((gid) => groups.get(gid)).filter(Boolean)
      .map((g) => `${esc(g.name)}: ${g.opts.map((o) => `${esc(o.name)}${optPrice(o.id) ? ` +${won(optPrice(o.id))}` : ''}`).join(', ')}`).join('<br>');
    return `<tr><td>${esc(i.name)}${i.desc ? `<div class="muted small">${esc(i.desc)}</div>` : ''}${opts ? `<div class="small">${opts}</div>` : ''}</td><td class="num">${price(i.id) > 0 ? won(price(i.id)) : '<b class="bad">없음</b>'}</td></tr>`;
  }).join('');
  const s = d.seller || {};
  const warn = [];
  if (forUpdate) {
    const sec = Object.keys(LINK_NAMES).filter((k) => d[k] != null && k !== 'mirrors');
    if (sec.length || s.tel) warn.push(`${[...sec.map((k) => LINK_NAMES[k]), ...(s.tel ? ['전화'] : [])].join(', ')}은(는) 여기서 바뀌지 않습니다. 아래 "연락처·결제 링크"에서 바꾸세요.`);
  } else {
    if (d.payLink) warn.push(`카드 결제 링크 <code>${esc(d.payLink)}</code>가 들어 있습니다. 가게가 계약한 PG의 링크가 맞는지 확인하세요. 모르는 링크면 등록하지 마세요(돈이 다른 곳으로 갈 수 있습니다).`);
    if (d.mirrors || d.mirror) warn.push('주문 페이지 주소가 들어 있습니다. 지금 이 주소가 아니면 AI에게 빼 달라고 하세요.');
    if (d.notify) warn.push('알림 앱(ntfy) 주제가 들어 있습니다. 직접 정한 것이 아니면 AI에게 빼 달라고 하세요.');
  }
  // 보안 칸(결제 링크·프로필·주소)은 https만(작업기록 3.98). 등록 초안에서만 본다(메뉴 바꾸기에서는 보안 칸이 바뀌지 않는다).
  if (!forUpdate) { try { check.errors.push(...checkLinks(splitLinks(cleanMenu(d), { mirrors: [location.origin] }).links, { origin: location.origin })); } catch {} }
  const errs = check.errors.map((e) => `<div class="note bad">고쳐야 함: ${esc(e)}</div>`).join('');
  const warns = check.warnings.map((w) => `<div class="note">${esc(w)}</div>`).join('');
  if (missing.length && !check.errors.length) warn.push(`가격이 없는 메뉴: ${esc(missing.join(', '))}`);
  return errs + warns + `<div class="card small"><div class="muted small">${forUpdate ? '저장될 메뉴' : '등록될 내용'}(이 표가 맞는지 보세요)</div>
    <b>${esc(s.name || '(상호 없음)')}</b> ${s.addr ? `· ${esc(s.addr)}` : ''}${s.bizNo ? ` · 사업자 ${esc(s.bizNo)}` : ''}${d.cuisine ? ` · ${esc(d.cuisine)}` : ''}
    <table>${rows || '<tr><td class="muted">메뉴 없음</td></tr>'}</table>
    ${warn.map((w) => `<div class="note bad">${w}</div>`).join('')}</div>`;
}

// 가게 금고(작업기록 3.69): 등록 때 가게 계정 주소로 Base ETH를 보내 두면, 등록 서명 한 번에 가스를 내고 남은 돈을 금고에 넣는다.
// 금액은 예시값이다. 주문 1건(손님 주문 + 가게 세 동작)이 약 0.00001 ETH(작업기록 3.32 시험넷 실측, 추정).
const VAULT_MIN_WEI = 200_000_000_000_000n; // 0.0002 ETH: 등록 가스 + 주문 십여 건
const VAULT_SUGGEST_ETH = '0.003'; // 주문 약 300건
const ordersLeft = (wei) => Number(wei / 10_000_000_000_000n);
const vaultDepositCall = (config, storeId, value) => ({ to: config.gasFund, value, data: encodeFunctionData({ abi: vaultAbi, functionName: 'deposit', args: [BigInt(storeId)] }) });
const ethText = (wei) => `${Number(formatEther(wei)).toLocaleString('ko-KR', { maximumFractionDigits: 6 })} ETH`;

/** 가게 계정 주소 칸: 주소, 복사 버튼, QR, 잔액(5초마다 새로 읽음). onBalance(잔액)를 부른다. 멈추는 함수를 돌려준다. */
function fundBox(box, reader, address, onBalance) {
  box.innerHTML = `<div class="note"><b>이 주소로 Base 네트워크 ETH를 보내 주세요</b>
    <p class="small"><code id="acct-addr">${esc(address)}</code></p>
    <p><button class="ghost small" id="copy-addr">주소 복사</button> <span id="copy-state" class="muted small"></span></p>
    <img id="addr-qr" alt="가게 계정 주소 QR" width="180" height="180">
    <ul class="small">
      <li>거래소 출금 화면에서 <b>네트워크는 Base</b>를 고르세요. 다른 네트워크로 보내면 받지 못합니다. ETH의 네트워크 목록에 Base가 없는 거래소가 많으니, 없으면 등록 도우미(AI)에게 물어보세요.</li>
      <li>최소 ${ethText(VAULT_MIN_WEI)}, 권장 ${VAULT_SUGGEST_ETH} ETH(주문 약 ${ordersLeft(BigInt(Number(VAULT_SUGGEST_ETH) * 1e18))}건분, 추정). 손님 주문 기록 비용(가스)으로만 쓰이고, 수수료가 아닙니다.</li>
      <li>가족·단골이 대신 보내도 됩니다. 나중에 관리 화면에서 더 채우거나 꺼낼 수 있습니다.</li></ul>
    <p>지금 이 주소의 잔액: <b id="bal">확인 중…</b></p></div>`;
  QRCode.toDataURL(address, { margin: 1, width: 180 }).then((u) => { const i = box.querySelector('#addr-qr'); if (i) i.src = u; }).catch(() => {});
  box.querySelector('#copy-addr').onclick = async () => {
    try { await navigator.clipboard.writeText(address); box.querySelector('#copy-state').textContent = '복사했습니다'; }
    catch { box.querySelector('#copy-state').textContent = '주소를 길게 눌러 복사하세요'; }
  };
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try { const b = await reader.pub.getBalance({ address }); const el = box.querySelector('#bal'); if (el) el.textContent = ethText(b); onBalance(b); } catch {}
    if (!stopped) setTimeout(tick, 5000);
  };
  tick();
  return () => { stopped = true; };
}

// ---------- 가게 금고의 가스 값 상한(작업기록 3.99) ----------
// 금고가 대신 내는 가스의 상한은 배포 기본값이 있고, 가게가 바꿀 수 있다(0은 기본값). 수수료가 상한을 넘으면 손님 주문과 접수가 멈추므로
// 사장이 올린다. 주인의 패스키 작업은 금고가 가격 상한을 보지 않아 올리는 작업 자체는 막히지 않는다.
const CAP_MAX = { maxFeePerGas: 2n ** 64n - 1n, maxPriorityFeePerGas: 2n ** 64n - 1n, maxPreVerificationGas: 2n ** 32n - 1n, dailyBudget: 2n ** 96n - 1n };
const CAP_KEYS = ['maxFeePerGas', 'maxPriorityFeePerGas', 'maxPreVerificationGas', 'dailyBudget'];
const gweiText = (wei) => `${Number(formatGwei(wei)).toLocaleString('ko-KR', { maximumFractionDigits: 6 })} gwei`;
const capText = { maxFeePerGas: gweiText, maxPriorityFeePerGas: gweiText, maxPreVerificationGas: (v) => Number(v).toLocaleString('ko-KR'), dailyBudget: ethText };
const CAP_NAMES = { maxFeePerGas: '가스 가격', maxPriorityFeePerGas: '우선 수수료', maxPreVerificationGas: '자료 가스(preVerificationGas)', dailyBudget: '하루 대납액' };
const setCapsCall = (config, storeId, c) => ({ to: config.gasFund, data: encodeFunctionData({ abi: vaultAbi, functionName: 'setCaps',
  args: [BigInt(storeId), c.maxFeePerGas, c.maxPriorityFeePerGas, Number(c.maxPreVerificationGas), c.dailyBudget] }) });

/** 지금 Base 가스 값(체인 추정: 기본 수수료 × 1.2 + 우선 수수료). 못 읽으면 null. */
async function chainFees(reader) {
  try { const f = await reader.pub.estimateFeesPerGas(); return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas }; } catch { return null; }
}

/** 주문 화면 맨 위 알림: 지금 가스 값이 금고 상한을 넘었으면. 5분에 한 번만 읽는다. */
function capWarning(reader, storeId) {
  let at = 0;
  let html = '';
  return async () => {
    if (Date.now() - at < 300_000) return html;
    at = Date.now();
    const [lim, fees] = await Promise.all([reader.vaultLimits(storeId).catch(() => null), chainFees(reader)]);
    html = lim && fees && capStatus(fees, lim).status === 'over'
      ? `<div class="card note bad" id="caps-over"><b>지금 Base 가스 값이 이 가게 금고의 상한보다 높습니다.</b> 손님 주문과 접수가 멈춥니다. 수수료가 내려갈 때까지 기다리거나 상한을 올리세요.
        <p><a class="button" href="/store/manage#caps">상한 올리기</a></p></div>` : '';
    return html;
  };
}

/** 관리 화면의 상한 칸: 지금 상한·기본값·지금 가스 값, 올리기, 기본값으로 되돌리기, 직접 적기. run(버튼, 호출, 알림)으로 보낸다. */
async function capsBox(ctx, box, run) {
  const { reader, storeId, config } = ctx;
  const lim = await reader.vaultLimits(storeId, { full: true }).catch(() => null);
  if (!lim) { box.innerHTML = '<p class="muted">이 배포의 금고는 상한을 바꿀 수 없습니다(배포 때 정한 값 고정).</p>'; return; }
  const fees = await chainFees(reader);
  const st = fees ? capStatus(fees, lim) : null;
  const raised = CAP_KEYS.some((k) => lim.chosen[k] > 0n);
  const lowNow = fees && raised && capStatus(fees, lim.defaults).ratio < 0.25; // 기본 상한의 1/4 밑이면 되돌려도 된다
  // 올리기: 누를 때마다 두 배, 기본값보다는 작지 않게. 가스 가격·우선 수수료는 지금 가스 값의 네 배보다 작지 않게(한 번에 풀리고 바로 "절반 넘음"이 되지 않게)
  const big = (...v) => v.reduce((a, b) => (a > b ? a : b));
  const up = Object.fromEntries(CAP_KEYS.map((k) => [k, big(lim[k] * 2n, lim.defaults[k], fees && fees[k] ? fees[k] * 4n : 0n)]));
  for (const k of CAP_KEYS) if (up[k] > CAP_MAX[k]) up[k] = CAP_MAX[k];
  if (up.maxPriorityFeePerGas > up.maxFeePerGas) up.maxPriorityFeePerGas = up.maxFeePerGas;
  const reserveText = (budget, reserve) => `${ethText(budget)}<br><span class="muted">가게 몫 ${ethText(reserve)}</span>`;
  const row = (k) => `<tr><td>${CAP_NAMES[k]}</td>
    <td>${k === 'dailyBudget' ? reserveText(lim.dailyBudget, lim.reserve) : capText[k](lim[k])}${lim.chosen[k] > 0n ? '' : ' <span class="muted">(기본값)</span>'}</td>
    <td class="muted">${k === 'dailyBudget' ? reserveText(lim.defaults.dailyBudget, lim.defaults.reserve) : capText[k](lim.defaults[k])}</td>
    <td>${k === 'maxPreVerificationGas' || k === 'dailyBudget' || !fees ? '<span class="muted">-</span>' : capText[k](fees[k])}</td></tr>`;
  const note = !fees ? '<div class="note">지금 가스 값을 읽지 못했습니다. 잠시 뒤 다시 열어 보세요.</div>'
    : st.status === 'over' ? '<div class="note bad" id="caps-state"><b>지금 Base 가스 값이 이 금고의 상한보다 높습니다.</b> 손님 주문과 접수가 멈춥니다. 아래 "올리기"를 누르세요.</div>'
    : st.status === 'near' ? '<div class="note" id="caps-state">지금 가스 값이 상한의 절반을 넘었습니다. 더 오르면 손님 주문이 멈출 수 있습니다.</div>'
    : lowNow ? '<div class="note good" id="caps-state">지금 가스 값이 기본 상한보다 많이 낮습니다. 올려 둔 상한은 기본값으로 되돌려도 됩니다.</div>'
    : '<div class="muted" id="caps-state">지금 가스 값은 상한 안입니다.</div>';
  const inp = (k, unit, v) => `<label>${CAP_NAMES[k]} <span><input id="cap-${k}" inputmode="decimal" value="${v}" placeholder="기본값">${unit}</span></label>`;
  box.innerHTML = `${note}
    <table class="small"><tr><th></th><th>지금 상한</th><th>기본값</th><th>지금 Base</th></tr>${CAP_KEYS.map(row).join('')}</table>
    <p class="small">올리면: ${CAP_KEYS.map((k) => `${CAP_NAMES[k]} ${capText[k](up[k])}`).join(', ')}</p>
    <p><button id="caps-up">상한 올리기(지문·얼굴 인증)</button>${raised ? ' <button class="ghost" id="caps-reset">기본값으로 되돌리기</button>' : ''}</p>
    <details id="caps-edit"><summary>직접 적기</summary>
      <p class="muted small">비운 칸은 기본값을 씁니다. 우선 수수료는 가스 가격보다 클 수 없습니다.</p>
      <div class="form">${inp('maxFeePerGas', 'gwei', lim.chosen.maxFeePerGas ? formatGwei(lim.chosen.maxFeePerGas) : '')}
        ${inp('maxPriorityFeePerGas', 'gwei', lim.chosen.maxPriorityFeePerGas ? formatGwei(lim.chosen.maxPriorityFeePerGas) : '')}
        ${inp('maxPreVerificationGas', '', lim.chosen.maxPreVerificationGas ? String(lim.chosen.maxPreVerificationGas) : '')}
        ${inp('dailyBudget', 'ETH', lim.chosen.dailyBudget ? formatEther(lim.chosen.dailyBudget) : '')}</div>
      <button class="ghost" id="caps-save">이 값으로 저장(지문·얼굴 인증)</button></details>`;
  box.querySelector('#caps-up').onclick = () => run(box.querySelector('#caps-up'), [setCapsCall(config, storeId, up)], '상한을 올렸습니다 ✓');
  const reset = box.querySelector('#caps-reset');
  if (reset) reset.onclick = () => run(reset, [setCapsCall(config, storeId, { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, maxPreVerificationGas: 0n, dailyBudget: 0n })], '상한을 기본값으로 되돌렸습니다 ✓');
  box.querySelector('#caps-save').onclick = () => {
    const err = $('#err');
    const read = (k, parse) => { const t = box.querySelector(`#cap-${k}`).value.trim(); return t ? parse(t) : 0n; };
    let c;
    try {
      c = { maxFeePerGas: read('maxFeePerGas', parseGwei), maxPriorityFeePerGas: read('maxPriorityFeePerGas', parseGwei),
        maxPreVerificationGas: read('maxPreVerificationGas', (t) => BigInt(t)), dailyBudget: read('dailyBudget', parseEther) };
    } catch { err.textContent = '숫자로 적어 주세요(가스 가격·우선 수수료는 gwei, 하루 대납액은 ETH)'; return; }
    if (CAP_KEYS.some((k) => c[k] < 0n || c[k] > CAP_MAX[k])) { err.textContent = '적을 수 있는 범위를 넘었습니다'; return; }
    const eff = (k) => c[k] || lim.defaults[k];
    if (eff('maxPriorityFeePerGas') > eff('maxFeePerGas')) { err.textContent = '우선 수수료 상한은 가스 가격 상한보다 클 수 없습니다'; return; }
    const warn = [];
    if (fees && capStatus(fees, { maxFeePerGas: eff('maxFeePerGas'), maxPriorityFeePerGas: eff('maxPriorityFeePerGas') }).status === 'over') warn.push('지금 가스 값보다 낮아 저장하면 손님 주문이 멈춥니다.');
    if (CAP_KEYS.some((k) => c[k] > lim.defaults[k] * 100n)) warn.push('기본값의 100배가 넘는 칸이 있습니다. 하루에 금고에서 나갈 수 있는 돈은 하루 대납액까지입니다.');
    if (warn.length && !confirm(`${warn.join(' ')} 그래도 저장할까요?`)) return;
    run(box.querySelector('#caps-save'), [setCapsCall(config, storeId, c)], '상한을 저장했습니다 ✓');
  };
}

const DRAFT_KEY = 'zo.store.draft.v1';
const GEO_KEY = 'zo.store.geo.v1'; // 등록 전 정한 가게 위치(다시 불러와도 남게)
const loadDraft = () => { try { return localStorage.getItem(DRAFT_KEY) || ''; } catch { return ''; } };
const saveDraft = (v) => { try { if (v) localStorage.setItem(DRAFT_KEY, v); else localStorage.removeItem(DRAFT_KEY); } catch {} };

function registerPage(config, reader, acct, keys) {
  const saved = loadDraft();
  let savedOk = false;
  try { savedOk = Boolean(saved) && !checkDraft(JSON.parse(saved)).errors.length; } catch {}
  // 4단계로 보인다(작업기록 3.67·3.69): ① 메뉴 넣기(AI 초안 붙여 넣기 또는 AI 없이 직접 적기, 3.95. 원문은 접고 표로 확인) ② 알림 켜기 ③ 가게 계정 만들기와 금고 채우기 ④ 등록하기
  app.innerHTML = `<div class="card"><h1>가게 등록</h1>
    <p class="muted small">네 단계면 끝납니다. 가게 이름·메뉴·가격과 이 가게의 주문 건수·시각은 누구나 볼 수 있게 공개됩니다. 주문한 메뉴와 요청 사항은 가게만 볼 수 있게 암호화됩니다.</p>
    <h2><span class="stepno">1</span>메뉴 넣기</h2>
    <p class="muted small">등록 도우미(AI)가 준 한 줄을 복사했으면 아래 버튼을 누르세요. AI를 쓰지 않으면 "AI 없이 직접 적기"에서 상호·메뉴·가격을 적으세요.</p>
    <button class="wide ghost" id="paste">AI가 준 초안 붙여 넣기</button>
    <details id="direct"><summary>AI 없이 직접 적기</summary><div id="mf"></div></details>
    <details id="raw"${savedOk ? '' : ' open'}><summary class="small muted">직접 붙여 넣기·원문 보기</summary>
      <textarea id="menu" rows="3" placeholder='여기를 길게 눌러 붙여 넣기({"v":1, "seller":…}로 시작하는 한 줄)'></textarea></details>
    <div id="preview"></div>
    <h3>가게 위치</h3>
    <p class="muted small">손님이 AI에게 "근처 가게"를 물으면 이 위치로 찾습니다. 가게 주소처럼 공개되고, 등록 뒤에는 위치 칸을 옮길 수 없으니 가게 안에서 누르세요.</p>
    <button class="ghost wide" id="geo-here">지금 가게 안이에요: 이 휴대폰 위치 쓰기</button>
    <div id="geo-state" class="small"></div>
    <details id="geo-manual"><summary class="small muted">직접 넣기·위치 적지 않기</summary>
      <div class="form"><label class="text">좌표(지도 앱에서 복사) <input id="geo-text" inputmode="decimal" placeholder="37.39201, 126.64012"></label>
      <label class="check"><input type="checkbox" id="geo-skip"> 위치를 적지 않기(근처 가게 목록에 나오지 않습니다)</label></div></details>
    <details><summary class="small">주문 조건: 권장값 그대로(바꾸려면 누르세요)</summary>
    <p class="muted small">위약률과 노쇼 몫은 카드 선결제 주문에만 쓰입니다. 매장 결제는 돈이 오가지 않아 적용되지 않습니다.</p>
    <div class="form">
      <label>접수 제한(이 안에 안 누르면 자동 취소) <span><input id="acc" type="number" value="${RECOMMENDED.acceptWindow / 60}" min="1" max="30">분</span></label>
      <label>준비 시간(손님에게 보이는 예상) <span><input id="prep" type="number" value="20" min="0" max="180">분</span></label>
      <label>찾아갈 기한(지나면 노쇼) <span><input id="pick" type="number" value="${RECOMMENDED.pickupWindow / 60}" min="30" max="360">분</span></label>
      <label>조리 중 취소 위약률(선결제) <span><input id="fee" type="number" value="${RECOMMENDED.cookFeeBps / 100}" min="0" max="30">%</span></label>
      <label>처음 손님 노쇼 때 가게 몫(선결제) <span><input id="nsfee" type="number" value="${RECOMMENDED.noShowFeeBps / 100}" min="0" max="50">%</span></label>
      <label>예약 주문(며칠 앞까지 받나, 0이면 안 받음) <span><input id="days" type="number" value="0" min="0" max="7">일</span></label>
      <label class="check"><input type="checkbox" id="pInStore" checked> 매장 결제 받기</label>
      <label class="check"><input type="checkbox" id="pPg"> 카드 선결제 받기(초안에 가게의 카드 결제 링크가 있어야 합니다)</label>
      <label class="check"><input type="checkbox" id="pFirst"> 처음 오는 손님은 선결제만(노쇼가 잦을 때. 관리에서 언제든 바꿉니다)</label>
    </div></details>
    <h2><span class="stepno">2</span>새 주문 알림 켜기</h2>
    <p class="muted small">새 주문이 들어오면 이 휴대폰에 알림이 옵니다. 나중에 켜도 됩니다.</p>
    ${pushHint()}
    <button class="ghost wide" id="push">이 휴대폰에서 알림 켜기</button> <div id="push-state" class="good small"></div>
    <h2><span class="stepno">3</span>가게 계정 만들기와 금고 채우기</h2>
    <p class="muted small">비밀번호·회원가입 없이 이 휴대폰의 지문·얼굴 인증(패스키)으로 가게 계정을 만듭니다. 손님 주문을 기록하는 비용(가스)은 가게 금고가 냅니다. 처음에 이 계정 주소로 ETH를 조금 보내 두면, 등록할 때 금고로 들어갑니다. ${esc(BRAND.name || '프로토콜')} 수수료는 0원입니다.</p>
    ${acct ? '' : '<button class="wide ghost" id="mk">가게 계정 만들기(지문·얼굴 인증)</button>'}
    <div id="fund"></div>
    ${acct ? '' : '<p class="small"><a href="#" id="rec">다른 휴대폰에서 쓰던 가게 계정 불러오기</a> · <a href="/store/move-in">옛 주문 페이지 주소에서 쓰던 가게 계정 옮겨 오기</a></p>'}
    <h2><span class="stepno">4</span>등록하기</h2>
    <div id="claim" class="note" hidden></div>
    <button id="reg" class="wide" disabled>등록하기(지문·얼굴 인증)</button><div id="err" class="bad"></div>
    <div class="muted small" id="reg-hint">${acct ? '가게 계정 주소로 ETH가 들어오면 누를 수 있습니다.' : '3단계를 먼저 하세요.'}</div></div>`;
  // 이 미러 주소를 다른 가게가 먼저 적었는지(선점) 본다. 설정에 가게번호를 적은 미러는 보지 않는다(작업기록 3.62).
  const pinned = mirrorStores(config).length > 0;
  let blocked = false;
  const block = (html) => { const c = $('#claim'); c.hidden = false; c.innerHTML = html; blocked = true; $('#reg').disabled = true; };
  // 가게 계정 주소와 잔액. 잔액이 최소 금액을 넘으면 등록하기를 켠다.
  let balance = 0n;
  const showFund = () => fundBox($('#fund'), reader, acct.address, (b) => {
    balance = b;
    const enough = b >= VAULT_MIN_WEI;
    $('#reg').disabled = blocked || !enough;
    $('#reg-hint').textContent = enough ? '준비됐습니다. 등록하면 가스를 뺀 잔액이 가게 금고로 들어갑니다.' : `잔액이 ${ethText(VAULT_MIN_WEI)} 이상이 되면 누를 수 있습니다.`;
  });
  if (acct) showFund();
  if ($('#mk')) $('#mk').onclick = async () => {
    $('#err').textContent = '';
    const done = busy($('#mk'), '가게 계정 만드는 중(지문·얼굴 인증)…');
    try {
      const w = await wallets.create(`${BRAND.name || location.hostname} 가게`);
      acct = await connect(config, reader, w);
      keys = await keyPairFromSeed(w.root);
      $('#mk').remove();
      // PRF를 못 받은 기기(작업기록 3.96): 주문 열쇠가 이 브라우저에만 있다. 등록 뒤 주문 화면도 같은 안내를 계속 보인다.
      if (needsBackup(w)) $('#fund').insertAdjacentHTML('beforebegin', '<div class="note small" id="key-note">이 휴대폰은 패스키에서 주문 열쇠를 받지 못했습니다(기기·브라우저가 PRF를 지원하지 않음). 열쇠가 이 브라우저에만 있으니, 등록한 뒤 주문 화면의 안내대로 복구 코드를 저장하세요.</div>');
      $('#rec')?.parentElement?.remove();
      showFund();
    } catch (e) { done(); showErr(e); }
  };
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
    catch (e) { showErr(e); }
  };
  // 초안 미리보기(작업기록 3.63·3.64): 사장이 JSON을 읽지 않고 표로 확인한다. 화면을 다시 불러와도 붙여 넣은 초안이 남는다.
  const showPreview = () => { saveDraft($('#menu').value.trim()); $('#preview').innerHTML = draftPreview($('#menu').value); };
  // AI 없이 직접 적기(작업기록 3.95): 열 때 지금 초안으로 칸을 채우고, 고칠 때마다 초안 칸(#menu)을 새로 쓴다. 검사·미리보기·등록은 같다.
  $('#direct').addEventListener('toggle', () => {
    if (!$('#direct').open) return;
    let cur = null;
    try { cur = JSON.parse($('#menu').value); } catch {}
    mountMenuForm($('#mf'), { draft: cur, base: cur, seller: 'register', onChange: (d) => { $('#menu').value = JSON.stringify(d); showPreview(); showGeo(); } });
  });
  $('#menu').value = loadDraft();
  showPreview();
  $('#menu').addEventListener('input', showPreview);
  $('#paste').onclick = async () => {
    $('#err').textContent = '';
    try {
      $('#menu').value = (await navigator.clipboard.readText()).trim();
      $('#direct').open = false;
      showPreview();
      // 붙여 넣은 초안이 맞으면 원문은 접고 표만 보인다
      try { $('#raw').open = Boolean(checkDraft(JSON.parse($('#menu').value)).errors.length); } catch { $('#raw').open = true; }
    } catch {
      $('#raw').open = true;
      $('#menu').focus();
      $('#err').textContent = '붙여 넣기를 허용하지 않았습니다. 아래 칸을 길게 눌러 붙여 넣으세요.';
    }
  };
  // 가게 위치(작업기록 3.73): 휴대폰 위치(가게 안에서) 또는 지도 앱에서 복사한 좌표. 등록 때 지역 칸(약 5km 격자)과 메뉴 본문 seller.geo로 올린다.
  let geo = null;
  let geoAcc = null;
  const geoFromDraft = () => { try { const g = JSON.parse($('#menu').value).seller?.geo; return g && Number.isFinite(g.lat) && Number.isFinite(g.lng) ? geoField(g.lat, g.lng) : null; } catch { return null; } };
  const loadGeo = () => { try { return JSON.parse(localStorage.getItem(GEO_KEY) || 'null'); } catch { return null; } };
  const saveGeo = (g) => { try { if (g) localStorage.setItem(GEO_KEY, JSON.stringify(g)); else localStorage.removeItem(GEO_KEY); } catch {} };
  const showGeo = () => {
    const g = geo || geoFromDraft();
    const st = $('#geo-state');
    if ($('#geo-skip').checked) { st.innerHTML = '<span class="muted">위치를 적지 않습니다. 근처 가게 목록에 나오지 않습니다.</span>'; return; }
    if (!g) { st.textContent = ''; return; }
    const map = `https://map.kakao.com/link/map/${encodeURIComponent('가게 위치')},${g.lat},${g.lng}`;
    st.innerHTML = `<span class="good">위치: ${g.lat}, ${g.lng}</span>${geo ? '' : ' (초안에 적힌 좌표)'}${geoAcc != null ? ` · 오차 약 ${Math.round(geoAcc)}m` : ''} · <a href="${map}" target="_blank" rel="noopener">지도에서 확인</a>
      ${geoAcc != null && geoAcc > 150 ? '<div class="bad">오차가 큽니다. 지도에서 확인하고, 다르면 "직접 넣기"에 좌표를 넣으세요.</div>' : ''}`;
  };
  const saved0 = loadGeo();
  if (saved0) { geo = saved0.geo; geoAcc = saved0.acc ?? null; }
  showGeo();
  $('#menu').addEventListener('input', showGeo);
  $('#geo-here').onclick = () => {
    $('#err').textContent = '';
    if (!navigator.geolocation) { $('#err').textContent = '이 브라우저는 위치를 줄 수 없습니다. "직접 넣기"에 좌표를 넣으세요.'; $('#geo-manual').open = true; return; }
    const done = busy($('#geo-here'), '위치 가져오는 중…');
    navigator.geolocation.getCurrentPosition((pos) => {
      done();
      geo = geoField(pos.coords.latitude, pos.coords.longitude);
      geoAcc = pos.coords.accuracy;
      $('#geo-skip').checked = false;
      saveGeo({ geo, acc: geoAcc });
      showGeo();
    }, () => {
      done();
      $('#geo-manual').open = true;
      $('#err').textContent = '위치를 가져오지 못했습니다(위치 권한을 허용하지 않았거나 신호가 약함). 지도 앱에서 가게 좌표를 복사해 "직접 넣기"에 넣으세요.';
    }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
  };
  $('#geo-text').addEventListener('input', () => {
    const g = parseLatLng($('#geo-text').value);
    if (!g) { $('#geo-state').innerHTML = $('#geo-text').value.trim() ? '<span class="bad">"37.39201, 126.64012"처럼 위도, 경도로 넣으세요.</span>' : ''; return; }
    geo = geoField(g.lat, g.lng);
    geoAcc = null;
    $('#geo-skip').checked = false;
    saveGeo({ geo });
    showGeo();
  });
  $('#geo-skip').onchange = () => { if ($('#geo-skip').checked) { geo = null; geoAcc = null; saveGeo(null); } showGeo(); };
  if (!pushSupported()) $('#push').disabled = true;
  let pushTarget = null;
  const pushOn = (t) => { pushTarget = t; $('#push-state').textContent = '알림 켜짐 ✓ (등록할 때 함께 저장합니다)'; $('#push').disabled = true; };
  // 화면을 다시 불러와도 이 기기에서 켠 알림이 살아 있으면 이어서 쓴다(리허설 #1: 다시 불러온 뒤 알림 0곳).
  existingDeviceTarget().then((t) => { if (t) pushOn(stripReused(t)); }).catch(() => {});
  $('#push').onclick = async () => {
    $('#err').textContent = '';
    try { pushOn(stripReused(await subscribeThisDevice())); } catch (e) { showErr(e); }
  };
  $('#reg').onclick = async () => {
    $('#err').textContent = '';
    let draft;
    if (!$('#menu').value.trim()) { $('#err').textContent = '먼저 1단계에서 메뉴를 넣으세요(AI가 준 초안 붙여 넣기, 또는 AI 없이 직접 적기).'; return; }
    try { draft = JSON.parse($('#menu').value); } catch { $('#err').textContent = '초안 형식이 맞지 않습니다. AI가 준 한 줄을 그대로 붙여 넣으세요'; return; }
    const check = checkDraft(draft);
    if (check.errors.length) { $('#err').textContent = `메뉴를 고쳐야 합니다(위 표의 빨간 줄. 직접 적었으면 그 칸을, AI 초안이면 AI에게 보여 주세요): ${check.errors[0]}`; return; }
    if (!$('#pInStore').checked && !$('#pPg').checked) { $('#err').textContent = '주문 조건에서 결제 방식을 하나 이상 고르세요.'; return; }
    if ($('#pPg').checked && !draft.payLink) { $('#err').textContent = '카드 선결제를 받으려면 초안에 가게의 카드 결제 링크가 있어야 합니다. 없으면 주문 조건에서 카드 선결제를 끄세요.'; return; }
    const g = $('#geo-skip').checked ? null : (geo || geoFromDraft());
    if (!g && !$('#geo-skip').checked) { $('#err').textContent = '1단계의 "가게 위치"를 정하세요(가게 안에서 "이 휴대폰 위치 쓰기"). 적지 않으려면 "직접 넣기·위치 적지 않기"에서 고르세요.'; $('#geo-here').scrollIntoView({ block: 'center' }); return; }
    // 알려진 칸만 올린다(다른 채널 가격 posted와 모르는 칸은 뺀다, 작업기록 3.66)
    const { prices, ...menu } = cleanMenu(draft);
    if (!prices) { $('#err').textContent = '가격(prices)이 없습니다'; return; }
    // 위치: 메뉴 본문 seller.geo(좌표, 메뉴 바꾸기로 고칠 수 있음)와 지역 칸(격자, 등록 때 한 번). 적지 않으면 둘 다 없음(칸 0).
    const { geo: _g, ...sellerNoGeo } = menu.seller || {};
    menu.seller = g ? { ...sellerNoGeo, geo: g } : sellerNoGeo;
    const region = g ? regionOf(g.lat, g.lng) : 0;
    const items = menu.items.map((i) => ({ id: i.id, price: BigInt(prices.items?.[i.id] ?? 0) }));
    const opts = (menu.optGroups || []).flatMap((g) => g.opts.map((o) => ({ id: o.id, price: BigInt(prices.opts?.[o.id] ?? 0) })));
    const payments = ($('#pInStore').checked ? 4 : 0) | ($('#pPg').checked ? 2 : 0);
    const params = {
      acceptWindow: Number($('#acc').value) * 60, prepTime: Number($('#prep').value) * 60, readyGrace: 30 * 60,
      pickupWindow: Number($('#pick').value) * 60, disputeWindow: RECOMMENDED.disputeWindow, cookFeeBps: Number($('#fee').value) * 100,
      noShowFeeBps: Number($('#nsfee').value) * 100,
      bondBps: 5000, payments, firstPrepaidOnly: $('#pFirst').checked, maxDaysAhead: Math.max(0, Math.min(7, Number($('#days').value) || 0)), arbitrator: '0x0000000000000000000000000000000000000000',
    };
    // 주소·결제 링크·전화·공식 프로필·새 위치는 보안 칸으로 따로 올린다(작업기록 3.40). 바꾸면 7일 뒤 적용된다.
    // 주문 페이지 주소는 이 미러를 기본으로 하고, 초안에 mirrors(비상 미러 포함)를 적었으면 그것을 쓴다.
    const split = splitLinks(menu, { mirrors: [location.origin] });
    const linkErr = checkLinks(split.links, { origin: location.origin });
    if (linkErr.length) { $('#err').textContent = linkErr.join(' '); return; }
    if (!acct) { $('#err').textContent = '3단계에서 가게 계정을 먼저 만드세요.'; return; }
    const done = busy($('#reg'), '인증 뒤 등록하는 중…');
    try {
      const body = bytesToHex(new TextEncoder().encode(JSON.stringify(split.menu)));
      const linksBody = bytesToHex(new TextEncoder().encode(JSON.stringify(split.links)));
      const calls = [call(reader.reg, 'registerWithLinks', [body, items, opts, region, keys.publicKey, params, linksBody])];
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
      // ⑤ 가게 금고(작업기록 3.69): 이 작업의 가스는 가게 계정이 자기 ETH로 내고, 남는 돈을 새 가게번호의 금고에 넣는다.
      await acct.sendWithDeposit((value) => [...calls, vaultDepositCall(config, next, value)]);
      await acct.setOrderSigner(webCryptoOrderSigner(ok.privateKey));
      saveStoreRec(config, next);
      saveDraft('');
      saveGeo(null);
      resetConfig();
      if (!pinned || mirrorStores(config).includes(Number(next))) pingIndexNow(config, next);
      main();
    } catch (e) { done(); showErr(e); }
  };
}

// ---------- 주문 열쇠 복구 코드(작업기록 3.96) ----------
// 주문 내용은 가게 씨앗에서 만든 X25519 키로 봉인된다. 씨앗을 패스키 PRF로 다시 만들 수 없는 기기(PRF 미지원, 옮겨 온 계정)는
// 그 브라우저에만 씨앗이 있어, 복구 코드로 내보내고 넣는다. 코드를 잃었으면 새 열쇠를 적는다(setEncKey, 대기 뒤 적용).

/** 이 기기의 주문 열쇠 공개키가 체인의 가게 주문 열쇠와 맞는지: 'ok' | 'pending'(대기 중인 새 열쇠) | 'bad' */
function keyState(pub, store) {
  const p = String(pub).toLowerCase();
  if (p === String(store.encPubKey).toLowerCase()) return 'ok';
  if (store.security?.pendingEncKey && p === String(store.security.pendingEncKey).toLowerCase()) return 'pending';
  return 'bad';
}
const KEY_TEXT = {
  ok: '가게에 등록된 주문 열쇠와 같습니다. 들어오는 주문 내용을 풀 수 있습니다.',
  bad: '가게에 등록된 주문 열쇠와 다릅니다. 이 기기에서는 들어온 주문 내용을 풀 수 없습니다.',
};
const encKeyCheck = (reader, storeId) => async (root) => {
  if (!storeId) return { state: 'none', text: '아직 등록한 가게가 없어 맞춰 볼 열쇠가 없습니다.' };
  const store = await reader.readStore(storeId);
  const st = keyState((await keyPairFromSeed(root)).publicKey, store);
  return { state: st, text: st === 'pending' ? `가게의 새 주문 열쇠입니다. ${kst(store.security.encKeyAt)}부터 쓰이고, 그 전에 들어오는 주문은 이 열쇠로 풀 수 없습니다.` : KEY_TEXT[st] };
};
/** 주문 화면 맨 위 안내: 열쇠가 다르면 복구 코드·새 열쇠로, 새 열쇠 대기 중이면 주문 멈추기 권고, 이 브라우저에만 있으면 복구 코드 저장. */
function keyNote(ctx, store) {
  const st = keyState(ctx.keys.publicKey, store);
  if (st === 'bad') return `<div class="card note bad" id="key-bad"><b>이 기기의 주문 열쇠가 가게에 등록된 열쇠와 다릅니다.</b> 들어온 주문 내용을 풀 수 없습니다. 다른 기기나 예전 브라우저에서 저장한 복구 코드를 넣거나, 코드가 없으면 새 열쇠로 바꾸세요.
    <p><a class="button" href="/store/backup">복구 코드 넣기·새 열쇠</a></p></div>`;
  if (st === 'pending') return `<div class="card note" id="key-pending">이 기기의 열쇠는 ${esc(kst(store.security.encKeyAt))}부터 쓰이는 새 주문 열쇠입니다. 그 전에 들어오는 주문은 풀 수 없으니, 적용될 때까지 <a href="/store/manage">관리</a>에서 주문을 잠시 멈추는 것을 권합니다.</div>`;
  if (needsBackup(wallets.load())) return '<div class="card note" id="key-backup">주문 열쇠가 이 브라우저에만 있습니다. 브라우저 데이터를 지우거나 휴대폰을 잃으면 들어온 주문 내용을 볼 수 없습니다. <a href="/store/backup">복구 코드 저장하기</a></div>';
  return '';
}
const keyLine = (w) => (seedFromPasskey(w) ? '패스키에서 만드는 열쇠입니다. 같은 패스키가 있는 기기에서 다시 만들어지므로 복구 코드는 예비입니다.'
  : w?.backedUp ? '이 브라우저에만 있는 열쇠입니다. 복구 코드를 저장했다고 기록돼 있습니다.'
    : '<span class="bad">이 브라우저에만 있는 열쇠입니다. 복구 코드를 저장하세요.</span>');

async function backupPage(ctx) {
  const { reader, acct, storeId } = ctx;
  app.innerHTML = `<div class="card"><h1>주문 열쇠 복구 코드</h1><div id="bk"></div><div id="newkey"></div>
    <p class="small"><a href="/store">주문 화면</a>${storeId ? ' · <a href="/store/manage">관리</a>' : ''}</p></div>`;
  const check = encKeyCheck(reader, storeId);
  let last = null;
  // 복구 코드가 없을 때: 이 기기 열쇠를 새 주문 열쇠로 적는다. PRF로 다시 만들 수 없는 열쇠면 먼저 복구 코드를 저장하게 한다.
  const drawNewKey = (r) => {
    last = r;
    const box = $('#newkey');
    if (r.state !== 'bad' || !storeId) { box.innerHTML = ''; return; }
    const w = wallets.load();
    const ready = seedFromPasskey(w) || w.backedUp;
    box.innerHTML = `<h2>복구 코드가 없으면: 새 열쇠로 바꾸기</h2>
      <p class="muted small">이 기기의 열쇠를 가게의 새 주문 열쇠로 적습니다. 털린 계정이 몰래 열쇠를 바꿔 주문 내용을 읽지 못하게 ${D.after} 적용됩니다${D.on ? '(그 사이 관리 화면 맨 위에서 취소할 수 있습니다)' : ''}. 이미 들어온 주문과 적용 전에 들어오는 주문은 새 열쇠로도 풀 수 없으니, 적용될 때까지 <a href="/store/manage">관리</a>에서 주문을 잠시 멈추는 것을 권합니다.</p>
      ${ready ? '' : '<p class="note small" id="newkey-first">먼저 위에서 이 기기의 복구 코드를 저장하세요. 저장하지 않으면 같은 일이 다시 생길 수 있습니다.</p>'}
      <button class="wide" id="enc-new" ${ready ? '' : 'disabled'}>새 열쇠로 바꾸기(지문·얼굴 인증)</button><div id="err" class="bad"></div>`;
    $('#enc-new').onclick = async () => {
      if (!confirm(`이 기기의 열쇠를 가게의 새 주문 열쇠로 적을까요? ${D.after} 적용됩니다.`)) return;
      const done = busy($('#enc-new'), '새 열쇠 적는 중…');
      try {
        const keys = await keyPairFromSeed(wallets.load().root);
        await acct.send([call(reader.reg, 'setEncKey', [BigInt(storeId), keys.publicKey])]);
        backupPage({ ...ctx, keys });
      } catch (e) { done(); showErr(e); }
    };
  };
  $('#bk').addEventListener('backed-up', () => { if (last) drawNewKey(last); });
  await mountBackup($('#bk'), { wallets, role: 'store', name: BRAND.name, address: acct?.address, check, onRestored: () => location.replace('/store'), onState: drawNewKey });
}

// ---------- G2~G5 주문 ----------
/**
 * 주문 내용을 풀고 지금 체인 가격표로 다시 계산한다(작업기록 3.98).
 * - 품절은 따지지 않는다. 주문이 들어온 뒤 품절로 바꿔도 그 주문 자체는 맞는 주문이다(soldNow로 따로 알린다).
 * - 해시가 맞으면(hashOk) 내용을 보인다. 금액이 다르면 ok가 아니고 이유를 단다.
 * - 주문 뒤 사장이 가격·메뉴를 바꿨으면(메뉴 버전이 다름) 지금 가격표로는 확인할 수 없을 뿐 틀린 주문이 아니다. 주문을 넣을 때
 *   컨트랙트가 그때의 메뉴 버전인지 확인했다(StaleMenu). 그래서 이 경우(changed)는 경고만 하고 하나씩 접수할 수 있게 둔다.
 *   같은 메뉴 버전에서 금액이 다르면 손님 쪽이 금액을 잘못 적은 것이므로 접수 버튼을 숨긴다.
 * 돌려주는 값: { c, priced, hashOk, ok, changed, why, soldNow: 지금 품절인 메뉴 이름, missing: 지금 메뉴에 없는 메뉴번호 }
 */
async function openOrder(ctx, store, o) {
  try {
    const sealed = await ctx.reader.sealedContentOf(o);
    const c = await decodeContent(await unseal(sealed, ctx.keys.publicKey, ctx.keys.privateKey));
    const priced = priceLines({ ...store, soldOut: {} }, c.lines);
    const hashOk = orderHash(c) === o.orderHash;
    const totalOk = priced.total === c.foodAmount && priced.errors.length === 0;
    const soldNow = priced.detail.filter((x) => store.soldOut[x.itemId]).map((x) => x.name);
    const missing = [...new Set((c.lines || []).map((l) => Number(l.itemId)).filter((id) => !store.menu.items.some((i) => i.id === id)))];
    const changed = hashOk && !totalOk && Number(c.menuVersion) !== Number(store.menuVersion);
    const why = !hashOk ? '주문 해시가 맞지 않습니다'
      : changed ? `주문 뒤 메뉴·가격을 바꿔(메뉴 버전 ${c.menuVersion} → ${store.menuVersion}) 지금 가격표로는 금액을 확인할 수 없습니다(지금 가격표로 ${won(priced.total)}, 주문 ${won(c.foodAmount)})`
      : !totalOk ? `금액이 맞지 않습니다(지금 가격표로 다시 계산 ${won(priced.total)}, 주문 ${won(c.foodAmount)})${priced.errors.length ? `: ${priced.errors.join(', ')}` : ''}` : '';
    return { c, priced, hashOk, ok: hashOk && totalOk, changed, why, soldNow, missing };
  } catch (e) {
    // 이 기기 열쇠가 체인의 주문 열쇠와 다르면(씨앗을 잃은 기기, 작업기록 3.96) 주문이 아니라 기기 쪽 문제다
    return { ok: false, why: keyState(ctx.keys.publicKey, store) === 'ok' ? '주문 내용을 풀지 못했습니다(이 가게 키로 봉인되지 않음)' : '이 기기의 주문 열쇠가 달라 주문 내용을 풀지 못했습니다(맨 위 안내를 보세요)' };
  }
}

// 보안 칸 변경 대기(작업기록 3.40). 가게 키가 털리면 도둑이 결제 링크·주소를 바꿀 수 있으므로, 바뀔 예정을 늘 맨 위에 보이고
// 주인이 대기 기간 안에 취소할 수 있게 한다. 손님 페이지와 손님 AI도 같은 예정을 본다.
// 2026-11-30(작업기록 3.67): JSON 대신 "무엇이 무엇으로 바뀌나"를 줄로 보인다.
const linkValue = (k, v) => {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return '없음';
  if (k === 'mirrors') return v.join(', ');
  if (k === 'profiles') return Object.entries(v).filter(([, u]) => u).map(([n, u]) => `${n} ${u}`).join(', ') || '없음';
  if (k === 'notify') return v.ntfy ? `ntfy ${v.ntfy}` : JSON.stringify(v);
  return typeof v === 'string' ? v : JSON.stringify(v);
};
function pendingCard(store) {
  const sec = store.security;
  if (!sec?.pendingAt) return '';
  const what = sec.changed.length ? sec.changed.join(', ') : '보안 칸';
  const diff = sec.pending ? Object.keys(LINK_NAMES).filter((k) => JSON.stringify(sec.active?.[k] ?? null) !== JSON.stringify(sec.pending[k] ?? null))
    .map((k) => `<li>${esc(LINK_NAMES[k])}: ${esc(linkValue(k, sec.active?.[k]))} → <b>${esc(linkValue(k, sec.pending[k]))}</b></li>`).join('') : '';
  return `<div class="card note" id="pending"><b>${esc(what)} 변경 대기 중</b> · ${esc(hm(sec.pendingAt))}에 적용됩니다.
    ${diff ? `<ul class="small">${diff}</ul>` : ''}${sec.pendingEncKey ? '<div class="small">주문 암호화 키도 바뀝니다.</div>' : ''}${store.pageHash?.pendingAt ? '<div class="small">주문 페이지 판도 바뀝니다.</div>' : ''}
    <div class="muted small">직접 바꾼 것이 아니면 가게 계정이 털렸을 수 있습니다. 바로 아래 버튼으로 취소하고, 패스키를 저장한 구글·애플 계정을 점검하세요.</div>
    <button class="wide" id="cancel-links">이 변경 취소하기(지문·얼굴 인증)</button></div>`;
}
function wireCancelLinks(ctx, after) {
  const btn = $('#cancel-links');
  if (!btn) return;
  btn.onclick = async () => {
    const done = busy(btn, '취소하는 중…');
    try { await ctx.acct.send([call(ctx.reader.reg, 'cancelLinks', [BigInt(ctx.storeId)])]); after(); } catch (e) { done(); showErr(e); }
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
  const canon = canonicalMirror(location.origin);
  return `<div class="card note" id="mirror-config"><b>이 주소에서는 손님 주문 페이지가 열리지 않습니다.</b>
    ${canon && !canon.alias ? `<p>계정을 옮겨 왔거나 주문 페이지를 새 주소로 옮겼다면: ① 이 주소를 가게가 적은 주소 목록에 넣고(서명 한 번${D.on ? `, 손님 보호를 위해 ${D.after} 적용` : ''}) ② 아래 파일로 이 주소의 묶음에 가게번호를 넣어 다시 올리세요(가게마다 처음 적은 미러 주소 하나만 자동으로 연결됩니다).
      <button class="wide" id="claim-here">① 이 주소를 가게 주소로 적기</button></p>` : ''}
    그래도 안 되면 이 미러 주소를 다른 가게가 먼저 적었거나, 이 미러 설정이 다른 가게번호를 가리키는 것입니다. Cloudflare에서 다른 이름으로 프로젝트를 새로 만들어 같은 묶음을 올리는 것이 가장 쉽습니다.
    이 주소를 꼭 써야 하면 아래 파일로 미러 폴더의 <code>mirror.json</code>을 바꿔 같은 프로젝트에 다시 올리세요.
    <p><a class="button" href="${url}" download="mirror.json">가게번호 ${storeId}를 넣은 mirror.json 받기</a></p></div>`;
}

/** "이 주소를 이 가게 주소로 적기": 미러 주소 적기(바로), 보안 칸의 주문 페이지 주소 목록 앞에 이 주소(7일 뒤), 이 미러의 페이지 판(7일 뒤). */
function wireClaimHere(ctx) {
  const btn = $('#claim-here');
  if (!btn) return;
  btn.onclick = async () => {
    const { reader, acct, storeId } = ctx;
    const done = busy(btn, '지문·얼굴 인증 뒤 적는 중…');
    try {
      const taken = await reader.storeByMirror(location.origin);
      if (taken && taken !== storeId) throw new Error(`이 주소는 이미 가게 ${taken}이 먼저 적었습니다. Cloudflare에서 다른 이름으로 프로젝트를 새로 만드세요.`);
      const store = await reader.readStore(storeId);
      const active = store.security?.active || {};
      const mirrors = [location.origin, ...(active.mirrors || []).filter((m) => m !== location.origin)].slice(0, 4);
      const calls = [];
      // 가게당 미러 주소는 하나만 적을 수 있다(독립 검토, 작업기록 3.62). 이미 적은 주소가 있으면(옮겨 온 가게) 이 주소는
      // 미러 설정에 가게번호를 넣어 다시 올려야 열린다(아래 mirror.json 받기).
      const already = await reader.pub.readContract({ ...reader.reg, functionName: 'mirrorOf', args: [BigInt(storeId)] }).catch(() => null);
      const canClaim = !taken && (!already || /^0x0{64}$/.test(already));
      if (canClaim) calls.push(call(reader.reg, 'claimMirror', [BigInt(storeId), mirrorKey(location.origin)]));
      calls.push(call(reader.reg, 'setLinks', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify({ ...active, mirrors })))]));
      const ph = await mirrorPageHash();
      if (ph) calls.push(call(reader.reg, 'setPageHash', [BigInt(storeId), ph]));
      await acct.send(calls);
      resetConfig();
      location.reload();
    } catch (e) { done(); showErr(e); }
  };
}

const stripReused = (t) => { const { reused, ...target } = t; return target; };

/** 알림·주문 처리 키 상태 줄(주문 화면 맨 위). 할 일이 있을 때만 크게 보인다(작업기록 3.67). */
async function deviceCard(ctx) {
  const { reader, acct, storeId } = ctx;
  const [targets, store, onchainKey, localKey, mine] = await Promise.all([
    reader.pushTargets(storeId).catch(() => []), reader.readStore(storeId), reader.orderKeyOf(acct.address), loadOrderKey(acct.address),
    existingDeviceTarget().catch(() => null),
  ]);
  const ntfy = store.menu.notify?.ntfy;
  const here = Boolean(mine && targets.some((x) => x.e === mine.e));
  // 등록된 키가 이 기기 것이 아니면 알린다. 다른 기기에서 키를 만들었거나(계정당 키 하나, 마지막 기기), 직접 만든 것이 아니면 털린 것이다.
  const foreign = onchainKey && !acct.usesOrderKey;
  const others = [targets.length - (here ? 1 : 0) > 0 ? `다른 기기 ${targets.length - (here ? 1 : 0)}대` : '', ntfy ? 'ntfy 앱' : ''].filter(Boolean).join(' · ');
  const push = here
    ? `<div class="good">✓ 이 휴대폰으로 새 주문 알림을 받습니다${others ? ` <span class="muted small">(${others}도)</span>` : ''}</div>`
    : others
      ? `<div>새 주문 알림: ${others} <button class="ghost small" id="push-add">이 휴대폰도 받기</button></div>`
      : '<div class="note bad">새 주문 알림이 꺼져 있습니다. 이 화면을 닫으면 주문이 와도 모릅니다.</div><button class="wide" id="push-add">이 휴대폰에서 알림 켜기</button>';
  const key = acct.usesOrderKey
    ? '<div class="muted small">접수·준비 완료·QR 확인은 인증 없이 됩니다.</div>'
    : '<div class="note">지금은 접수·준비 완료·QR 확인마다 지문·얼굴 인증을 합니다.</div><button class="ghost" id="ok-add">인증 없이 처리하게 설정(인증 한 번)</button>';
  return `<div class="card small" id="device">${push}${key}
    ${foreign ? `<div class="note bad">다른 기기의 주문 처리 키가 등록돼 있습니다${localKey ? '(이 기기의 키와 다름)' : ''}. 계정당 하나라 마지막으로 설정한 기기만 인증 없이 처리합니다. 직접 설정한 것이 아니면 "관리 → 고급 → 휴대폰을 잃어버렸을 때"에서 지우세요.</div>` : ''}</div>`;
}
function wireDeviceCard(ctx, after) {
  const { reader, acct, storeId } = ctx;
  if ($('#push-add')) $('#push-add').onclick = async () => {
    const done = busy($('#push-add'), '알림 켜는 중…');
    try {
      const t = await subscribeThisDevice();
      // 같은 구독이 이미 체인에 있으면 칸을 더 쓰지 않는다(칸은 최대 8개, 빼기 없음).
      const onchain = await reader.pushTargets(storeId).catch(() => []);
      if (t.reused && onchain.some((x) => x.e === t.e)) { done(); $('#err').textContent = '이 휴대폰은 이미 알림을 받습니다.'; return; }
      await acct.send([pushTargetCall(reader, storeId, stripReused(t))]);
      after();
    } catch (e) { done(); showErr(e); }
  };
  if ($('#ok-add')) $('#ok-add').onclick = async () => {
    const done = busy($('#ok-add'), '설정하는 중…');
    try {
      const ok = await createOrderKey(acct.address);
      await acct.send([setOrderKeyCall(acct, ok.x, ok.y)]);
      await acct.setOrderSigner(webCryptoOrderSigner(ok.privateKey));
      after();
    } catch (e) { done(); showErr(e); }
  };
}

const PAY_PLAIN = ['선결제', '카드 선결제', '매장 결제'];
// 배민 포장 중개 이용료 6.8%(2025-04-14부터, 머니투데이 2025-04-13). 가게 웹앱의 절감 추정에만 쓴다(명세 7.5, 작업기록 3.71).
const BAEMIN_PICKUP_FEE_BPS = 680;

async function ordersPage(ctx) {
  const { reader, acct, storeId } = ctx;
  let seen = new Set(JSON.parse(sessionStorage.getItem('zo.seen') || '[]'));
  let device = await deviceCard(ctx).catch(() => '');
  // 가게 금고가 한 작업에 대납하는 호출 수 상한. 여러 주문을 한 번에 접수할 때 이만큼씩 나눠 보낸다(작업기록 3.91).
  const maxCalls = await reader.pub.readContract({ address: ctx.config.gasFund, abi: vaultAbi, functionName: 'maxCalls' }).then(Number).catch(() => 1);
  const capNote = capWarning(reader, storeId); // 가스 값이 금고 상한을 넘었으면 맨 위에 알린다(작업기록 3.99)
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
    const past = orders.filter((o) => Number(o.status) > 4);
    const bulk = bulkAcceptable(open, details, now);
    // 가게 금고가 적으면 맨 위에 알린다(작업기록 3.69). 비면 손님이 주문할 수 없다.
    const vault = await reader.vaultOf(storeId).catch(() => null);
    const vaultNote = vault != null && vault < VAULT_LOW_WEI
      ? `<div class="card note bad" id="vault-low"><b>가게 금고가 ${vault === 0n ? '비었습니다' : '거의 비었습니다'}</b>(남은 주문 약 ${ordersLeft(vault)}건). 비면 손님이 주문할 수 없습니다.
        <p><a class="button" href="/store/manage#vault">금고 채우기</a></p></div>` : '';
    const capsOver = await capNote().catch(() => '');
    app.innerHTML = `
      <div class="card"><div class="status-line"><h1 style="margin:0">${esc(store.menu.seller?.name)}</h1><span class="pill">${store.active ? '주문 받는 중' : '주문 멈춤'}</span></div>
        <div class="muted small">가게 번호 ${storeId} · <a href="/s/${storeId}/" target="_blank" rel="noopener">손님이 보는 주문 페이지</a>${store.active ? '' : ' · 다시 받으려면 <a href="/store/manage">관리</a>'}</div></div>
      <div id="err" class="bad"></div>
      ${vaultNote}
      ${capsOver}
      ${keyNote(ctx, store)}
      ${device}
      ${mirrorConfigCard(ctx.config, storeId, ctx.rawConfig)}
      ${pendingCard(store)}
      ${open.length ? '' : '<div class="card muted">진행 중인 주문이 없습니다. 새 주문이 오면 알림이 울리고 여기에 뜹니다.</div>'}
      ${maxCalls > 1 ? bulkCard(bulk, open, details) : ''}
      ${open.map((o, i) => orderCard(o, details[i], now)).join('')}
      <div class="card"><h2>지난 주문</h2><table>${past.map((o) => `<tr><td>#${o.orderId}</td><td>${STATUS[Number(o.status)]}</td><td>${PAY_PLAIN[Number(o.payment)]}</td><td>${Number(o.refundOwedBps) ? `카드 환불 의무 ${Number(o.refundOwedBps) / 100}%${o.refundMarked ? '(환불했다고 표시함)' : ` <button class="ghost small" data-act="refunded" data-id="${o.orderId}">PG에서 환불함</button>`}` : ''}</td></tr>`).join('') || '<tr><td class="muted">없음</td></tr>'}</table></div>`;
    bind(ctx, draw);
    wireBulkAccept(ctx, bulk, maxCalls, draw);
    wireClaimHere(ctx);
    wireCancelLinks(ctx, draw);
    wireDeviceCard(ctx, async () => { device = await deviceCard(ctx); draw(); });
    // 보안 알림을 누르면 /store#pending으로 온다. 취소 칸으로 바로 보낸다(작업기록 3.45).
    if (location.hash === '#pending') $('#pending')?.scrollIntoView({ block: 'start' });
  };
  await draw();
  // 카메라를 켜 두었거나 입력 중일 때는 다시 그리지 않는다
  setInterval(() => { if (document.visibilityState === 'visible' && !document.querySelector('button[disabled], input:focus, video, details.code-fallback[open]')) draw(); }, 8000);
}

/** 한 번에 접수할 수 있는 새 주문: 금액을 확인했고, 카드 선결제가 아니고(PG 결제를 하나씩 보고 접수한다), 접수 기한 안. */
function bulkAcceptable(open, details, now) {
  return open.map((o, i) => ({ o, d: details[i] }))
    .filter(({ o, d }) => Number(o.status) <= 2 && d.ok && !d.soldNow?.length && Number(o.payment) !== 1 && now <= Number(o.deadlines.accept)) // 지금 품절인 메뉴가 든 주문은 하나씩 본다
    .sort((a, b) => Number(a.o.orderId) - Number(b.o.orderId)); // 먼저 온 주문부터
}

/** 새 주문이 둘 이상이면 "N건 한 번에 접수"(작업기록 3.91). 작업 하나로 보내 가게 금고의 가스를 아낀다. */
function bulkCard(bulk, open, details) {
  if (bulk.length < 2) return '';
  const pgWaiting = open.some((o, i) => Number(o.status) <= 2 && details[i].ok && Number(o.payment) === 1);
  return `<div class="card" id="bulk"><div class="status-line"><h2 style="margin:0">새 주문 ${bulk.length}건</h2></div>
    <div class="muted small">${bulk.map(({ o, d }) => `#${o.orderId} ${won(d.c.foodAmount)}`).join(' · ')}</div>
    <button class="wide" id="accept-all">${bulk.length}건 한 번에 접수</button>
    <div class="muted small">아래 주문 내용을 확인한 뒤 누르세요. 한 번에 보내면 가게 금고에서 나가는 기록 비용이 줄어듭니다.${pgWaiting ? ' 카드 선결제 주문은 PG 결제를 확인하고 하나씩 접수하세요.' : ''}</div></div>`;
}

function wireBulkAccept(ctx, bulk, maxCalls, redraw) {
  const b = $('#accept-all');
  if (!b) return;
  b.onclick = async () => {
    const list = bulk.map(({ o, d }) => `#${o.orderId} ${won(d.c.foodAmount)}`).join('\n');
    if (!confirm(`이 ${bulk.length}건을 모두 접수할까요?\n${list}`)) return;
    const done = busy(b, '접수 중…');
    const ids = bulk.map(({ o }) => BigInt(o.orderId));
    try {
      for (let i = 0; i < ids.length; i += maxCalls) {
        await ctx.acct.sendOrder(ids.slice(i, i + maxCalls).map((id) => call(ctx.reader.esc, 'accept', [id, ZERO32])));
      }
      await redraw();
    } catch (e) { done(); showErr(e); await redraw().catch(() => {}); }
  };
}

function orderCard(o, d, now) {
  const s = Number(o.status);
  const id = o.orderId;
  const items = d.priced ? d.priced.detail.map((x) => `<li><span class="grow">${esc(x.name)}${x.optNames.length ? ` <span class="muted small">${esc(x.optNames.join(', '))}</span>` : ''}</span><span class="muted">× ${x.qty}</span><span class="num">${won(x.amount)}</span></li>`).join('')
    + (d.missing || []).map((n) => `<li><span class="grow">메뉴 ${esc(n)}번(지금 메뉴에 없음)</span></li>`).join('') : '';
  // 내용: 해시가 맞으면 늘 보인다. 접수한 뒤(3 이상)에는 조리·건넴에 필요하므로 풀린 내용을 보인다(작업기록 3.98).
  const showBody = Boolean(d.c && d.priced && (d.hashOk || s >= 3));
  const body = showBody ? `<ul class="lines">${items}</ul><div class="total"><span>합계</span><b class="big">${won(d.c.foodAmount)}</b></div>${d.c.note ? `<div class="note">요청: ${esc(d.c.note)}</div>` : ''}` : '';
  const canAccept = d.ok || d.changed; // 메뉴 버전이 바뀐 주문은 경고만 하고 하나씩 접수할 수 있다(한 번에 접수에서는 빠짐)
  const warn = d.ok ? '' : s > 2 ? `<div class="muted small">확인: ${esc(d.why)}.</div>`
    : d.changed ? `<div class="note">${esc(d.why)}. 주문은 그때의 메뉴 버전으로 들어왔습니다. 합계가 주문 때 가격과 맞는지 보고 접수하세요.</div>`
    : `<div class="note bad">${esc(d.why)}. 접수하지 마세요(기한이 지나면 자동 취소됩니다).</div>`;
  const soldNote = s <= 2 && d.soldNow?.length ? `<div class="note">지금 품절로 표시한 메뉴가 들어 있습니다: ${esc(d.soldNow.join(', '))}. 만들 수 없으면 거절하세요.</div>` : '';
  const dl = o.deadlines;
  const deadline = s <= 2 ? `접수까지 ${left(dl.accept, now)}` : s === 3 ? (Number(dl.ready) ? `준비 기한 ${hm(dl.ready)}(${left(dl.ready, now)})` : '조리 중') : `손님이 ${hm(dl.noShow)}까지 찾아감(${left(dl.noShow, now)})`;
  const reserved = Number(o.pickupAt) ? `<div class="note"><b>예약 주문: ${hm(o.pickupAt)}에 찾으러 옵니다.</b> 그 시각에 맞춰 준비하세요.</div>` : '';
  const noShowDue = s === 4 && now > Number(dl.noShow);
  const pg = Number(o.payment) === 1;
  return `<div class="card order${s <= 2 ? ' new' : ''}"><div class="status-line"><h2 style="margin:0">#${id} ${s <= 2 ? '새 주문' : esc(STATUS[s])}</h2></div>
    <div class="muted small">${PAY_PLAIN[Number(o.payment)]}${o.firstRelation ? ' · 처음 온 손님' : ''} · ${deadline}</div>
    ${reserved}
    ${body}${warn}${soldNote}
    ${s <= 2 && canAccept && pg ? '<div class="muted small">카드 선결제 주문입니다. PG에서 결제가 들어온 것을 확인한 뒤 접수하세요.</div>' : ''}
    <div>
      ${s <= 2 && canAccept ? `<button class="wide" data-act="accept" data-id="${id}">접수</button>` : ''}
      ${s <= 2 ? `<button class="ghost" data-act="reject" data-id="${id}">거절</button>` : ''}
      ${s === 3 ? `<button class="wide" data-act="ready" data-id="${id}">준비 완료</button> <button class="ghost" data-act="reject" data-id="${id}">품절 등으로 취소</button>` : ''}
      ${s === 4 ? `<button class="wide" data-act="scan" data-id="${id}">손님 QR 찍기</button><div data-scan="${id}"></div>
        <details class="small code-fallback" data-fallback="${id}"><summary>QR이 안 찍히면</summary>
          <p class="muted small">손님 주문 화면의 "QR이 안 찍히면"을 누르면 나오는 코드(0x로 시작)를 받아 붙여 넣으세요.</p>
          <input placeholder="0x…" data-code="${id}" size="16"> <button class="ghost" data-act="code" data-id="${id}">코드 확인</button></details>` : ''}
      ${noShowDue ? `<p class="muted small">찾아갈 기한이 지났습니다.</p><button class="ghost" data-act="noshow" data-id="${id}">노쇼 처리</button>` : ''}
    </div></div>`;
}

function bind(ctx, redraw) {
  const { acct, reader } = ctx;
  const esc_ = reader.esc;
  const run = async (btn, label, calls, viaOrderKey = false) => {
    const done = busy(btn, label);
    try { await (viaOrderKey ? acct.sendOrder(calls) : acct.send(calls)); await redraw(); } catch (e) { done(); showErr(e); }
  };
  app.querySelectorAll('button[data-act]').forEach((b) => {
    const id = BigInt(b.dataset.id);
    b.onclick = async () => {
      const act = b.dataset.act;
      // 접수·준비 완료·코드 확인은 주문 처리 키로(있으면 인증 없음). 거절·취소·노쇼·환불 표시는 패스키로.
      if (act === 'accept') return run(b, '접수 중…', [call(esc_, 'accept', [id, ZERO32])], true);
      if (act === 'ready') return run(b, '처리 중…', [call(esc_, 'markReady', [id])], true);
      if (act === 'reject') { if (confirm('이 주문을 취소할까요? 손님에게 전액 환불(카드 선결제면 PG 환불 의무)로 기록됩니다.')) return run(b, '취소 중…', [call(esc_, 'storeCancel', [id])]); return; }
      if (act === 'noshow') return run(b, '처리 중…', [call(esc_, 'claimNoShow', [id])]);
      if (act === 'refunded') return run(b, '기록 중…', [call(esc_, 'markRefunded', [id, ZERO32])]);
      if (act === 'code') {
        const v = app.querySelector(`input[data-code="${b.dataset.id}"]`).value.trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(v)) { $('#err').textContent = '코드 형식이 아닙니다(0x로 시작하는 66글자)'; return; }
        return run(b, '확인 중…', [call(esc_, 'submitCode', [id, v])], true);
      }
      if (act === 'scan') return scan(b, app.querySelector(`div[data-scan="${b.dataset.id}"]`), (code) => run(b, '확인 중…', [call(esc_, 'submitCode', [id, code])], true));
    };
  });
}

/** 카메라로 손님 QR을 읽는다(app/src/qr.js: BarcodeDetector가 없으면 jsQR). 카메라를 끄는 버튼을 함께 둔다. */
async function scan(btn, box, onCode) {
  try {
    const stop = await scanQr(box, /^0x[0-9a-fA-F]{64}$/, onCode);
    const close = document.createElement('button');
    close.className = 'ghost';
    close.textContent = '카메라 닫기';
    close.onclick = () => { stop(); close.remove(); };
    box.after(close);
  } catch (e) {
    const fb = app.querySelector(`details[data-fallback="${btn.dataset.id}"]`);
    if (fb) fb.open = true;
    $('#err').textContent = `${friendly(e)} 카메라를 쓸 수 없으면 "QR이 안 찍히면"으로 코드를 붙여 넣으세요.`;
  }
}

// ---------- G6 관리 ----------
/** 체인의 메뉴 본문(보안 칸을 뺀 것). readStore는 보안 칸을 합쳐 돌려주므로 다시 나눈다. */
function menuBodyOf(store) {
  return JSON.parse(JSON.stringify(splitLinks(store.menu).menu));
}

/** AI에게 줄 지금 메뉴(가격 포함)와 고쳐 달라는 말. 사장이 JSON을 손으로 고치지 않게 한다(작업기록 3.67). */
function menuForAi(store) {
  const draft = { ...menuBodyOf(store), prices: { items: store.prices, opts: store.optPrices } };
  return ['아래는 우리 가게의 지금 메뉴 초안이야. 내가 말하는 대로 고쳐서, 같은 형식의 한 줄 JSON 하나만 코드 블록으로 줘.',
    '- 지금 있는 메뉴·옵션의 id는 바꾸지 마. 새 메뉴·옵션은 쓰지 않은 새 id를 써.',
    '- 가격은 prices.items(메뉴 id: 원), prices.opts(옵션 id: 원)에 정수로 적어.',
    '- 전화·결제 링크·주소 칸은 넣지 마(가게 웹앱에서 따로 바꾼다). 배민 같은 다른 앱 가격도 넣지 마.',
    '바꿀 내용: (여기에 적기)', '', JSON.stringify(draft)].join('\n');
}

async function managePage(ctx, flash = '') {
  const { config, reader, acct, storeId } = ctx;
  const store = await reader.readStore(storeId);
  // 미러는 자기 가게번호만 다룬다(명세 7.2). 이 미러가 이 가게를 다루지 않으면 손님 주문 페이지가 404다.
  const served = servesStore(config, storeId);
  const active = store.security?.active || null;
  const prof = active?.profiles || {};
  const optRows = (store.menu.optGroups || []).flatMap((g) => g.opts.map((o) => ({ ...o, group: g.name })));
  const field = (id, label, value, ph = '', extra = '') => `<label class="text">${label} <input id="${id}" value="${esc(value || '')}" placeholder="${esc(ph)}" ${extra}></label>`;
  app.innerHTML = `<div class="card"><h1>관리</h1>
    ${flash ? `<div class="note good" id="flash">${esc(flash)}</div>` : ''}
    <div id="err" class="bad"></div>
    <div id="page-alert"></div>
    ${pendingCard(store)}
    <h2>영업</h2>
    <p>${store.active ? '<span class="good">지금 주문을 받고 있습니다</span>' : '<span class="bad">지금 주문을 받지 않습니다</span>'}</p>
    <button class="${store.active ? 'ghost ' : ''}wide" id="active">${store.active ? '주문 잠시 멈추기' : '주문 다시 받기'}</button>
    <h2 id="vault">가게 금고</h2>
    <p class="muted small">손님 주문과 가게 처리를 체인에 기록하는 비용(가스)을 내는 이 가게의 금고입니다. 비면 손님이 주문할 수 없습니다. 누구나 채울 수 있고, 꺼내기는 이 가게 계정만 합니다.</p>
    <p>금고 잔액: <b id="vault-bal">확인 중…</b></p>
    <details id="vault-fill"><summary>금고 채우기</summary><div id="vault-fund"></div>
      <button class="wide" id="vault-in" disabled>가게 계정의 ETH를 금고에 넣기(지문·얼굴 인증)</button></details>
    <h3 id="caps">가스 값 상한</h3>
    <p class="muted small">금고가 대신 내는 가스의 상한입니다. 평소에는 그대로 두면 됩니다. Base 수수료가 크게 올라 상한을 넘으면 손님 주문과 접수가 멈추니, 그때 올리세요(올리는 일은 상한에 막히지 않습니다). 올려도 하루에 금고에서 나갈 수 있는 돈은 하루 대납액까지입니다.</p>
    <div id="caps-box" class="small">확인 중…</div>
    <h2>새 주문 알림 받는 기기</h2>
    <div id="push-list" class="small muted">확인 중…</div>
    <p class="muted small">${D.on ? `더하기는 바로, 빼기는 털린 계정이 알림을 끊지 못하게 ${D.at} 적용됩니다. 그 사이 남은 기기로 보안 알림이 가고, 맨 위 "이 변경 취소하기"로 되돌릴 수 있습니다.` : '더하기와 빼기 모두 바로 적용됩니다.'}</p>
    <h2>절감 추정</h2>
    <p class="muted small">정산된 주문을 이 휴대폰의 키로 풀어 직주문 매출을 더하고, 같은 주문을 배민 포장으로 받았다면 냈을 중개 이용료(${(BAEMIN_PICKUP_FEE_BPS / 100).toFixed(1)}%, 2025-04-14부터, 결제 수수료·부가세·광고비 제외)를 어림합니다. 추정이고, 배민 가격과는 무관합니다.</p>
    <button class="ghost" id="calc-save">계산하기</button> <div id="save-out" class="small"></div>
    <h2>품절</h2>
    <p class="muted small">체크하면 지문·얼굴 인증 뒤 바로 손님 화면에 품절로 보입니다.</p>
    <div class="form">${store.menu.items.map((i) => `<label class="check"><input type="checkbox" data-sold="${i.id}" ${store.soldOut[i.id] ? 'checked' : ''}> ${esc(i.name)}</label>`).join('')}</div>
    <h2>가격</h2>
    <div class="form">${store.menu.items.map((i) => `<label>${esc(i.name)} <span><input type="number" inputmode="numeric" data-price="${i.id}" value="${store.prices[i.id]}">원</span></label>`).join('')}
      ${optRows.map((o) => `<label><span>${esc(o.name)} <span class="muted small">옵션 · ${esc(o.group)}</span></span> <span>+<input type="number" inputmode="numeric" data-optprice="${o.id}" value="${store.optPrices[o.id] ?? 0}">원</span></label>`).join('')}</div>
    <button id="save" class="wide">가격 저장</button>
    <h2>메뉴 바꾸기</h2>
    <p class="muted small">메뉴 이름·설명·옵션을 바꾸거나 새 메뉴를 더할 때: ① "지금 메뉴 복사"를 눌러 AI 대화창에 붙여 넣고 바꿀 내용을 말하세요. ② AI가 준 새 초안을 복사해 "새 초안 붙여 넣기"를 누르고, 표가 맞으면 저장하세요. AI를 쓰지 않으면 "AI 없이 직접 고치기"에서 고칩니다.</p>
    <p><button class="ghost" id="copy-menu">① 지금 메뉴 복사</button> <button class="ghost" id="paste-menu">② 새 초안 붙여 넣기</button></p>
    <details id="direct-edit"><summary>AI 없이 직접 고치기</summary><div id="mf"></div></details>
    <div id="copy-msg" class="muted small"></div>
    <details id="new-raw"><summary class="small muted">직접 붙여 넣기</summary><textarea id="new-menu" rows="3" placeholder="AI가 준 한 줄을 길게 눌러 붙여 넣기"></textarea></details>
    <div id="new-preview"></div>
    <button id="save-new" class="wide" hidden>새 메뉴 저장</button>
    <h2>연락처·결제 링크</h2>
    <p class="muted small">${D.on ? `손님을 지키려고, 바꾸면 ${D.at} 적용됩니다. 그 사이 알림이 오고, 직접 바꾼 것이 아니면 취소할 수 있습니다.` : '바꾸면 바로 적용됩니다.'}</p>
    <div class="form">
      ${field('l-tel', '전화', active?.tel, '032-000-0000', 'inputmode="tel"')}
      ${field('l-pay', '카드 결제 링크(PG)', active?.payLink, 'https://…')}
      ${field('l-google', '구글 지도 프로필', prof.google, 'https://…')}
      ${field('l-kakao', '카카오맵 프로필', prof.kakao, 'https://…')}
      ${field('l-naver', '네이버 플레이스', prof.naver, 'https://…')}
    </div>
    <button id="save-contact" class="wide">연락처·결제 링크 저장(${D.after} 적용)</button>
    <h2>예약 주문</h2>
    <p class="small">지금: ${Number(store.params.maxDaysAhead) ? `${Number(store.params.maxDaysAhead)}일 앞까지 예약을 받습니다` : '예약을 받지 않습니다(바로 포장만)'}</p>
    <div class="form"><label>며칠 앞까지 받나(0이면 안 받음) <span><input id="days" type="number" min="0" max="7" value="${Number(store.params.maxDaysAhead)}">일</span></label></div>
    <button class="ghost" id="save-days">예약 설정 저장</button>
    <p class="muted small">손님은 준비 시작 전까지 무료로 취소할 수 있습니다. 예약 날수를 늘리는 것은 손님에게 불리하지 않아 바로 적용되고, 줄이면 ${D.after} 적용될 수 있습니다.</p>
    <h2>처음 오는 손님</h2>
    <p class="small">지금: ${store.params.firstPrepaidOnly ? '처음 주문하는 손님은 선결제만 받습니다' : '처음 손님도 매장 결제를 할 수 있습니다'}</p>
    <button class="ghost" id="first">${store.params.firstPrepaidOnly ? '처음 손님도 매장 결제 받기' : '처음 손님은 선결제만 받기'}</button>
    <p class="muted small">노쇼가 잦을 때 켜세요. 카드 선결제를 받는 가게만 켤 수 있고, 바로 적용됩니다(진행 중인 주문은 그대로). 대기 중인 다른 조건 변경이 있으면 함께 취소됩니다.</p>
    <h2>주문 열쇠 복구 코드</h2>
    <p class="small" id="key-line">${keyLine(wallets.load())}</p>
    <p><a class="button ghost" href="/store/backup">복구 코드 보기·넣기</a></p>
    <details class="adv" id="adv"><summary>고급(문제가 생겼을 때나 AI가 안내할 때만)</summary>
      <h3>주문 페이지 판</h3>
      <p class="muted small">이 주소에 올린 주문 페이지 파일의 지문(빌드 해시)을 기록해 둡니다. 손님 화면과 손님 AI가 파일이 바꿔치기되지 않았는지 대조합니다. 처음은 바로, 바꾸면 ${D.on ? `${D.after} 적용되고 그 사이 대기 변경 취소로 되돌릴 수 있습니다` : '바로 적용됩니다'}.</p>
      <div id="page-version" class="muted small">확인 중…</div>
      <h3>구글 Search Console 확인 값</h3>
      <p class="muted small">구글에 가게 페이지를 직접 알릴 때만 씁니다(등록 도우미 5단계). HTML 태그의 content="…" 안의 값만 넣습니다.</p>
      <p class="row"><input id="seo-google" value="${esc(store.menu.seo?.google || '')}" size="24" placeholder="content 값"> <button class="ghost" id="save-seo">넣기</button></p>
      <h3>메뉴 본문 직접 고치기(JSON)</h3>
      <textarea id="menu-body" rows="10">${esc(JSON.stringify(menuBodyOf(store), null, 2))}</textarea>
      <p><button class="ghost" id="save-menu">메뉴 본문 저장</button></p>
      <h3>보안 칸 직접 고치기(JSON)</h3>
      <p class="muted small">${esc(Object.values(LINK_NAMES).join(', '))}입니다. 처음 설정은 바로, 그 뒤 바꾸면 ${D.after} 적용됩니다.</p>
      <textarea id="links" rows="7">${esc(JSON.stringify(active || { mirrors: [location.origin] }, null, 2))}</textarea>
      <p><button class="ghost" id="save-links">보안 칸 바꾸기(${D.after} 적용)</button></p>
      <h3>금고에서 꺼내기</h3>
      <p class="muted small">가게를 닫을 때 등. 받을 주소(거래소 입금 주소 등, Base 네트워크)를 적으세요. 가게 계정에는 돈을 다른 곳으로 보내는 기능이 없어 금고에서 바로 보냅니다.</p>
      <div class="form"><label class="text">받을 주소 <input id="wd-to" placeholder="0x…"></label><label class="text">금액(ETH) <input id="wd-amt" inputmode="decimal" placeholder="0.001"></label></div>
      <button class="ghost" id="wd">금고에서 꺼내기(지문·얼굴 인증)</button>
      <h3>휴대폰을 잃어버렸을 때</h3>
      <p class="muted small">접수·준비 완료·QR 확인을 인증 없이 하게 하는 휴대폰 안의 열쇠(주문 처리 키)를 지웁니다. 잃어버린 휴대폰으로는 돈이 걸린 일, 취소, 노쇼, 메뉴, 보안 칸을 바꿀 수 없습니다. 그 휴대폰으로 가던 새 주문 알림은 위의 "새 주문 알림 받는 기기"에서 뺍니다(${D.after}).</p>
      <p class="small">${acct.usesOrderKey ? '이 휴대폰의 열쇠가 등록돼 있습니다.' : '이 휴대폰의 열쇠는 등록돼 있지 않습니다.'}</p>
      <button class="ghost" id="ok-clear">등록된 열쇠 지우기(지문·얼굴 인증)</button>
      <h3>다른 주소로 옮기기</h3>
      <p class="muted small">주문 페이지를 새 주소(새 Cloudflare 프로젝트)로 옮길 때, 이 가게 계정을 새 주소의 패스키로 옮깁니다. 새 주소의 /store/move-in에서 시작하세요.</p>
      <p><a class="button" href="/store/move-out">이 가게 계정을 새 주소로 옮기기</a></p>
      ${served ? '' : mirrorConfigCard(config, storeId, ctx.rawConfig)}
    </details></div>`;
  const run = async (btn, calls, msg = '저장했습니다 ✓') => {
    $('#err').textContent = '';
    const done = busy(btn, '지문·얼굴 인증 뒤 저장하는 중…');
    try { await acct.send(calls); managePage(ctx, msg); } catch (e) { done(); showErr(e); }
  };
  $('#active').onclick = () => run($('#active'), [call(reader.reg, 'setActive', [BigInt(storeId), !store.active])], store.active ? '주문을 멈췄습니다 ✓' : '주문을 다시 받습니다 ✓');
  // 첫 손님 선결제만(작업기록 3.49): 선결제 수단(PG)이 없으면 켤 수 없다(컨트랙트가 NoPayment로 거부).
  $('#first').onclick = () => {
    if (!store.params.firstPrepaidOnly && !(Number(store.params.payments) & 3)) { $('#err').textContent = '카드 선결제를 받는 가게만 켤 수 있습니다'; return; }
    run($('#first'), [call(reader.reg, 'updateParams', [BigInt(storeId), { ...store.params, firstPrepaidOnly: !store.params.firstPrepaidOnly }])]);
  };
  // 절감 추정(명세 7.5 장점 표시): 정산 주문의 봉인을 이 기기 키로 풀어 매출을 더한다. 주문 수가 많으면 시간이 걸린다(최근 1,000건).
  $('#calc-save').onclick = async () => {
    const done = busy($('#calc-save'), '계산 중…');
    try {
      const ids = (await reader.ordersOfStore(storeId, 0, 1000)).map(Number);
      const settled = (await Promise.all(ids.map((id) => reader.readOrder(id)))).filter((o) => Number(o.status) === 6);
      let sum = 0;
      let opened = 0;
      for (const o of settled) {
        const d = await openOrder(ctx, store, o);
        if (d.c?.foodAmount) { sum += Number(d.c.foodAmount); opened++; }
      }
      const fee = Math.round((sum * BAEMIN_PICKUP_FEE_BPS) / 10000);
      $('#save-out').innerHTML = `정산된 직주문 ${opened}건, 매출 ${won(sum)}. 같은 주문을 배민 포장으로 받았다면 중개 이용료로 약 <b>${won(fee)}</b>을 냈을 것입니다(추정).${opened < settled.length ? ` 이 기기 키로 풀지 못한 주문 ${settled.length - opened}건은 빠졌습니다.` : ''}`;
      done('다시 계산');
    } catch (e) { done(); showErr(e); }
  };
  // 알림 받는 기기(작업기록 3.72): 칸마다 받는 곳(푸시 서비스)과 이 휴대폰인지, 빼기(7일 뒤)
  Promise.all([reader.pushSlots(storeId), existingDeviceTarget().catch(() => null)]).then(([slots, mine]) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const live = slots.filter((x) => !(x.removeAt && x.removeAt <= nowSec));
    if (!live.length) { $('#push-list').textContent = '알림 받는 기기가 없습니다. 주문 화면 맨 위에서 이 휴대폰 알림을 켜세요.'; return; }
    const host = (t) => { try { return new URL(t.e).hostname.replace(/^(fcm\.googleapis\.com)$/, '안드로이드·크롬').replace(/push\.apple\.com$/, '아이폰'); } catch { return '알 수 없음'; } };
    $('#push-list').innerHTML = `<ul class="lines">${live.map((x) => `<li><span class="grow">${x.target ? esc(host(x.target)) : '형식이 맞지 않는 칸'}${mine && x.target && mine.e === x.target.e ? ' <b>(이 휴대폰)</b>' : ''}</span>
      ${x.removeAt ? `<span class="bad small">${esc(hm(x.removeAt))}에 빠짐</span>` : `<button class="ghost small" data-rm="${x.index}">빼기(${D.after})</button>`}</li>`).join('')}</ul>`;
    app.querySelectorAll('button[data-rm]').forEach((b) => {
      b.onclick = () => { if (confirm(`이 기기를 ${D.after} 알림에서 뺄까요?${D.cancel}`)) run(b, [call(reader.reg, 'removePushTarget', [BigInt(storeId), BigInt(b.dataset.rm)])], `${D.after} 빠집니다.${D.cancel} ✓`); };
    });
  }).catch(() => {});
  $('#save-days').onclick = () => {
    const days = Math.max(0, Math.min(7, Number($('#days').value) || 0));
    if (days === Number(store.params.maxDaysAhead)) { $('#err').textContent = '바뀐 것이 없습니다'; return; }
    run($('#save-days'), [call(reader.reg, 'updateParams', [BigInt(storeId), { ...store.params, maxDaysAhead: days }])], '예약 설정을 저장했습니다 ✓');
  };
  app.querySelectorAll('input[data-sold]').forEach((cb) => {
    cb.onchange = () => run(cb, [call(reader.reg, 'setSoldOut', [BigInt(storeId), [Number(cb.dataset.sold)], cb.checked])], cb.checked ? '품절로 바꿨습니다 ✓' : '다시 팝니다 ✓');
  });
  $('#save').onclick = () => {
    const read = (sel, attr) => [...app.querySelectorAll(sel)].map((i) => ({ id: Number(i.dataset[attr]), price: Number(i.value) }));
    const items = read('input[data-price]', 'price');
    const opts = read('input[data-optprice]', 'optprice');
    if (items.some((x) => !Number.isInteger(x.price) || x.price <= 0) || opts.some((x) => !Number.isInteger(x.price) || x.price < 0)) { $('#err').textContent = '가격은 원 단위 정수로 넣으세요(메뉴는 0원보다 커야 합니다)'; return; }
    const changed = (xs, now) => xs.filter((x) => x.price !== Number(now[x.id] ?? 0));
    const ci = changed(items, store.prices);
    const co = changed(opts, store.optPrices);
    if (!ci.length && !co.length) { $('#err').textContent = '바뀐 가격이 없습니다'; return; }
    run($('#save'), [call(reader.reg, 'setPrices', [BigInt(storeId), ci.map((x) => ({ id: x.id, price: BigInt(x.price) })), co.map((x) => ({ id: x.id, price: BigInt(x.price) }))])], '가격을 저장했습니다 ✓');
  };
  const saveMenu = (btn, body, extra = [], msg) => {
    if (!body?.items?.length || !body.seller?.name) { $('#err').textContent = '메뉴(items)와 상호(seller.name)가 필요합니다'; return; }
    // 보안 칸 이름의 칸이 섞여 있으면 메뉴 본문에서 뺀다(보안 칸은 setLinks로만). 다른 채널 가격(posted)과 모르는 칸도 뺀다(작업기록 3.66).
    const { menu } = splitLinks(cleanMenu(body));
    run(btn, [call(reader.reg, 'updateMenu', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(menu)))]), ...extra], msg);
  };
  // 메뉴 바꾸기: 지금 메뉴 복사 → AI → 새 초안 붙여 넣기 → 표 확인 → 저장(메뉴 본문과 가격을 서명 한 번에)
  $('#copy-menu').onclick = async () => {
    try { await navigator.clipboard.writeText(menuForAi(store)); $('#copy-msg').textContent = '복사했습니다. AI 대화창에 붙여 넣고 "바꿀 내용"을 적으세요.'; }
    catch { $('#copy-msg').textContent = '복사가 막혔습니다. 고급 → 메뉴 본문 직접 고치기의 글을 길게 눌러 복사하세요.'; }
  };
  let newDraft = null;
  const showNew = () => {
    const text = $('#new-menu').value.trim();
    $('#new-preview').innerHTML = draftPreview(text, { forUpdate: true });
    newDraft = null;
    try { const d = JSON.parse(text); if (!checkDraft(d).errors.length) newDraft = d; } catch {}
    $('#save-new').hidden = !newDraft;
  };
  $('#new-menu').addEventListener('input', showNew);
  // AI 없이 직접 고치기(작업기록 3.95): 지금 메뉴(가격 포함)로 칸을 채우고, 있던 메뉴·옵션 번호는 지킨다. 저장은 붙여 넣기와 같다.
  $('#direct-edit').addEventListener('toggle', () => {
    if (!$('#direct-edit').open) return;
    const now = { ...menuBodyOf(store), prices: { items: store.prices, opts: store.optPrices } };
    mountMenuForm($('#mf'), { draft: now, base: now, seller: 'update', onChange: (d) => { $('#new-menu').value = JSON.stringify(d); showNew(); } });
  });
  $('#paste-menu').onclick = async () => {
    try { $('#new-menu').value = (await navigator.clipboard.readText()).trim(); $('#direct-edit').open = false; showNew(); }
    catch { $('#new-raw').open = true; $('#new-menu').focus(); $('#err').textContent = '붙여 넣기를 허용하지 않았습니다. "직접 붙여 넣기" 칸을 길게 눌러 붙여 넣으세요.'; }
  };
  $('#save-new').onclick = () => {
    if (!newDraft) return;
    const { prices, ...body } = newDraft;
    if (store.menu.seo && !body.seo) body.seo = store.menu.seo; // 검색 등록 값은 AI가 빠뜨려도 지키기
    const extra = prices ? [call(reader.reg, 'setPrices', [BigInt(storeId),
      body.items.map((i) => ({ id: i.id, price: BigInt(prices.items?.[i.id] ?? 0) })),
      (body.optGroups || []).flatMap((g) => g.opts.map((o) => ({ id: o.id, price: BigInt(prices.opts?.[o.id] ?? 0) })))])] : [];
    saveMenu($('#save-new'), body, extra, '새 메뉴를 저장했습니다 ✓');
  };
  // 연락처·결제 링크(보안 칸) 폼. 주문 페이지 주소·새 위치·알림 칸은 지금 값 그대로 둔다.
  $('#save-contact').onclick = () => {
    const v = (id) => $(id).value.trim();
    const url = (x) => !x || /^https:\/\/[^\s]+$/.test(x);
    const [tel, payLink, google, kakao, naver] = ['#l-tel', '#l-pay', '#l-google', '#l-kakao', '#l-naver'].map(v);
    if (![payLink, google, kakao, naver].every(url)) { $('#err').textContent = '링크는 https://로 시작해야 합니다'; return; }
    const profiles = Object.fromEntries(Object.entries({ ...prof, google, kakao, naver }).filter(([, u]) => u));
    const next = { ...(active || { mirrors: [location.origin] }), tel: tel || undefined, payLink: payLink || undefined, profiles: Object.keys(profiles).length ? profiles : undefined };
    const clean = Object.fromEntries(Object.entries(next).filter(([, x]) => x !== undefined));
    if (JSON.stringify(clean) === JSON.stringify(active || {})) { $('#err').textContent = '바뀐 것이 없습니다'; return; }
    run($('#save-contact'), [call(reader.reg, 'setLinks', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(clean)))])], active && D.on ? `저장했습니다. ${D.after} 적용됩니다 ✓` : '저장했습니다 ✓');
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
  // 주문 페이지 판: 체인 약속과 이 미러의 빌드 해시를 나란히 보이고(고급), 다르면 맨 위에 약속 버튼을 낸다.
  mirrorPageHash().then((mine) => {
    const ph = store.pageHash || {};
    const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '없음');
    const same = mine && ph.current && mine.toLowerCase() === ph.current.toLowerCase();
    const pendingSame = mine && ph.pending && mine.toLowerCase() === ph.pending.toLowerCase();
    $('#page-version').innerHTML = `기록한 판: <code>${esc(short(ph.current))}</code>${ph.since ? ` (${esc(kst(ph.since))}부터)` : ''}${ph.pending ? `, 바뀔 예정 <code>${esc(short(ph.pending))}</code> ${esc(kst(ph.pendingAt))} 적용` : ''}<br>
      이 주소의 파일: <code>${esc(short(mine))}</code> ${same ? '<span class="good">같음</span>' : ''}`;
    if (mine && !same && !pendingSame) {
      $('#page-alert').innerHTML = `<div class="note">이 주소에 새 주문 페이지 파일이 올라와 있습니다. 직접 올린 것이면 기록하세요${ph.current && D.on ? `(손님 보호를 위해 ${D.after} 적용)` : ''}. 직접 올린 것이 아니면 Cloudflare 계정을 점검하세요.
        <button class="ghost" id="set-page">새 판 기록하기</button></div>`;
      $('#set-page').onclick = () => run($('#set-page'), [call(reader.reg, 'setPageHash', [BigInt(storeId), mine])], ph.current && D.on ? `기록했습니다. ${D.after} 적용됩니다 ✓` : '기록했습니다 ✓');
    }
  });
  $('#save-links').onclick = () => {
    let l;
    try { l = JSON.parse($('#links').value); } catch { $('#err').textContent = '보안 칸 JSON 형식이 맞지 않습니다'; return; }
    const linkErr = checkLinks(l, { origin: location.origin }); // https 주소만(작업기록 3.98)
    if (linkErr.length) { $('#err').textContent = linkErr.join(' '); return; }
    run($('#save-links'), [call(reader.reg, 'setLinks', [BigInt(storeId), bytesToHex(new TextEncoder().encode(JSON.stringify(l)))])]);
  };
  $('#ok-clear').onclick = () => run($('#ok-clear'), [setOrderKeyCall(acct, ZERO32, ZERO32)], '열쇠를 지웠습니다 ✓');
  // 가게 금고(작업기록 3.69): 잔액, 채우기(가게 계정 주소로 ETH → 금고에 넣기), 꺼내기
  reader.vaultOf(storeId).then((v) => { $('#vault-bal').textContent = v == null ? '이 배포에는 가게 금고가 없습니다' : `${ethText(v)} (주문 약 ${ordersLeft(v)}건분, 추정)`; }).catch(() => {});
  if (location.hash === '#vault') { $('#vault-fill').open = true; $('#vault').scrollIntoView({ block: 'start' }); }
  capsBox(ctx, $('#caps-box'), run).then(() => { if (location.hash === '#caps') $('#caps').scrollIntoView({ block: 'start' }); }).catch(() => { $('#caps-box').textContent = '상한을 읽지 못했습니다'; });
  let stopFund = null;
  const openFill = () => {
    if (stopFund || !$('#vault-fill').open) return;
    stopFund = fundBox($('#vault-fund'), reader, acct.address, (b) => { $('#vault-in').disabled = b < 20_000_000_000_000n; });
  };
  $('#vault-fill').addEventListener('toggle', openFill);
  openFill();
  $('#vault-in').onclick = async () => {
    $('#err').textContent = '';
    const done = busy($('#vault-in'), '지문·얼굴 인증 뒤 넣는 중…');
    try {
      const { deposited } = await acct.sendWithDeposit((value) => [vaultDepositCall(config, storeId, value)]);
      stopFund?.();
      managePage(ctx, `금고에 ${ethText(deposited)}를 넣었습니다 ✓`);
    } catch (e) { done(); showErr(e); }
  };
  $('#wd').onclick = () => {
    const to = $('#wd-to').value.trim();
    let amt;
    try { amt = BigInt(Math.round(Number($('#wd-amt').value) * 1e18)); } catch { amt = 0n; }
    if (!/^0x[0-9a-fA-F]{40}$/.test(to) || !(amt > 0n)) { $('#err').textContent = '받을 주소(0x로 시작하는 42글자)와 금액을 적으세요'; return; }
    if (!confirm(`금고에서 ${ethText(amt)}를 ${to}로 보낼까요? 주소가 틀리면 되찾을 수 없습니다.`)) return;
    run($('#wd'), [{ to: config.gasFund, data: encodeFunctionData({ abi: vaultAbi, functionName: 'withdraw', args: [BigInt(storeId), to, amt] }) }], '꺼냈습니다 ✓');
  };
  wireClaimHere(ctx);
  wireCancelLinks(ctx, () => managePage(ctx, '변경을 취소했습니다 ✓'));
}

main().catch((e) => { app.innerHTML = `<div class="card bad">${esc(friendly(e))}</div>`; });
