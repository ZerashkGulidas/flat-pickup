// 주문 화면(S2)의 "이 주문의 돈은 어디 있나" 한 줄과 가게 확인 항목(명세 5.1·7.5, 작업기록 3.52).
// 확인 항목은 배지 하나로 합치지 않고 나열한다. 이 화면이 스스로 확인하지 못하는 것은 "확인 못 함"이라고 쓰고, 어디서 확인하는지 적는다.
// 이 화면도 미러가 준 코드라 나쁜 미러는 이 글도 바꿀 수 있다. 그래서 독립 확인(지침의 정품 레지스트리, 지도 프로필, 검증 도구)을 함께 적는다.
import { esc, kst } from './ui.js';
import { declaredMirror } from '../../core/order.mjs';
import { recomputePageBuild, pageVersionText } from '../../core/page-build.mjs';

/** payment: 0 토큰 에스크로, 1 PG 선결제, 2 매장 결제(core/order.mjs PAYMENT) */
export function moneyLine(payment, config) {
  if (payment === 2) return '이 주문의 돈: 체인에 돈이 없습니다. 매장에서 결제합니다.';
  if (payment === 1) return '이 주문의 돈: 카드 결제는 가게가 계약한 PG 결제창에서 합니다. 체인에는 돈이 없고, 취소하면 가게가 돌려줄 몫을 체인에 기록합니다.';
  if (payment === 0) return `이 주문의 돈: 음식값은 에스크로(${config.escrow})에 보관되고, 매장에서 수령 코드를 확인한 뒤 가게로 갑니다.`;
  return '';
}

const row = (id, label, html) => `<li id="${id}"><b>${esc(label)}</b>: <span class="v">${html}</span></li>`;

/** 처음 그릴 때의 확인 항목. 비동기로 채우는 칸(완료 주문, 페이지 버전)은 "확인 중"으로 둔다. */
export function trustCard(store, config, origin = location.origin) {
  const sec = store.security?.active || {};
  const page = `${origin}/s/${store.storeId}/`;
  const profiles = Object.values(store.menu.profiles || sec.profiles || {}).filter(Boolean);
  const declared = declaredMirror(store.menu, origin);
  const pending = store.security?.pendingAt
    ? `<span class="bad">${esc(store.security.changed.join(', ') || '보안 칸')} 변경이 ${esc(kst(store.security.pendingAt))}에 적용될 예정</span>`
    : '바뀔 예정인 칸 없음';
  const tel = store.menu.seller?.tel;
  return `<div class="card"><h2>가게 확인 항목</h2>
    <p class="muted small">하나로 합친 점수가 아닙니다. 이 화면이 확인하지 못한 것은 "확인 못 함"으로 적었습니다.</p>
    <ul class="trust">
      ${row('t-done', '완료 주문', '확인 중…')}
      ${row('t-profile', '공식 프로필', `확인 못 함. 구글 지도·카카오맵에서 상호·주소로 이 가게를 따로 찾아, 웹사이트 칸이 <code>${esc(page)}</code>인지 보세요.${profiles.length ? ` 가게가 적은 프로필(찾기 힌트): ${profiles.map((u) => `<a href="${esc(u)}" rel="noopener" target="_blank">${esc(u)}</a>`).join(', ')}` : ''}`)}
      ${row('t-route', '가게에서 받은 경로', '확인 못 함. 매장 직원·영수증의 QR로 왔는지는 손님만 압니다.')}
      ${row('t-registry', '레지스트리', `체인 ${esc(config.chainId)}, <code>${esc(config.registry)}</code>. 정품 레지스트리인지는 손님 AI의 지침(정품 레지스트리가 박혀 있음)으로 대조합니다.`)}
      ${row('t-chain', '체인 등록', `이 화면은 체인에서 바로 읽었습니다: 가게번호 ${esc(store.storeId)}, 상호 ${esc(store.menu.seller?.name)}, 메뉴 버전 ${esc(store.menuVersion)}.`)}
      ${row('t-tel', '전화', tel ? `가게가 적은 번호 ${esc(tel)}. 공식 프로필의 번호와 같은지는 확인 못 함(다르면 매장에서 직접 물어보세요).` : '가게가 적은 번호 없음')}
      ${row('t-biz', '사업자 상태', store.menu.seller?.bizNo ? `사업자등록번호 ${esc(store.menu.seller.bizNo)}. 휴·폐업 여부는 확인 못 함(국세청 조회).` : '사업자등록번호 없음')}
      ${row('t-page', '페이지 버전', '확인 중…')}
      ${row('t-sec', '보안 칸', `${declared === true ? '이 주소는 가게가 적은 주소입니다' : declared === false ? '<span class="bad">이 주소는 가게가 적은 주소 목록에 없습니다</span>' : '가게가 주소 목록을 적지 않았습니다'}. ${pending}.`)}
    </ul></div>`;
}

/** 완료 주문(이 기기 지갑과 그 가게의 정산 주문 수)과 페이지 버전(이 미러 파일로 다시 계산)을 채운다. */
export async function fillTrust(store, reader, { address = null, nowSec = Math.floor(Date.now() / 1000), fetchImpl = fetch } = {}) {
  const set = (id, html) => { const el = document.getElementById(id)?.querySelector('.v'); if (el) el.innerHTML = html; };
  const day = (t) => new Date((Number(t) + 9 * 3600) * 1000).toISOString().slice(0, 10);
  if (!address) set('t-done', '이 기기에 지갑이 없습니다(이 가게와 처음 거래).');
  else {
    try {
      const n = await reader.relationOf(store.storeId, address);
      set('t-done', n > 0 ? `<span class="good">이 기기 지갑과 정산한 주문 ${n}건</span>` : '이 기기 지갑과 정산한 주문 없음(처음 거래)');
    } catch { set('t-done', '확인 못 함(체인 읽기 실패)'); }
  }
  let computed = null;
  try {
    const r = await recomputePageBuild(
      async (p) => (await fetchImpl(p)).json(),
      async (p) => { const res = await fetchImpl(p); if (!res.ok) throw new Error(String(res.status)); return res.arrayBuffer(); },
    );
    computed = r.bad.length ? null : r.hash;
    if (r.bad.length) set('t-page', `<span class="bad">이 미러의 파일이 목록과 다릅니다(${esc(r.bad.join(', '))})</span>`);
  } catch {}
  if (computed !== null || !document.getElementById('t-page')?.textContent.includes('다릅니다')) {
    const v = pageVersionText(store.pageHash, computed, nowSec, day);
    const cls = v.ok === true ? 'good' : v.ok === false ? 'bad' : '';
    set('t-page', `<span class="${cls}">${esc(v.text)}</span>. 이 화면이 스스로 다시 계산한 값입니다. 독립 대조는 검증 도구(verify-page)로 합니다.`);
  }
}
