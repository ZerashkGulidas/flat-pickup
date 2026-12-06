// AI 없이 메뉴 직접 적기 화면(작업기록 3.95). 가게 등록(1단계)과 관리의 "메뉴 바꾸기"가 같이 쓴다.
// 칸을 고칠 때마다 메뉴 초안(AI가 주는 것과 같은 JSON)을 만들어 onChange로 넘긴다. 초안 검사·미리보기·저장은 원래 흐름을 그대로 쓴다.
import { OPT_RULES, formFromDraft, draftFromForm, parseOptLines, optLinesText } from '../../core/menu-form.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let keySeq = 0;

/**
 * root 안에 입력 칸을 그린다.
 * draft: 처음 채울 초안(없으면 빈 칸). base: 바꾸기 전 초안(메뉴 바꾸기, id와 모르는 칸을 지킨다). seller: 'register'면 전화까지, 'update'면 전화 없음.
 * onChange(초안 객체)는 처음 한 번과 칸을 고칠 때마다 불린다.
 */
export function mountMenuForm(root, { draft = null, base = null, seller = 'register', onChange }) {
  const st = formFromDraft(draft);
  if (seller !== 'register') delete st.seller.tel;
  const emit = () => onChange(draftFromForm(st, base));
  const sellerField = (k, label, ph, extra = '') => (k in st.seller
    ? `<label class="text">${label} <input data-s="${k}" value="${esc(st.seller[k])}" placeholder="${esc(ph)}" ${extra}></label>` : '');
  const chips = (it) => (st.groups.length
    ? `<div class="mf-chips small">${st.groups.map((g) => `<label class="check"><input type="checkbox" data-g="${g.key}" ${it.groups.includes(g.key) ? 'checked' : ''}> ${esc(g.name || '(이름 없는 옵션)')}</label>`).join('')}</div>`
    : '');
  const itemRow = (it, i) => `<div class="mf-row" data-i="${i}">
      <div class="mf-line"><input data-f="name" value="${esc(it.name)}" placeholder="메뉴 이름" aria-label="메뉴 이름">
      <input data-f="price" class="mf-price" value="${esc(it.price)}" inputmode="numeric" placeholder="가격" aria-label="가격(원)"><span class="small">원</span></div>
      <input data-f="desc" class="mf-desc" value="${esc(it.desc)}" placeholder="설명(선택)" aria-label="설명">
      ${chips(it)}
      <button type="button" class="ghost small" data-del-item="${i}">이 메뉴 빼기</button></div>`;
  const groupRow = (g, j) => `<div class="mf-group" data-j="${j}">
      <input data-gf="name" value="${esc(g.name)}" placeholder="묶음 이름(예: 순살 변경, 맵기)" aria-label="옵션 묶음 이름">
      <select data-gf="rule" aria-label="고르는 법">${Object.entries(OPT_RULES).map(([k, r]) => `<option value="${k}" ${g.rule === k ? 'selected' : ''}>${r.label}</option>`).join('')}</select>
      <textarea data-gf="opts" rows="3" placeholder="한 줄에 하나: 이름 추가금액&#10;순살 2000&#10;보통" aria-label="옵션들">${esc(optLinesText(g.opts))}</textarea>
      <button type="button" class="ghost small" data-del-group="${j}">이 묶음 빼기</button></div>`;
  function render() {
    root.innerHTML = `<div class="mf">
      <div class="form">
        ${sellerField('name', '상호(지점까지)', '예: 하늬솔치킨 송도점')}
        ${sellerField('addr', '주소', '손님이 찾아올 주소')}
        ${sellerField('tel', '전화', '032-000-0000', 'inputmode="tel"')}
        <label class="text">음식 종류 <input data-c="cuisine" value="${esc(st.cuisine)}" placeholder="예: 치킨, 분식"></label>
      </div>
      <details class="small"><summary>사업자 정보(선택, 손님 화면의 판매자 정보에 보임)</summary><div class="form">
        ${sellerField('bizNo', '사업자등록번호', '000-00-00000')}
        ${sellerField('mailOrderNo', '통신판매업 신고번호', '제0000-지역-0000호')}</div></details>
      <h3>메뉴</h3>
      <div class="mf-items">${st.items.map(itemRow).join('')}</div>
      <button type="button" class="ghost" data-add-item>+ 메뉴 더하기</button>
      <h3>옵션(선택)</h3>
      <p class="muted small">순살 변경·맵기처럼 메뉴에 붙는 선택입니다. 묶음을 만든 뒤 메뉴마다 붙일 묶음에 체크하세요. 옵션은 한 줄에 하나씩 "이름 추가금액"으로 적고, 추가금이 없으면 이름만 적습니다.</p>
      <div class="mf-groups">${st.groups.map(groupRow).join('')}</div>
      <button type="button" class="ghost" data-add-group>+ 옵션 묶음 더하기</button></div>`;
  }
  const refreshChips = () => root.querySelectorAll('.mf-row').forEach((row) => {
    const it = st.items[Number(row.dataset.i)];
    const old = row.querySelector('.mf-chips');
    const html = chips(it);
    if (old) old.outerHTML = html || '';
    else if (html) row.querySelector('[data-del-item]').insertAdjacentHTML('beforebegin', html);
  });
  root.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.s) st.seller[t.dataset.s] = t.value;
    else if (t.dataset.c) st.cuisine = t.value;
    else if (t.dataset.f) st.items[Number(t.closest('.mf-row').dataset.i)][t.dataset.f] = t.value;
    else if (t.dataset.gf) {
      const g = st.groups[Number(t.closest('.mf-group').dataset.j)];
      if (t.dataset.gf === 'opts') {
        // 같은 이름의 옵션은 번호를 지킨다(가격만 바꿀 때 옛 주문의 옵션 번호가 그대로 읽히게)
        const prev = g.opts;
        g.opts = parseOptLines(t.value).map((o) => ({ ...o, id: prev.find((p) => p.name === o.name)?.id ?? null }));
      } else g[t.dataset.gf] = t.value;
    } else return;
    emit();
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.g) {
      const it = st.items[Number(t.closest('.mf-row').dataset.i)];
      it.groups = t.checked ? [...new Set([...it.groups, t.dataset.g])] : it.groups.filter((k) => k !== t.dataset.g);
      emit();
    } else if (t.dataset.gf === 'name' || t.dataset.gf === 'rule') {
      st.groups[Number(t.closest('.mf-group').dataset.j)][t.dataset.gf] = t.value;
      refreshChips();
      emit();
    }
  });
  root.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || !root.contains(t)) return;
    if (t.hasAttribute('data-add-item')) st.items.push({ id: null, name: '', price: '', desc: '', groups: [] });
    else if (t.hasAttribute('data-add-group')) st.groups.push({ key: `n${++keySeq}`, id: null, name: '', rule: 'one', opts: [] });
    else if (t.dataset.delItem != null) { st.items.splice(Number(t.dataset.delItem), 1); if (!st.items.length) st.items.push({ id: null, name: '', price: '', desc: '', groups: [] }); }
    else if (t.dataset.delGroup != null) {
      const [g] = st.groups.splice(Number(t.dataset.delGroup), 1);
      for (const it of st.items) it.groups = it.groups.filter((k) => k !== g.key);
    } else return;
    render();
    if (t.hasAttribute('data-add-item')) root.querySelector('.mf-row:last-child [data-f="name"]')?.focus();
    if (t.hasAttribute('data-add-group')) root.querySelector('.mf-group:last-child [data-gf="name"]')?.focus();
    emit();
  });
  render();
  emit();
}
