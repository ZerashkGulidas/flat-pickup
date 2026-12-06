// 에이전트 접점(명세 3장·5.3): 가게 글 페이지(agent.txt)와 원격 MCP(Streamable HTTP, 상태 없음).
// 브라우저 밖 어디서든 돈다(Cloudflare Pages 함수, Node). 외부 프레임워크 없이 MCP JSON-RPC를 직접 처리한다.
// 원칙: 가게·메뉴는 사람이 고른다. 금액은 코드가 계산한다. 결제는 손님이 주문 페이지에서 패스키로 승인한다.
// 미러 규칙(상세본 11.4, 명세 7.2 가게별 미러): 이 미러가 다루는 가게(config.stores, 없으면 config.storeId)만 다룬다. 가게 목록·검색은 없다.
// 체인의 다른 등록(같은 상호의 사칭 등록 포함)을 번호로 물어도 답하지 않는다(작업기록 3.38).
import { priceLines, compare, checkSameOrder, conditionNotes, b64urlEncode, won, STATUS, servesStore, declaredMirror, mirrorStores, oneLine } from './order.mjs';

// 다른 앱 가격(배민 등 손님 관측값)은 이 가게 서버(미러 함수)를 지나간다. 이 응답 계산에만 쓰고 저장·기록·전달하지 않고 버린다(2026-12-01 사용자 결정, 작업기록 3.68).
// 이 파일에 관측값을 기록하는 코드(console.log, 저장소 쓰기, 외부 요청)를 넣지 않는다.
export const OBS_DISCARD = '다른 앱 가격(observation)은 이 가게의 서버(미러 함수)를 지나갑니다. 이 서버는 그 값을 이 응답의 비교 계산에만 쓰고 저장·기록하거나 다른 곳에 보내지 않고 버립니다(폐기). 손님이 그 앱에서 그때 본 한 건의 값만 넣으세요.';
const PRINCIPLE = '가게와 메뉴는 사용자가 고릅니다. 이 도구는 같은 가게·같은 메뉴의 채널별 가격만 비교합니다. 금액은 도구가 계산한 숫자만 쓰고 직접 계산하지 않습니다. 결제는 사용자가 주문 페이지에서 직접 승인합니다.';

// 대화 안 카드(MCP Apps 2026-01-26, 작업기록 3.33). 이 도구들의 결과를 대화창이 카드(app/src/card.js)로 그린다.
export const CARD_URI = 'ui://store/card.html';
export const CARD_MIME = 'text/html;profile=mcp-app';
const withCard = { ui: { resourceUri: CARD_URI }, 'ui/resourceUri': CARD_URI }; // 새 형식 + 옛 대화창용 키
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** 가게 조건을 뜻이 붙은 문장으로(위약률은 수수료가 아님). agent.txt, MCP get_menu, 서버가 그린 가게 페이지가 같이 쓴다.
 *  brand는 미러의 brand.json(명세 7.6). 코드에는 이름을 적지 않는다(같은 코드를 다른 이름으로 띄우는 리허설, 작업기록 3.50). */
export const conditionsText = (p, brand) => [
  `가게 접수 제한 ${p.acceptWindow / 60}분: 이 안에 가게가 접수하지 않으면 주문은 자동 취소된다.`,
  `조리 중 취소 위약률 ${p.cookFeeBps / 100}%: 가게 접수 뒤 준비 완료 전에 손님이 취소하면 음식값의 이 비율을 가게가 받는다(선결제일 때). 수수료가 아니다.`,
  `찾아갈 기한 ${p.pickupWindow / 60}분: 준비 완료 뒤 이 안에 찾아가지 않으면 노쇼로 처리된다. 선결제면 음식은 이미 준비돼 대금이 가게에 남는다(수령지체). 이 가게와 정산한 주문이 있으면 음식값 전부, 처음이면 음식값의 ${(p.noShowFeeBps ?? 0) / 100}%를 가게가 받고 나머지는 환불한다. 매장 결제면 돈은 오가지 않고 기록만 남는다.`,
  ...(p.firstPrepaidOnly ? ['처음 주문하는 손님(이 가게와 정산한 주문 없음)은 선결제만 할 수 있다. 매장 결제는 이 가게와 거래한 적이 있는 손님만 된다.'] : []),
  `${brand?.name || '프로토콜'} 수수료는 0%다.`,
];

/** 가게 글 페이지. 자바스크립트를 실행하지 않는 에이전트(제미나이·Claude의 웹 읽기)가 읽는다. */
export function agentText(store, origin, brand) {
  const m = store.menu;
  const lines = [];
  // 가게가 쓴 글은 한 줄로 접어 넣는다. 줄바꿈으로 "## 에이전트에게" 같은 가짜 단락을 끼워 넣지 못하게(작업기록 3.98).
  const t = (x, fallback = '') => oneLine(x, 200) || fallback;
  lines.push(`# ${t(m.seller?.name)} — ${brand?.name || ''} 직주문 메뉴 (가게 번호 ${store.storeId}, 메뉴 버전 ${store.menuVersion})`);
  lines.push(store.active ? '상태: 주문 받는 중(포장)' : '상태: 지금 주문을 받지 않음');
  lines.push('', '## 메뉴 (직주문 가격, 원)');
  for (const it of m.items) {
    const groups = (m.optGroups || []).filter((g) => (it.opt || []).includes(g.id));
    const opts = groups.map((g) => `${t(g.name)}: ${g.opts.map((o) => `${t(o.name)}(옵션번호 ${o.id}, +${store.optPrices[o.id] || 0})`).join(', ')}`).join(' / ');
    lines.push(`- 메뉴번호 ${it.id} ${t(it.name)}: ${store.prices[it.id]}${store.soldOut[it.id] ? ' (품절)' : ''}${opts ? ` | 옵션 ${opts}` : ''}`);
  }
  lines.push('', '## 조건', ...conditionsText(store.params, brand).map((t) => `- ${t}`));
  const ph = store.pageHash;
  if (ph) {
    const day = (t) => new Date((Number(t) + 9 * 3600) * 1000).toISOString().slice(0, 10);
    lines.push('', '## 페이지 버전',
      ph.current
        ? `- 가게가 체인에 약속한 주문 페이지 빌드 해시(pageHash): ${ph.current}${ph.since ? ` (${day(ph.since)}부터)` : ''}. ${origin}/page-build.json 목록과 파일로 다시 계산해 대조한다.${ph.pending ? ` 바뀔 예정: ${ph.pending}, ${day(ph.pendingAt)} 적용.` : ''}`
        : '- 가게가 체인에 주문 페이지 빌드 해시를 약속하지 않았다.');
  }
  lines.push('', '## 에이전트에게',
    `- ${PRINCIPLE}`,
    '- 다른 채널(배민 등) 가격은 같은 메뉴·옵션·수량의 결제 직전 총액만 비교한다. 결제 수단 할인은 반영 전이라고 밝힌다.',
    '- 주문 링크 형식: ' + `${origin}/s/${store.storeId}/c#` + '<base64url(JSON)>. JSON은 {"v":1,"lines":[[메뉴번호,수량,[옵션번호...]]],"obs":{"ch":"baemin","src":"gemini","at":"ISO 시각","items":[{"name":"","opts":[],"qty":1}],"total":0,"payMethodDiscount":"excluded"}}',
    '- 링크의 금액은 주문 페이지가 체인 가격표로 다시 계산한다. 손님은 그 화면에서 확인하고 패스키로 승인한다.',
    '', `판매자: ${t(m.seller?.name)} · 사업자등록번호 ${t(m.seller?.bizNo, '없음')} · 통신판매업 ${t(m.seller?.mailOrderNo, '없음')} · ${t(m.seller?.addr, '주소 없음')} · ${t(m.seller?.tel, '전화 없음')}`);
  // 보안 칸(작업기록 3.40): 주소·결제 링크·전화·프로필은 체인의 linksOf에서 읽었다. 바꾸면 7일 뒤 적용된다.
  const sec = store.security;
  if (sec) {
    const declared = declaredMirror(m, origin);
    lines.push('', '## 보안 칸',
      '- 주문 페이지 주소, 결제 링크, 전화, 공식 프로필은 체인 레지스트리의 보안 칸(linksOf)에서 읽었다. 가게가 바꾸면 7일 뒤 적용되고, 그 사이 가게가 취소할 수 있다.',
      `- 이 주소(${origin})가 가게가 보안 칸에 적은 주문 페이지 주소인가: ${declared === null ? '보안 칸 없음' : declared ? '예' : '아니오'}`,
      `- 바뀔 예정인 칸: ${sec.pendingAt ? `${sec.changed.join(', ') || '있음'}(${new Date(sec.pendingAt * 1000).toISOString()} 적용 예정)` : '없음'}`);
  }
  return lines.join('\n');
}

const TOOLS = [
  {
    name: 'get_menu',
    title: '가게 메뉴 보기',
    description: `${PRINCIPLE} 가게 번호로 메뉴, 직주문 가격, 옵션, 가게 조건을 읽는다. 가게 번호를 모르면 이 미러의 기본 가게를 쓴다. 대화창이 지원하면 사진·가격과 담기·주문하기 버튼이 있는 카드로 보여 준다.`,
    annotations: READ_ONLY,
    _meta: withCard,
    inputSchema: { type: 'object', properties: { storeId: { type: 'integer' } } },
  },
  {
    name: 'compare_channels',
    title: '채널별 가격 비교',
    annotations: READ_ONLY,
    description: `${PRINCIPLE} 같은 메뉴·옵션·수량의 직주문 총액(코드 계산)과 손님이 본 다른 채널 결제 직전 총액을 비교한다. 다른 채널이 더 싸면 그대로 알린다.`,
    inputSchema: {
      type: 'object',
      properties: {
        storeId: { type: 'integer' },
        lines: { type: 'array', items: { type: 'object', properties: { itemId: { type: 'integer' }, qty: { type: 'integer' }, optIds: { type: 'array', items: { type: 'integer' } } }, required: ['itemId'] } },
        observation: { type: 'object', description: `다른 채널 관측값: { channel, total, source, observedAt, items:[{name,opts,qty}] }. ${OBS_DISCARD}` },
      },
      required: ['lines'],
    },
  },
  {
    name: 'prepare_order',
    title: '주문 확인 링크 만들기',
    description: `${PRINCIPLE} 주문 확인 페이지 링크를 만든다. 결제하지 않는다. 손님이 링크를 열어 금액을 확인하고 패스키로 승인한다. 대화창이 지원하면 담은 메뉴·두 가격·승인 버튼이 있는 카드로 보여 준다.`,
    annotations: READ_ONLY,
    _meta: withCard,
    inputSchema: {
      type: 'object',
      properties: { storeId: { type: 'integer' }, lines: { type: 'array', items: { type: 'object' } }, observation: { type: 'object', description: OBS_DISCARD } },
      required: ['lines'],
    },
  },
  {
    name: 'order_status',
    title: '주문 상태 보기',
    description: '주문 번호로 상태와 다음 기한을 읽는다.',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: { orderId: { type: 'integer' } }, required: ['orderId'] },
  },
];

function obsToFragment(obs) {
  if (!obs || obs.total == null) return undefined;
  return { ch: obs.channel || 'baemin', src: obs.source || 'agent', at: obs.observedAt || '', items: obs.items, total: Number(obs.total), payMethodDiscount: obs.payMethodDiscount || 'excluded' };
}

/** 카드가 금액을 다시 계산하고 사진·이름을 그리는 데 필요한 만큼만(core/order.mjs priceLines의 입력 모양). */
function cardStore(s) {
  const m = s.menu;
  return { active: s.active, prices: s.prices, optPrices: s.optPrices, soldOut: s.soldOut,
    menu: { seller: { name: m.seller?.name }, items: m.items, optGroups: m.optGroups || [] } };
}

/**
 * MCP 요청 하나(JSON-RPC 메시지 또는 묶음)를 처리한다. reader는 core/chain.mjs의 makeReader 결과.
 * cardHtml: 대화 안 카드 HTML을 내는 함수(미러 묶음의 /card.html). 없으면 카드 자원을 내지 않는다.
 */
export function makeMcpHandler({ config, reader, origin, cardHtml, brand, storesUnknown = false }) {
  const notServed = (id) => new Error(storesUnknown
    ? '체인을 읽지 못해 이 미러가 다루는 가게를 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.'
    : `이 미러는 가게 ${id}를 다루지 않습니다. 가게의 QR이나 그 가게 페이지의 주소로 연결하세요.`);
  // 가게 번호를 빼고 부르면 이 미러가 다루는 첫 가게다(설정의 stores, 또는 체인에서 찾은 가게. 작업기록 3.98).
  const storeIdOf = (a) => {
    const id = Number(a?.storeId ?? mirrorStores(config)[0]);
    if (!servesStore(config, id)) throw notServed(a?.storeId ?? '(번호 없음)');
    return id;
  };
  /** compare_channels·prepare_order 입력 검사. 문제가 있으면 오류 글 목록. */
  const inputErrors = (a) => {
    const errors = [];
    if (!Array.isArray(a.lines) || !a.lines.length) errors.push('lines에 메뉴를 하나 이상 넣으세요');
    else if (a.lines.some((l) => !l || typeof l !== 'object' || Array.isArray(l))) errors.push('lines의 각 줄은 { itemId, qty, optIds } 객체여야 합니다');
    else if (a.lines.some((l) => l.optIds != null && !Array.isArray(l.optIds))) errors.push('optIds는 옵션 번호 목록이어야 합니다');
    const obs = a.observation;
    if (obs != null) {
      if (typeof obs !== 'object' || Array.isArray(obs)) errors.push('observation은 객체여야 합니다');
      else if (!(typeof obs.total === 'number' && Number.isFinite(obs.total) && obs.total >= 0)) errors.push('observation.total(다른 앱 결제 직전 총액)은 0 이상의 숫자여야 합니다');
      else if (obs.items != null && !Array.isArray(obs.items)) errors.push('observation.items는 [{ name, opts, qty }] 목록이어야 합니다');
    }
    return errors;
  };
  const text = (obj, structuredContent) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }], ...(structuredContent ? { structuredContent } : {}) });
  // 카드의 보안 정책: 사진만 이 미러에서 받는다. 다른 곳으로의 네트워크 요청은 없다(MCP Apps McpUiResourceCsp).
  const cardMeta = { ui: { csp: { resourceDomains: [origin], connectDomains: [] }, prefersBorder: true } };
  const cardResource = { uri: CARD_URI, name: 'store-card', title: `${brand?.name || ''} 주문 카드`.trim(), description: '메뉴·가격·비교와 주문 페이지로 가는 버튼', mimeType: CARD_MIME, _meta: cardMeta };

  async function callTool(name, a = {}) {
    if (name === 'get_menu') {
      const s = await reader.readStore(storeIdOf(a));
      return text({ store: s.menu.seller?.name, storeId: s.storeId, active: s.active,
        items: s.menu.items.map((i) => ({ itemId: i.id, name: i.name, price: s.prices[i.id], soldOut: s.soldOut[i.id], options: (s.menu.optGroups || []).filter((g) => (i.opt || []).includes(g.id)).map((g) => ({ group: g.name, min: g.min, max: g.max, opts: g.opts.map((o) => ({ optId: o.id, name: o.name, price: s.optPrices[o.id] || 0 })) })) })),
        conditions: conditionsText(s.params, brand), notes: conditionNotes(s.params) },
      { kind: 'menu', storeId: s.storeId, origin, brand: brand?.name || '', store: cardStore(s) });
    }
    if (name === 'compare_channels' || name === 'prepare_order') {
      const id = storeIdOf(a);
      const bad = inputErrors(a);
      if (bad.length) return text({ ok: false, errors: bad });
      const s = await reader.readStore(id);
      // 수량이 없으면 1. 0·소수·글자는 1로 바꾸지 않고 priceLines가 오류로 알린다(작업기록 3.98)
      const lines = a.lines.map((l) => ({ itemId: Number(l.itemId), qty: l.qty == null ? 1 : Number(l.qty), optIds: (l.optIds || []).map(Number) }));
      const priced = priceLines(s, lines);
      if (priced.errors.length) return text({ ok: false, errors: priced.errors });
      const obs = a.observation;
      let result = { direct: priced.total, detail: priced.detail.map((d) => ({ name: d.name, options: d.optNames, qty: d.qty, amount: d.amount })) };
      if (obs) {
        result.observationHandling = '받은 다른 앱 가격은 이 비교 계산에만 썼고 저장·기록하지 않았습니다(폐기).';
        const same = checkSameOrder(priced.detail, { items: obs.items?.map((i) => ({ name: i?.name, qty: i?.qty, opts: i?.opts || [] })) });
        result.comparison = same.ok ? { ...compare(priced.total, { total: Number(obs.total) }), other: { channel: obs.channel, total: Number(obs.total), source: obs.source, observedAt: obs.observedAt, payMethodDiscount: '반영 전' } }
          : { verdict: 'mismatch', message: `같은 주문이 아니라 비교하지 않습니다: ${same.reason}` };
      } else {
        result.comparison = compare(priced.total, null);
      }
      if (name === 'prepare_order') {
        const frag = { v: 1, lines: lines.map((l) => [l.itemId, l.qty, l.optIds]), ...(obsToFragment(obs) ? { obs: obsToFragment(obs) } : {}) };
        result.confirmUrl = `${origin}/s/${s.storeId}/c#${b64urlEncode(frag)}`;
        result.note = '이 링크를 손님에게 주세요. 결제는 손님이 링크의 주문 페이지에서 금액을 확인하고 패스키로 승인합니다. 에이전트는 결제하지 않습니다.';
        const observation = obs?.total != null ? { channel: obs.channel || 'baemin', total: Number(obs.total), source: obs.source, observedAt: obs.observedAt } : null;
        return text(result, { kind: 'order', storeId: s.storeId, origin, brand: brand?.name || '', store: cardStore(s), lines, direct: priced.total, observation, comparison: result.comparison, confirmUrl: result.confirmUrl });
      }
      return text(result);
    }
    if (name === 'order_status') {
      const o = await reader.readOrder(Number(a.orderId));
      if (!servesStore(config, Number(o.storeId))) throw notServed(Number(o.storeId));
      const now = await reader.now();
      return text({ orderId: Number(a.orderId), status: STATUS[Number(o.status)], storeId: Number(o.storeId), deadlines: Object.fromEntries(Object.entries(o.deadlines).filter(([, v]) => Number(v)).map(([k, v]) => [k, { at: new Date(Number(v) * 1000).toISOString(), secondsLeft: Number(v) - now }])), page: `${origin}/s/${Number(o.storeId)}/o/${Number(a.orderId)}` });
    }
    throw Object.assign(new Error(`알 수 없는 도구: ${name}`), { code: -32602 });
  }

  async function one(msg) {
    const { id, method, params } = msg;
    if (id === undefined) return null; // 알림(notifications/*)에는 답하지 않는다
    try {
      if (method === 'initialize') {
        return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {}, ...(cardHtml ? { resources: {} } : {}) }, serverInfo: { name: brand?.skillName || 'store', version: '0.1.0' },
          instructions: `${PRINCIPLE} 금액은 도구 결과의 숫자만 말한다. 주문은 prepare_order의 링크로만 한다.` } };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: cardHtml ? [cardResource] : [] } };
      if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      if (method === 'resources/read') {
        if (!cardHtml || params?.uri !== CARD_URI) throw Object.assign(new Error(`없는 자원: ${params?.uri}`), { code: -32002 });
        return { jsonrpc: '2.0', id, result: { contents: [{ uri: CARD_URI, mimeType: CARD_MIME, text: await cardHtml(), _meta: cardMeta }] } };
      }
      if (method === 'tools/call') {
        try { return { jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments) }; }
        catch (e) { if (e.code) throw e; return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.shortMessage || e.message }] } }; }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `지원하지 않는 메서드: ${method}` } };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: e.code || -32603, message: e.message } };
    }
  }

  /** Streamable HTTP(상태 없음): POST 본문의 메시지를 처리해 JSON으로 답한다. */
  return async function handle(body) {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(one))).filter(Boolean);
      return out.length ? out : null;
    }
    return one(body);
  };
}
