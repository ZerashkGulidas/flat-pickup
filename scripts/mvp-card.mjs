// 대화 안 카드(MCP Apps) 점검: 헤드리스 크롬에 대화창 흉내(host)를 만들어 미러가 낸 카드를 띄운다.
// - 카드 HTML과 도구 결과는 미러의 /mcp(resources/read, tools/call)에서 받는다. 실제 대화창과 같은 경로다.
// - 대화창처럼 엄격한 보안 정책(CSP: 인라인 스크립트, 사진은 선언한 미러 주소만, 네트워크 요청 없음)을 건다.
// - host 쪽 메시지는 MCP Apps 2026-01-26 규격(ui/initialize → ui/notifications/initialized → tool-input·tool-result, ui/open-link)을 따른다.
// 확인: 메뉴 카드에서 담기 → 주문하기가 주문 페이지 링크(장바구니가 # 뒤)를 열어 달라고 하는지, 주문 카드의 금액·비교·버튼.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { b64urlDecode } from '../core/order.mjs';
import { startDev } from './mvp-dev.mjs';
import { ROOT } from '../lib/common.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.ZO_SHOTS || path.join(ROOT, '..', 'tmp-shots');
const d = await startDev({ quiet: true });
const rpc = async (method, params) => (await (await fetch(`${d.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;

// 대화창 흉내: 카드를 sandbox iframe(srcdoc)에 넣고 postMessage로 규격대로 답한다.
// 카드 HTML 안의 '<'는 \u003c로 바꿔 넣는다(카드의 닫는 script 태그가 이 페이지의 스크립트를 끊지 않게). 페이지 스크립트 안에는 닫는 태그 글자를 쓰지 않는다.
function hostPage(cardHtml, csp, toolName, args, result) {
  const html = cardHtml.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`);
  return `<!doctype html><html><body style="margin:0;background:#f4f4f4;padding:12px;width:360px">
<iframe id="f" sandbox="allow-scripts" style="width:360px;height:200px;border:1px solid #ccc;border-radius:10px;background:#fff"></iframe>
<script>
(() => {
const f = document.getElementById('f');
f.srcdoc = ${JSON.stringify(html).replace(/</g, '\\u003c')};
window.__links = []; window.__log = [];
window.addEventListener('message', (e) => {
  if (e.source !== f.contentWindow) return;
  const m = e.data; window.__log.push(m.method || 'result');
  const reply = (result) => f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result }, '*');
  if (m.method === 'ui/initialize') reply({ protocolVersion: m.params.protocolVersion, hostInfo: { name: 'flat-pickup-test-host', version: '0.0.1' }, hostCapabilities: { openLinks: {} }, hostContext: { theme: 'light', displayMode: 'inline', platform: 'mobile' } });
  else if (m.method === 'ui/notifications/initialized') {
    f.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: ${JSON.stringify(args)} } }, '*');
    f.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: ${JSON.stringify(result)} }, '*');
  } else if (m.method === 'ui/open-link') { window.__links.push(m.params.url); reply({}); }
  else if (m.method === 'ui/notifications/size-changed') { f.style.height = Math.ceil(m.params.height) + 'px'; }
  else if (m.id !== undefined && m.method) reply({});
});
})();
</script></body></html>`;
}

const browser = await chromium.launch();
try {
  const card = (await rpc('resources/read', { uri: 'ui://store/card.html' })).contents[0];
  const allowImg = card._meta.ui.csp.resourceDomains.join(' ');
  const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src ${allowImg}; connect-src 'none'`;
  const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Content Security Policy|unsafe-eval/.test(m.text())) errors.push(m.text()); });

  // 1. 메뉴 카드(get_menu): 담기 → 주문하기 → 대화창에 주문 페이지 링크 열기 요청
  const menuArgs = {};
  const menuResult = await rpc('tools/call', { name: 'get_menu', arguments: menuArgs });
  await page.setContent(hostPage(card.text, csp, 'get_menu', menuArgs, menuResult));
  const fr = page.frameLocator('#f');
  await fr.locator('.item').first().waitFor({ timeout: 20000 });
  assert.match(await fr.locator('body').innerText(), /후라이드[\s\S]*19,500원[\s\S]*콜라 1\.25L[\s\S]*2,000원/);
  await page.waitForFunction(() => document.getElementById('f').offsetHeight > 300, null, { timeout: 10000 }); // 자동 크기 맞춤(size-changed)
  const loaded = await fr.locator('img.ph').first().evaluate((img) => img.complete && img.naturalWidth > 0);
  assert.ok(loaded, '사진이 선언한 미러 주소에서 떠야 한다');
  const opt = fr.locator('.item').first().locator('input[value="101"]');
  await opt.check();
  await opt.uncheck(); // 고르지 않아도 되는 옵션은 다시 끌 수 있어야 한다(라디오였을 때 못 껐다, 3.33)
  assert.equal(await opt.isChecked(), false);
  await opt.check();
  await fr.locator('.item').first().locator('button.add').click();
  await fr.locator('.item').nth(1).locator('button.add').click();
  assert.match(await fr.locator('#cartline').innerText(), /23,500원/);
  await page.screenshot({ path: `${shots}/card-1-menu.png`, fullPage: true });
  await fr.locator('#go').click();
  await page.waitForFunction(() => window.__links.length === 1);
  const link = await page.evaluate(() => window.__links[0]);
  assert.ok(link.startsWith(`${d.url}/s/1/c#`), link);
  assert.deepEqual(b64urlDecode(link.split('#')[1]).lines, [[1, 1, [101]], [2, 1, []]]);
  await fr.locator('#linkout').filter({ hasText: '주문 페이지를 열었습니다' }).waitFor();
  console.log('· 메뉴 카드: 사진·가격, 담기 → 주문하기 → 대화창에 주문 페이지 열기 요청(장바구니가 # 뒤)');

  // 2. 주문 카드(prepare_order): 담은 메뉴, 직주문 총액과 배민 비교, 승인 버튼
  const obs = { channel: 'baemin', total: 25000, source: 'gemini', observedAt: '2026-11-28T22:00:00+09:00', items: [{ name: '후라이드치킨', opts: ['순살'], qty: 1 }, { name: '콜라 1.25L', opts: [], qty: 1 }] };
  const orderArgs = { lines: [{ itemId: 1, qty: 1, optIds: [101] }, { itemId: 2, qty: 1 }], observation: obs };
  const orderResult = await rpc('tools/call', { name: 'prepare_order', arguments: orderArgs });
  await page.setContent(hostPage(card.text, csp, 'prepare_order', orderArgs, orderResult));
  await fr.locator('.cmp').waitFor({ timeout: 20000 });
  const t = await fr.locator('body').innerText();
  assert.match(t, /23,500원/);
  assert.match(t, /25,000원/);
  assert.match(t, /직주문이 1,500원 쌉니다/);
  assert.match(t, /결제 수단 할인 반영 전/);
  await page.screenshot({ path: `${shots}/card-2-order.png`, fullPage: true });
  await fr.locator('#go').click();
  await page.waitForFunction(() => window.__links.length === 1);
  assert.equal(await page.evaluate(() => window.__links[0]), orderResult.structuredContent.confirmUrl);
  await fr.locator('#me').click(); // 내 주문: 주문 창을 닫은 뒤 돌아오는 길(3.33)
  await page.waitForFunction(() => window.__links.length === 2);
  assert.equal(await page.evaluate(() => window.__links[1]), `${d.url}/me`);
  console.log('· 주문 카드: 23,500원 대 배민 25,000원 "직주문이 1,500원 쌉니다", 승인 버튼 → 확인 화면 링크, 내 주문 버튼 → /me');

  const log = await page.evaluate(() => window.__log);
  assert.equal(log[0], 'ui/initialize');
  assert.ok(log.includes('ui/notifications/initialized'));
  assert.deepEqual(errors, []);
  console.log(`· 보안 정책(인라인 스크립트, 사진은 ${allowImg}만, 네트워크 요청 없음) 아래에서 오류 없음`);
  console.log(`\n대화 안 카드 통과 (화면: ${shots})`);
} finally {
  await browser.close();
  d.stop();
}
