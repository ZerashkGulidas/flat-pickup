// 헤드리스 크롬으로 가게 웹앱을 눌러 본다. 가게와 손님이 각자 브라우저(가상 패스키)를 쓴다.
// 가게: 패스키 만들기 → 등록 → (손님 주문) → 주문 내용 복호화·금액 확인 → 접수 → 준비 완료 → 코드 확인 → 정산.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { keccak256, concat, toHex } from 'viem';
import { startDev } from './mvp-dev.mjs';
import { ROOT } from '../lib/common.mjs';
import { makeReader } from '../core/chain.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.ZO_SHOTS || path.join(ROOT, '..', 'tmp-shots');
const d = await startDev({ quiet: true });
const browser = await chromium.launch();
async function withPasskey(ctx) {
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });
  return page;
}
try {
  const errors = [];
  const storeCtx = await browser.newContext({ viewport: { width: 400, height: 860 } });
  const store = await withPasskey(storeCtx);
  store.on('pageerror', (e) => errors.push('store: ' + e.message));
  store.on('dialog', (dlg) => dlg.accept());
  await store.goto(`${d.url}/store`);
  await store.click('#new');
  await store.waitForSelector('#reg', { timeout: 60000 });
  const draft = {
    v: 1, seller: { name: '브라우저 분식', bizNo: '111-11-11111', mailOrderNo: '시험', addr: '인천', tel: '032' },
    notify: { ntfy: 'zo-test-browser' }, items: [{ id: 1, name: '떡볶이', desc: '', img: '', opt: [] }], optGroups: [], posted: {},
    prices: { items: { 1: 5000 }, opts: {} },
  };
  await store.fill('#menu', JSON.stringify(draft));
  await store.click('#reg');
  await store.waitForSelector('text=가게 번호 2', { timeout: 120000 });
  console.log('· 가게: 패스키 만들기 → 등록(가게 2)');
  // 등록과 같은 서명으로 이 미러의 주문 페이지 버전을 약속했다(명세 2.7·8.2)
  const reader = makeReader(d.config);
  assert.equal((await reader.readStore(2)).pageHash.current, d.pageHash, '등록 때 페이지 버전 약속');
  console.log('· 가게: 등록과 함께 주문 페이지 버전(pageHash) 약속');
  // 미러가 가게 2를 아직 다루지 않으면(가게 1만 적힌 설정), 가게번호를 채운 mirror.json 받기가 보인다(사장 경로)
  await store.route('**/mirror.json', (r) => r.fulfill({ json: { ...d.config, stores: [1] } }));
  await store.reload();
  await store.waitForSelector('#mirror-config', { timeout: 60000 });
  const cfgHref = await store.locator('#mirror-config a[download="mirror.json"]').getAttribute('href');
  const cfg = await store.evaluate(async (u) => (await fetch(u)).json(), cfgHref);
  assert.ok(cfg.storeId === 2 && cfg.registry === d.config.registry, '가게번호를 넣은 mirror.json');
  console.log('· 가게: 미러가 아직 다루지 않는 가게번호면 가게번호를 넣은 mirror.json 받기');
  await store.unroute('**/mirror.json');
  await store.reload();

  const custCtx = await browser.newContext({ viewport: { width: 400, height: 860 } });
  const cust = await withPasskey(custCtx);
  cust.on('pageerror', (e) => errors.push('customer: ' + e.message));
  await cust.goto(`${d.url}/s/2`);
  await cust.locator('.item button.add').click();
  await cust.locator('.item button.add').click();
  await cust.click('#go');
  await cust.fill('#note', '덜 맵게');
  await cust.click('#ok');
  await cust.waitForURL(/\/s\/2\/o\/1$/, { timeout: 120000 });
  console.log('· 손님: 떡볶이 2개 주문(#1)');

  await store.reload();
  await store.waitForSelector('button[data-act="accept"]', { timeout: 30000 });
  const card = await store.locator('.card', { hasText: '#1' }).first().textContent();
  assert.match(card, /10,000원/);
  assert.match(card, /덜 맵게/);
  await store.screenshot({ path: `${shots}/5-store-new.png`, fullPage: true });
  await store.click('button[data-act="accept"]');
  await store.waitForSelector('button[data-act="ready"]', { timeout: 60000 });
  await store.click('button[data-act="ready"]');
  await store.waitForSelector('button[data-act="scan"]', { timeout: 60000 });
  console.log('· 가게: 복호화(요청 사항 보임)·금액 확인 → 접수 → 준비 완료');

  const w = await cust.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')));
  const code = keccak256(concat([w.root, toHex(0n, { size: 32 })]));
  await cust.reload();
  await cust.waitForSelector('#qr[src^="data:image/png"]', { timeout: 30000 });
  await store.fill('input[data-code="1"]', code);
  await store.click('button[data-act="code"]');
  await store.waitForSelector('text=진행 중인 주문이 없습니다', { timeout: 60000 });
  assert.match(await store.locator('text=지난 주문').locator('..').textContent(), /정산 완료/);
  await store.screenshot({ path: `${shots}/6-store-done.png`, fullPage: true });
  console.log('· 가게: 손님 코드 확인 → 정산 완료');

  // 관리(G6): 페이지 버전 표시, 구글 Search Console 확인 값을 메뉴 본문에 서명해 넣기 → 가게 페이지에 확인 태그
  await store.goto(`${d.url}/store/manage`);
  await store.waitForSelector('#page-version code', { timeout: 30000 });
  await store.waitForFunction(() => /같음/.test(document.querySelector('#page-version')?.textContent || ''), null, { timeout: 30000 });
  await store.fill('#seo-google', 'abcDEF1234567890_-xyz');
  await store.click('#save-seo');
  await store.waitForFunction(() => document.querySelector('#seo-google')?.value === 'abcDEF1234567890_-xyz' && !document.querySelector('#save-seo')?.disabled, null, { timeout: 120000 });
  const after = await reader.readStore(2);
  assert.equal(after.menu.seo?.google, 'abcDEF1234567890_-xyz', '메뉴 본문에 확인 값');
  assert.equal(after.menuVersion, 2, '메뉴 버전이 오른다');
  assert.equal(after.security.active.notify?.ntfy, 'zo-test-browser', '보안 칸은 그대로');
  const s1 = await (await fetch(`${d.url}/s/2/`)).text();
  assert.match(s1, /<meta name="google-site-verification" content="abcDEF1234567890_-xyz">/);
  await store.screenshot({ path: `${shots}/7-store-manage.png`, fullPage: true });
  console.log('· 가게 관리: 페이지 버전 "같음" 표시, Search Console 확인 값 서명 → 메뉴 버전 2, 가게 페이지에 확인 태그');
  assert.deepEqual(errors, []);
  console.log('\n가게 웹앱 흐름 통과');
} finally {
  await browser.close();
  d.stop();
}
