// 화면 공용: 설정 읽기, 표시 형식, 사진(해시 확인).
import { won, kst, resolveMirrorStores, withMirrorStores } from '../../core/order.mjs';
import { makeReader } from '../../core/chain.mjs';
import { josa } from '../../site/render.mjs';

export { won, kst };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const $ = (sel) => document.querySelector(sel);

// 미러 설정(mirror.json)과 이름(brand.json, 명세 7.6). 화면에 보이는 이름은 brand.json에서만 가져온다.
// 코드에 이름을 적지 않아 같은 코드를 다른 이름으로 띄울 수 있다(리허설, 작업기록 3.50).
let cached;
export async function loadConfig() {
  if (!cached) {
    const r = await fetch('/mirror.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('이 미러에 설정 파일(mirror.json)이 없습니다');
    const config = await r.json();
    let brand = { name: '', keyword: '', skillName: 'store' };
    try { const b = await fetch('/brand.json'); if (b.ok) brand = await b.json(); } catch {}
    const reader = makeReader(config);
    // 설정에 가게번호가 없으면 체인의 "이 미러 주소를 처음 적은 가게"로 찾는다(작업기록 3.62). 못 읽으면 설정 그대로 둔다.
    let stores = [];
    try { stores = await resolveMirrorStores(config, reader, location.origin); } catch {}
    cached = { config: withMirrorStores(config, stores), rawConfig: config, brand, reader };
  }
  return cached;
}
/** 등록 직후처럼 이 미러의 가게가 바뀌었을 때 설정을 다시 읽게 한다. */
export function resetConfig() { cached = undefined; }

export function left(t, now) {
  const s = Number(t) - now;
  if (!t || Number(t) === 0) return '';
  if (s <= 0) return '지남';
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분 남음` : `${m}분 ${s % 60}초 남음`;
}

/** 메뉴 사진: 미러의 /photos/<sha256>에서 받아 메뉴 본문의 해시와 맞을 때만 보여준다(명세 2.2). */
export async function hydratePhotos(root = document) {
  for (const img of root.querySelectorAll('img[data-sha256]')) {
    const h = img.dataset.sha256;
    try {
      const buf = await (await fetch(`/photos/${h}`)).arrayBuffer();
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      const hex = [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (hex === h) img.src = URL.createObjectURL(new Blob([buf]));
      else img.remove();
    } catch { img.remove(); }
  }
}
export const photoTag = (item, cls = 'photo') => {
  const h = String(item.img || '').replace(/^sha256-/, '');
  return /^[0-9a-f]{64}$/.test(h) ? `<img class="${cls}" data-sha256="${h}" alt="">` : '';
};

export function sellerFooter(menu, config, brand = {}) {
  const s = menu.seller || {};
  // 빈 칸은 빼고 보인다(리허설 가상 가게처럼 번호가 없는 경우)
  const parts = [`판매자: ${esc(s.name)}`, s.bizNo && `사업자등록번호 ${esc(s.bizNo)}`, s.mailOrderNo && `통신판매업 ${esc(s.mailOrderNo)}`, s.addr && esc(s.addr), s.tel && esc(s.tel)].filter(Boolean);
  return `<footer class="muted">${parts.join(' · ')}<br>
  호스팅: ${esc(config.hostingOperator || '가게')} · 가게가 직접 올린 정보입니다. ${esc(brand.name || '이 주문 방식')}에는 중개자가 없고 수수료가 0원입니다.${!config.hideDocsLink && /^https:\/\//.test(brand.docsUrl || '') ? ` <a href="${esc(brand.docsUrl)}" rel="nofollow">${esc(brand.name)}${josa(brand.name, '란')}? 가게도 0%로 등록하기</a>` : ''}</footer>`;
}

/** 짧은 시각(오늘이면 "오후 9:40", 다른 날이면 "12월 1일 오후 9:40"). 손님·사장 화면용. */
export function hm(ts, nowMs = Date.now()) {
  if (!ts || Number(ts) === 0) return '';
  const d = new Date(Number(ts) * 1000);
  const opt = { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit' };
  const day = (x) => x.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul' });
  const t = d.toLocaleTimeString('ko-KR', opt);
  return day(d) === day(new Date(nowMs)) ? t : `${d.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric' })} ${t}`;
}

/** 오류를 사장·손님이 알아들을 말로(작업기록 3.67). 지갑·번들러·체인의 영어 오류를 그대로 보이지 않는다.
 *  우리가 직접 쓴 한국어 문장은 그대로 둔다. 원문은 errHtml의 "자세한 오류"에 접어 둔다. */
export function friendly(e) {
  const raw = String(e?.shortMessage || e?.message || e || '');
  // 요청은 보냈는데 결과(영수증)를 기다리다 시간이 지났다. 이미 처리됐을 수 있어 다시 누르기 전에 확인하게 한다(작업기록 3.98).
  if (/Timed out while waiting for User Operation|UserOperationReceiptNotFound|could not be found\. The User Operation/i.test(raw)) return '보낸 요청의 결과를 아직 확인하지 못했습니다. 이미 처리됐을 수 있으니 다시 누르기 전에 "내 주문"(가게는 주문 화면)을 새로 고쳐 먼저 확인하세요.';
  if (e?.name === 'NotAllowedError' || /not allowed|timed out or was not allowed|NotAllowedError|AbortError/i.test(raw)) return '지문·얼굴 인증이 끝나지 않았습니다. 다시 눌러 주세요.';
  if (/Failed to fetch|NetworkError|network error|fetch failed|ECONN|timeout|timed out|시간 초과/i.test(raw)) return '연결이 불안정합니다. 잠시 뒤 다시 눌러 주세요.';
  if (/[가-힣]/.test(raw) && !/0x[0-9a-fA-F]{8}/.test(raw)) return raw;
  return '처리하지 못했습니다. 잠시 뒤 다시 눌러 주세요. 계속되면 아래 "자세한 오류"를 AI에게 보여 주세요.';
}
export function errHtml(e) {
  const raw = String(e?.shortMessage || e?.message || e || '');
  const f = friendly(e);
  return `${esc(f)}${f !== raw && raw ? `<details class="small muted"><summary>자세한 오류</summary>${esc(raw)}</details>` : ''}`;
}
/** #err 칸(또는 el)에 오류를 보인다. */
export function showErr(e, el = document.querySelector('#err')) { if (el) el.innerHTML = errHtml(e); }

export function busy(btn, text) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = text;
  return (msg) => { btn.disabled = false; btn.textContent = msg ?? old; };
}
