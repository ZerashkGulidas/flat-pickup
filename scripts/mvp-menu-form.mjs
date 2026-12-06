// AI 없이 메뉴 직접 적기(core/menu-form.mjs, 작업기록 3.95)의 변환 시험. 체인 없이 돈다.
//
//   node scripts/mvp-menu-form.mjs
import assert from 'node:assert/strict';
import { parseWon, parseOptLines, optLinesText, formFromDraft, draftFromForm } from '../core/menu-form.mjs';
import { checkDraft, priceLines } from '../core/order.mjs';

const cases = [];
const it = (name, fn) => cases.push([name, fn]);

it('금액 글', () => {
  assert.equal(parseWon('18,000원'), 18000);
  assert.equal(parseWon('+500'), 500);
  assert.equal(parseWon(' 0 '), 0);
  assert.equal(parseWon('만원'), null);
  assert.equal(parseWon('1.5'), null);
  assert.equal(parseWon(''), null);
});

it('옵션 줄: "이름 금액", 금액 없으면 0원, 이름 안의 숫자', () => {
  assert.deepEqual(parseOptLines('순살 2000\n아주 맵게 +500원\n\n보통\n치즈볼 5개 3,000'), [
    { name: '순살', price: 2000 }, { name: '아주 맵게', price: 500 }, { name: '보통', price: 0 }, { name: '치즈볼 5개', price: 3000 }]);
  assert.equal(optLinesText([{ name: '순살', price: 2000 }, { name: '보통', price: 0 }]), '순살 2000\n보통');
});

it('빈 칸에서 새로 적기 → 등록 초안(검사 통과, 번호 1부터, 옵션 101부터)', () => {
  const f = formFromDraft(null);
  assert.equal(f.items.length, 1);
  f.seller.name = '직접 분식';
  f.seller.tel = '032-111-2222';
  f.cuisine = '분식';
  f.items[0] = { id: null, name: '떡볶이', price: '5,000', desc: '국물', groups: ['n1'] };
  f.items.push({ id: null, name: '순대', price: '4000', desc: '', groups: [] });
  f.items.push({ id: null, name: '', price: '', desc: '', groups: [] }); // 빈 줄은 뺀다
  f.groups.push({ key: 'n1', id: null, name: '맵기', rule: 'must', opts: parseOptLines('보통\n아주 맵게 500') });
  const d = draftFromForm(f);
  assert.deepEqual(checkDraft(d).errors, []);
  assert.deepEqual(d.items.map((i) => [i.id, i.name, i.opt]), [[1, '떡볶이', [1]], [2, '순대', []]]);
  assert.deepEqual(d.optGroups, [{ id: 1, name: '맵기', min: 1, max: 1, opts: [{ id: 101, name: '보통' }, { id: 102, name: '아주 맵게' }] }]);
  assert.deepEqual(d.prices, { items: { 1: 5000, 2: 4000 }, opts: { 101: 0, 102: 500 } });
  assert.equal(d.seller.tel, '032-111-2222');
  assert.equal(d.cuisine, '분식');
  // 손님 화면 금액 계산과 맞물린다(꼭 하나 고르는 묶음)
  const store = { menu: d, prices: d.prices.items, optPrices: d.prices.opts, soldOut: {} };
  assert.equal(priceLines(store, [{ itemId: 1, qty: 2, optIds: [102] }]).total, 11000);
  assert.ok(priceLines(store, [{ itemId: 1, qty: 1, optIds: [] }]).errors.length, '꼭 고르는 묶음을 안 고르면 오류');
});

it('가격이 금액 글이 아니면 검사가 알린다', () => {
  const f = formFromDraft(null);
  f.seller.name = '가게';
  f.items[0] = { id: null, name: '떡볶이', price: '오천원', desc: '', groups: [] };
  assert.match(checkDraft(draftFromForm(f)).errors.join(), /떡볶이.*가격/);
  f.items[0].price = '';
  assert.match(checkDraft(draftFromForm(f)).errors.join(), /떡볶이.*가격/);
  f.seller.name = ' ';
  assert.match(checkDraft(draftFromForm(f)).errors.join(), /상호/);
});

it('메뉴 바꾸기: 있던 번호는 지키고, 새것은 지운 번호를 다시 쓰지 않으며, 모르는 칸(seo·img·geo)은 지킨다', () => {
  const now = {
    v: 1, seller: { name: '분식', bizNo: '111-11-11111', geo: { lat: 37.4, lng: 126.6 } }, cuisine: '분식', seo: { google: 'abc' },
    items: [{ id: 1, name: '떡볶이', desc: '', img: 'sha256:aa', opt: [1] }, { id: 2, name: '순대', desc: '', opt: [] }, { id: 5, name: '튀김', desc: '', opt: [] }],
    optGroups: [{ id: 1, name: '맵기', min: 0, max: 1, opts: [{ id: 11, name: '아주 맵게' }] }],
    prices: { items: { 1: 5000, 2: 4000, 5: 3000 }, opts: { 11: 500 } },
  };
  const f = formFromDraft(now);
  assert.equal(f.items[0].price, 5000);
  assert.deepEqual(f.items[0].groups, ['g1']);
  assert.equal(f.groups[0].rule, 'one');
  f.items.splice(2, 1); // 튀김(5) 빼기
  f.items[0].price = '5500';
  f.items.push({ id: null, name: '어묵', price: '2000', desc: '', groups: ['g1'] });
  // 옵션 줄을 고치면 같은 이름은 번호를 지킨다(화면이 하는 일)
  f.groups[0].opts = parseOptLines('아주 맵게 700\n덜 맵게').map((o) => ({ ...o, id: f.groups[0].opts.find((p) => p.name === o.name)?.id ?? null }));
  const d = draftFromForm(f, now);
  assert.deepEqual(checkDraft(d).errors, []);
  assert.deepEqual(d.items.map((i) => [i.id, i.name]), [[1, '떡볶이'], [2, '순대'], [6, '어묵']], '새 메뉴는 6(지운 5를 다시 쓰지 않음)');
  assert.equal(d.items[0].img, 'sha256:aa', '사진 지킴');
  assert.deepEqual(d.optGroups[0].opts, [{ id: 11, name: '아주 맵게' }, { id: 101, name: '덜 맵게' }], '새 옵션은 101부터 쓰지 않은 번호');
  assert.deepEqual(d.prices, { items: { 1: 5500, 2: 4000, 6: 2000 }, opts: { 11: 700, 101: 0 } });
  assert.deepEqual(d.seo, { google: 'abc' });
  assert.deepEqual(d.seller.geo, { lat: 37.4, lng: 126.6 });
  assert.equal(d.seller.bizNo, '111-11-11111');
});

it('묶음 빼기·이름 없는 묶음·옵션 없는 묶음은 빠지고 메뉴의 연결도 빠진다', () => {
  const f = formFromDraft(null);
  f.seller.name = '가게';
  f.items[0] = { id: null, name: '치킨', price: 18000, desc: '', groups: ['n1', 'n2', 'n3'] };
  f.groups.push({ key: 'n1', id: null, name: '', rule: 'one', opts: [{ id: null, name: '순살', price: 2000 }] });
  f.groups.push({ key: 'n2', id: null, name: '소스', rule: 'many', opts: [] });
  f.groups.push({ key: 'n3', id: null, name: '소스', rule: 'many', opts: parseOptLines('양념 500\n간장 500\n마늘') });
  const d = draftFromForm(f);
  assert.deepEqual(checkDraft(d).errors, []);
  assert.deepEqual(d.optGroups.map((g) => [g.id, g.name, g.min, g.max]), [[1, '소스', 0, 3]]);
  assert.deepEqual(d.items[0].opt, [1]);
});

it('되돌리기: 초안 → 칸 → 초안이 같다', () => {
  const now = {
    v: 1, seller: { name: '분식', addr: '인천' }, cuisine: '분식',
    items: [{ id: 1, name: '떡볶이', desc: '국물', opt: [1] }],
    optGroups: [{ id: 1, name: '맛', min: 1, max: 1, opts: [{ id: 101, name: '보통' }, { id: 102, name: '매운' }] }],
    prices: { items: { 1: 5000 }, opts: { 101: 0, 102: 0 } },
  };
  assert.deepEqual(draftFromForm(formFromDraft(now), now), now);
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`통과: ${name}`);
}
console.log(`메뉴 직접 적기 시험 ${cases.length}개 통과`);
