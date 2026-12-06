// 옵션 고르기 입력. 주문 페이지(order.js)와 대화 안 카드(card.js)가 같이 쓴다.
// 반드시 하나를 골라야 하는 묶음(min 1·max 1)만 라디오다. 고르지 않아도 되는 묶음은 체크 상자라 다시 끌 수 있다
// (전에는 max 1이면 라디오라 "순살"을 한 번 누르면 끌 수 없었다, 2026-11-28 휴대폰 Claude 앱 시험에서 발견).
// max 1인 체크 상자 묶음은 하나를 켜면 같은 묶음의 나머지를 끈다. 개수 규칙은 core/order.mjs priceLines가 다시 검사한다.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 번호·개수 칸: 정수만 쓰고 아니면 빈 글(체인의 메뉴 본문이 속성 밖으로 HTML을 끼워 넣지 못하게, 작업기록 3.98). */
const num = (x) => (Number.isSafeInteger(Number(x)) && String(x).trim() !== '' ? String(Number(x)) : '');

/** 한 묶음의 입력 HTML. price(o)는 추가 금액 글(없으면 빈 글). */
export function optInputs(itemId, g, price) {
  const type = Number(g.min) === 1 && Number(g.max) === 1 ? 'radio' : 'checkbox';
  return g.opts.map((o) => `<label><input type="${type}" name="g${esc(num(itemId))}_${esc(num(g.id))}" value="${esc(num(o.id))}" data-max="${esc(num(g.max))}"> ${esc(o.name)} ${price(o)}</label>`).join(' ');
}

/** max 1 체크 상자 묶음: 하나를 켜면 나머지를 끈다. */
export function wireOptInputs(root) {
  root.querySelectorAll('input[type="checkbox"][data-max="1"]').forEach((i) => {
    i.addEventListener('change', () => {
      if (i.checked) root.querySelectorAll(`input[name="${i.name}"]`).forEach((o) => { if (o !== i) o.checked = false; });
    });
  });
}
