// 주문 화면(S2)의 "이 주문의 돈은 어디 있나" 한 줄과 가게 확인 항목(명세 5.1·7.5, 작업기록 3.52).
// 확인 항목은 배지 하나로 합치지 않고 나열한다. 이 화면이 스스로 확인하지 못하는 것은 "확인 못 함"이라고 쓰고, 어디서 확인하는지 적는다.
// 이 화면도 미러가 준 코드라 나쁜 미러는 이 글도 바꿀 수 있다. 그래서 독립 확인(지침의 정품 레지스트리, 지도 프로필, 검증 도구)을 함께 적는다.
// 2026-11-30(작업기록 3.67): 손님이 읽을 말로 고치고, 목록은 접어 둔다. 주의할 항목(빨간 줄)이 있으면 펼치고 주문 버튼 위에도 알린다.
// 레지스트리 주소·해시 같은 기술 값은 "기술 정보"로 한 번 더 접는다.
import { esc, kst } from './ui.js';
import { declaredMirror, isHttpsUrl } from '../../core/order.mjs';
import { recomputePageBuild, pageVersionText } from '../../core/page-build.mjs';

/** payment: 0 토큰 에스크로, 1 PG 선결제, 2 매장 결제(core/order.mjs PAYMENT) */
export function moneyLine(payment, config) {
  if (payment === 2) return '돈은 매장에서 직접 냅니다. 이 화면에서는 돈이 나가지 않습니다.';
  if (payment === 1) return '카드 결제는 주문 뒤 열리는 가게의 결제창(PG)에서 합니다. 창이 열리지 않으면 주문 상태 화면의 "결제하기"를 누르세요. 주문이 취소되면 가게가 돌려줄 금액이 기록에 남습니다.';
  if (payment === 0) return `음식값은 에스크로(${config.escrow})에 맡겨지고, 매장에서 QR을 확인한 뒤 가게로 갑니다.`;
  return '';
}

const row = (id, label, html) => `<li id="${id}"><b>${esc(label)}</b>: <span class="v">${html}</span></li>`;

/** 처음 그릴 때의 확인 항목. 비동기로 채우는 칸(이전 거래, 페이지 판)은 "확인 중"으로 둔다. */
export function trustCard(store, config, origin = location.origin) {
  const sec = store.security?.active || {};
  const page = `${origin}/s/${store.storeId}/`;
  const profiles = Object.values(store.menu.profiles || sec.profiles || {}).filter(isHttpsUrl); // https 주소만 링크로(작업기록 3.98)
  const declared = declaredMirror(store.menu, origin);
  const pending = store.security?.pendingAt
    ? `<span class="bad">${esc(store.security.changed.join(', ') || '보안 칸')}이(가) ${esc(kst(store.security.pendingAt))}에 바뀔 예정입니다. 가게가 직접 바꾼 것인지 매장에 물어보세요</span>`
    : '바뀔 예정인 것 없음';
  const tel = store.menu.seller?.tel;
  const bad = declared === false || Boolean(store.security?.pendingAt);
  return `<details class="card" id="trust"${bad ? ' open' : ''}><summary><b>가게 확인 항목</b> <span class="muted small">진짜 가게인지 판단할 근거</span></summary>
    <p class="muted small">점수가 아니라 근거 목록입니다. 이 화면이 확인하지 못한 것은 "확인 못 함"으로 적었습니다.</p>
    <ul class="trust">
      ${row('t-done', '이전 거래', '확인 중…')}
      ${row('t-sec', '주문 주소', `${declared === true ? '가게가 직접 적은 주소입니다' : declared === false ? '<span class="bad">가게가 적은 주소 목록에 없는 주소입니다. 매장에 물어보세요</span>' : '가게가 주소 목록을 적지 않았습니다'}. ${pending}.`)}
      ${row('t-profile', '공식 프로필', `확인 못 함. 구글 지도·카카오맵에서 상호·주소로 이 가게를 직접 찾아, 웹사이트 칸이 이 페이지 주소인지 보세요.${profiles.length ? ` 가게가 적은 프로필(찾기 힌트): ${profiles.map((u) => `<a href="${esc(u)}" rel="noopener" target="_blank">${esc(u)}</a>`).join(', ')}` : ''}`)}
      ${row('t-route', '가게에서 받은 QR', '확인 못 함. 매장 직원·영수증에서 받은 QR로 왔다면 가장 확실한 근거입니다.')}
      ${row('t-tel', '전화', tel ? `가게가 적은 번호 ${esc(tel)}. 지도 앱의 번호와 같은지는 확인 못 함(다르면 매장에 직접 물어보세요).` : '가게가 적은 번호 없음')}
      ${row('t-biz', '사업자', store.menu.seller?.bizNo ? `등록번호 ${esc(store.menu.seller.bizNo)}. 휴·폐업 여부는 이 화면에서 확인 못 함. 배달앱·지도 앱에서 이 가게가 지금 영업 중인지 보세요.` : '사업자등록번호 없음')}
      ${row('t-page', '화면 판', '확인 중…')}
    </ul>
    <details class="small"><summary>기술 정보</summary><ul class="trust">
      ${row('t-registry', '레지스트리', `체인 ${esc(config.chainId)}, <code>${esc(config.registry)}</code>. 정품 레지스트리인지는 손님 AI의 지침(정품 레지스트리가 박혀 있음)으로 대조합니다.`)}
      ${row('t-chain', '체인 등록', `이 화면은 체인에서 바로 읽었습니다: 가게번호 ${esc(store.storeId)}, 상호 ${esc(store.menu.seller?.name)}, 메뉴 버전 ${esc(store.menuVersion)}.`)}
      <li><b>주문 페이지 주소</b>: <code>${esc(page)}</code></li>
      <li id="t-page-tech"><b>화면 판 대조</b>: <span class="v">확인 중…</span></li>
    </ul></details></details>`;
}

/** 이전 거래(이 기기 지갑과 그 가게의 정산 주문 수)와 화면 판(이 미러 파일로 다시 계산)을 채운다.
 *  돌려주는 값: 주의할 항목 글 목록(없으면 빈 배열). 부르는 쪽이 주문 버튼 위에 알린다. */
export async function fillTrust(store, reader, { address = null, nowSec = Math.floor(Date.now() / 1000), fetchImpl = fetch } = {}) {
  const set = (id, html) => { const el = document.getElementById(id)?.querySelector('.v'); if (el) el.innerHTML = html; };
  const day = (t) => new Date((Number(t) + 9 * 3600) * 1000).toISOString().slice(0, 10);
  const warnings = [];
  if (!address) set('t-done', '이 휴대폰으로 이 가게와 거래한 적이 없습니다(처음 주문, 이 기기에 지갑이 없습니다).');
  else {
    try {
      const n = await reader.relationOf(store.storeId, address);
      set('t-done', n > 0 ? `<span class="good">이 휴대폰으로 이 가게에서 받은 주문 ${n}건</span>` : '이 휴대폰으로 이 가게에서 받은 주문 없음(처음 거래, 정산한 주문 없음)');
    } catch { set('t-done', '확인 못 함(기록 읽기 실패)'); }
  }
  let computed = null;
  let filesBad = null;
  try {
    const r = await recomputePageBuild(
      async (p) => (await fetchImpl(p)).json(),
      async (p) => { const res = await fetchImpl(p); if (!res.ok) throw new Error(String(res.status)); return res.arrayBuffer(); },
    );
    computed = r.bad.length ? null : r.hash;
    if (r.bad.length) filesBad = r.bad;
  } catch {}
  if (filesBad) {
    set('t-page', '<span class="bad">이 주문 페이지의 파일이 가게가 약속한 것과 다릅니다. 주문하지 말고 매장에 물어보세요</span>');
    set('t-page-tech', `<span class="bad">파일 목록과 다름: ${esc(filesBad.join(', '))}</span>`);
    warnings.push('이 주문 페이지의 파일이 가게가 약속한 것과 다릅니다.');
  } else {
    const v = pageVersionText(store.pageHash, computed, nowSec, day);
    const plain = v.ok === true ? '<span class="good">가게가 약속한 화면 판과 같습니다</span>'
      : v.ok === false ? '<span class="bad">가게가 약속한 화면 판과 다릅니다. 주문하지 말고 매장에 물어보세요</span>'
      : '확인 못 함';
    const recent = /최근 변경 \d+일 전|부터 그대로|바뀔 예정/.exec(v.text);
    set('t-page', `${plain}${recent ? ` <span class="muted">(${esc(v.text.split(', ').slice(1).join(', '))})</span>` : ''}`);
    set('t-page-tech', `<span class="${v.ok === true ? 'good' : v.ok === false ? 'bad' : ''}">${esc(v.text)}</span>. 이 화면이 스스로 다시 계산한 값입니다. 독립 대조는 검증 도구(verify-page)로 합니다.`);
    if (v.ok === false) warnings.push('이 주문 페이지가 가게가 약속한 화면 판과 다릅니다.');
  }
  return warnings;
}
