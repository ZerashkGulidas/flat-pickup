// 에이전트 접점 점검: 공식 MCP 클라이언트(SDK)로 미러의 /mcp에 붙고, 가게 글 페이지(agent.txt)를 읽는다.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { b64urlDecode } from '../core/order.mjs';
import { startDev } from './mvp-dev.mjs';

const d = await startDev({ quiet: true });
try {
  const client = new Client({ name: 'flat-pickup-check', version: '0.0.1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${d.url}/mcp`)));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(tools, ['get_menu', 'compare_channels', 'prepare_order', 'order_status']);
  console.log('· MCP 연결, 도구', tools.join(', '));
  const parse = (r) => JSON.parse(r.content[0].text);
  const menu = parse(await client.callTool({ name: 'get_menu', arguments: {} }));
  assert.equal(menu.items[0].price, 19500);
  const obs = { channel: 'baemin', total: 22000, source: 'gemini', observedAt: '2026-11-27T22:06:00+09:00', items: [{ name: '후라이드치킨', opts: [], qty: 1 }] };
  const cmp = parse(await client.callTool({ name: 'compare_channels', arguments: { lines: [{ itemId: 1, qty: 1 }], observation: obs } }));
  assert.equal(cmp.comparison.verdict, 'direct');
  assert.equal(cmp.comparison.diff, 2500);
  // 다른 앱 가격은 가게 서버를 지나가므로, 그 계산에만 쓰고 버린다는 것을 도구 설명과 결과에 밝힌다(작업기록 3.68)
  assert.match(cmp.observationHandling, /저장·기록하지 않았습니다\(폐기\)/);
  const desc = (await client.listTools()).tools.find((t) => t.name === 'compare_channels').inputSchema.properties.observation.description;
  assert.match(desc, /저장·기록하거나 다른 곳에 보내지 않고 버립니다\(폐기\)/);
  console.log('·', cmp.comparison.message);
  const bad = parse(await client.callTool({ name: 'compare_channels', arguments: { lines: [{ itemId: 1, qty: 1, optIds: [101] }], observation: obs } }));
  assert.equal(bad.comparison.verdict, 'mismatch');
  console.log('· 옵션이 다르면:', bad.comparison.message);
  const prep = parse(await client.callTool({ name: 'prepare_order', arguments: { lines: [{ itemId: 1, qty: 1 }], observation: obs } }));
  const frag = b64urlDecode(prep.confirmUrl.split('#')[1]);
  assert.deepEqual(frag.lines, [[1, 1, []]]);
  assert.equal(frag.obs.total, 22000);
  console.log('· prepare_order 링크:', prep.confirmUrl.slice(0, 60) + '…');
  // 대화 안 카드(MCP Apps): 메뉴·주문 도구가 카드 자원을 가리키고, 결과에 카드용 데이터가 있고, 자원을 읽을 수 있다
  const all = (await client.listTools()).tools;
  for (const n of ['get_menu', 'prepare_order']) assert.equal(all.find((t) => t.name === n)._meta.ui.resourceUri, 'ui://store/card.html');
  for (const t of all) assert.equal(t.annotations.readOnlyHint, true);
  const res = (await client.listResources()).resources;
  assert.equal(res[0].uri, 'ui://store/card.html');
  assert.equal(res[0].mimeType, 'text/html;profile=mcp-app');
  const card = (await client.readResource({ uri: 'ui://store/card.html' })).contents[0];
  assert.match(card.text, /^<!doctype html>/);
  assert.deepEqual(card._meta.ui.csp.resourceDomains, [d.url]);
  const menuCard = (await client.callTool({ name: 'get_menu', arguments: {} })).structuredContent;
  assert.equal(menuCard.kind, 'menu');
  assert.equal(menuCard.store.prices[1], 19500);
  const orderCard = (await client.callTool({ name: 'prepare_order', arguments: { lines: [{ itemId: 1, qty: 1 }], observation: obs } })).structuredContent;
  assert.equal(orderCard.kind, 'order');
  assert.equal(orderCard.direct, 19500);
  assert.equal(orderCard.confirmUrl, prep.confirmUrl);
  console.log(`· 대화 안 카드: 자원 ${card.mimeType} ${(card.text.length / 1024).toFixed(0)}KB, get_menu·prepare_order 결과에 카드 데이터`);
  const txt = await (await fetch(`${d.url}/s/1/agent.txt`)).text();
  assert.match(txt, /메뉴번호 1 후라이드: 19500/);
  assert.doesNotMatch(txt, /배민 메뉴 이름/, '글 판에 다른 채널 가격·이름을 두지 않는다(작업기록 3.66)');
  console.log('· agent.txt:', txt.split('\n')[0]);
  await client.close();
  console.log('\n에이전트 접점 통과');
} finally {
  d.stop();
}
