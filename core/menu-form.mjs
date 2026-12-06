// AI 없이 메뉴 직접 적기(작업기록 3.95). 가게 웹앱의 입력 칸(app/src/menu-form.js)과 메뉴 초안(등록 도우미 AI가 주는 것과 같은 JSON)을 오간다.
// 사장의 AI 활용이 낮아(서울 소상공인 사업장 9.7%, 작업기록 3.61) AI 없이도 등록·메뉴 바꾸기를 할 수 있게 한다.
// 순수 함수라 브라우저와 Node 시험이 같이 쓴다. 초안 검사는 core/order.mjs checkDraft가 그대로 한다.

/** 옵션 묶음의 고르는 법. 손님 화면(app/src/opts.js)은 min 1·max 1만 라디오로 그린다. */
export const OPT_RULES = {
  one: { label: '고르지 않아도 됨(하나까지)', min: 0, max: 1 },
  must: { label: '꼭 하나 고름', min: 1, max: 1 },
  many: { label: '여러 개 고를 수 있음', min: 0, max: null }, // max = 옵션 수
};

/** "18,000원", "+500", "0" 같은 금액 글을 정수로. 금액이 아니면 null. */
export function parseWon(s) {
  const t = String(s ?? '').trim().replace(/^\+/, '').replace(/원$/, '').replace(/,/g, '').trim();
  if (!/^\d+$/.test(t)) return null;
  return Number(t);
}

/** 옵션 줄("순살 2000", "아주 맵게 +500원", "보통")을 [{ name, price }]로. 빈 줄은 건너뛴다. 금액이 없으면 0원. */
export function parseOptLines(text) {
  return String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(.*?)\s+(\+?[\d,]+원?)$/);
    if (m && parseWon(m[2]) != null) return { name: m[1].trim(), price: parseWon(m[2]) };
    return { name: l, price: 0 };
  });
}

/** [{ name, price }]를 옵션 줄 글로. */
export function optLinesText(opts) {
  return (opts || []).map((o) => (o.price ? `${o.name} ${o.price}` : o.name)).join('\n');
}

const ruleOf = (g) => (g.min === 1 && g.max === 1 ? 'must' : g.max === 1 ? 'one' : 'many');

/**
 * 메뉴 초안 → 입력 칸 상태. 초안이 없으면 빈 칸 하나.
 * 상태: { seller: { name, addr, tel, bizNo, mailOrderNo }, cuisine, items: [{ id, name, price, desc, groups: [묶음 key] }],
 *         groups: [{ key, id, name, rule, opts: [{ id, name, price }] }] }
 * 묶음 key는 화면 안에서만 쓰는 이름표다(새 묶음은 아직 id가 없다).
 */
export function formFromDraft(draft) {
  const d = draft || {};
  const s = d.seller || {};
  const prices = d.prices || {};
  const groups = (d.optGroups || []).map((g) => ({
    key: `g${g.id}`, id: g.id, name: g.name || '', rule: ruleOf(g),
    opts: (g.opts || []).map((o) => ({ id: o.id, name: o.name || '', price: prices.opts?.[o.id] ?? 0 })),
  }));
  const items = (d.items || []).map((i) => ({
    id: i.id, name: i.name || '', price: prices.items?.[i.id] ?? '', desc: i.desc || '',
    groups: (i.opt || []).map((gid) => `g${gid}`).filter((k) => groups.some((g) => g.key === k)),
  }));
  return {
    seller: { name: s.name || '', addr: s.addr || '', tel: s.tel || '', bizNo: s.bizNo || '', mailOrderNo: s.mailOrderNo || '' },
    cuisine: d.cuisine || '',
    items: items.length ? items : [{ id: null, name: '', price: '', desc: '', groups: [] }],
    groups,
  };
}

/**
 * 입력 칸 상태 → 메뉴 초안(JSON 객체). base: 바꾸기 전 초안(메뉴 바꾸기 때 지금 메뉴 본문). 아는 칸 밖의 값(seo, geo, img 등)은 base에서 지킨다.
 * id: 있던 메뉴·묶음·옵션은 그대로 두고, 새것은 base와 상태에서 쓴 적 없는 다음 번호를 준다(지운 번호를 다시 쓰지 않는다:
 * 옛 메뉴 버전으로 들어온 주문의 메뉴 번호가 다른 메뉴로 읽히지 않게).
 * 이름이 빈 메뉴 줄과 빈 옵션은 뺀다. 금액이 금액 글이 아니면 그 칸을 비워 checkDraft가 "가격이 없다"고 알리게 한다.
 */
export function draftFromForm(form, base = null) {
  const b = base ? JSON.parse(JSON.stringify(base)) : { v: 1 };
  const used = {
    item: new Set([...(b.items || []).map((i) => i.id), ...form.items.map((i) => i.id)].filter(Number.isInteger)),
    group: new Set([...(b.optGroups || []).map((g) => g.id), ...form.groups.map((g) => g.id)].filter(Number.isInteger)),
    opt: new Set([...(b.optGroups || []).flatMap((g) => (g.opts || []).map((o) => o.id)), ...form.groups.flatMap((g) => g.opts.map((o) => o.id))].filter(Number.isInteger)),
  };
  const next = (kind, start) => { let n = Math.max(start - 1, ...used[kind]) + 1; used[kind].add(n); return n; };
  const prices = { items: {}, opts: {} };
  const keyToId = new Map();
  const optGroups = [];
  for (const g of form.groups) {
    const opts = g.opts.filter((o) => String(o.name || '').trim());
    if (!String(g.name || '').trim() || !opts.length) continue;
    const id = Number.isInteger(g.id) ? g.id : next('group', 1);
    keyToId.set(g.key, id);
    const rule = OPT_RULES[g.rule] || OPT_RULES.one;
    const og = { id, name: g.name.trim(), min: rule.min, max: rule.max ?? opts.length, opts: [] };
    const prevGroup = (b.optGroups || []).find((x) => x.id === id);
    for (const o of opts) {
      const oid = Number.isInteger(o.id) ? o.id : next('opt', 101);
      const prevOpt = prevGroup?.opts?.find((x) => x.id === oid);
      og.opts.push({ ...(prevOpt || {}), id: oid, name: o.name.trim() });
      const p = typeof o.price === 'number' ? o.price : parseWon(o.price);
      prices.opts[oid] = p == null ? o.price : p;
    }
    optGroups.push({ ...(prevGroup || {}), ...og });
  }
  const items = [];
  for (const it of form.items) {
    if (!String(it.name || '').trim()) continue;
    const id = Number.isInteger(it.id) ? it.id : next('item', 1);
    const prev = (b.items || []).find((x) => x.id === id) || {};
    items.push({ ...prev, id, name: it.name.trim(), desc: String(it.desc || '').trim(), opt: it.groups.map((k) => keyToId.get(k)).filter((x) => x != null) });
    const p = typeof it.price === 'number' ? it.price : parseWon(it.price);
    if (p != null) prices.items[id] = p;
  }
  const s = form.seller || {};
  const seller = { ...(b.seller || {}), name: String(s.name || '').trim() };
  for (const k of ['addr', 'tel', 'bizNo', 'mailOrderNo']) {
    if (k in s) { const v = String(s[k] || '').trim(); if (v) seller[k] = v; else delete seller[k]; }
  }
  const out = { ...b, v: b.v || 1, seller, items, optGroups, prices };
  const cuisine = String(form.cuisine || '').trim();
  if (cuisine) out.cuisine = cuisine; else delete out.cuisine;
  return out;
}
