// 헤드리스 크롬으로 가게 웹앱을 눌러 본다. 가게와 손님이 각자 브라우저(가상 패스키)를 쓴다.
// 가게: 패스키 만들기 → 등록 → (손님 주문) → 주문 내용 복호화·금액 확인 → 접수 → 준비 완료 → 코드 확인 → 정산.
// 가게는 공개 묶음처럼 가게번호가 없는 미러 설정으로 시작한다(작업기록 3.62). 등록 서명 한 번에 미러 주소 적기와 주문 처리 키 등록이 함께 되고,
// 접수·준비 완료·코드 확인은 패스키 인증 없이 주문 처리 키로 한다.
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
  // 패스키 인증(navigator.credentials.get) 횟수를 센다. 화면을 다시 불러오면 0부터 다시 센다.
  await store.addInitScript(() => {
    window.__gets = 0;
    window.__creates = 0;
    const g = navigator.credentials.get.bind(navigator.credentials);
    const c = navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.get = (...a) => { window.__gets++; return g(...a); };
    navigator.credentials.create = (...a) => { window.__creates++; return c(...a); };
  });
  const { storeId: _pin, stores: _pins, ...generic } = d.config;
  await store.route('**/mirror.json', (r) => r.fulfill({ json: generic }));
  await store.goto(`${d.url}/store`);
  // 처음 온 사장은 바로 등록 화면을 본다(패스키는 "등록하기" 때 만든다, 작업기록 3.64)
  await store.waitForSelector('#reg', { timeout: 60000 });
  const draft = {
    v: 1, seller: { name: '브라우저 분식', bizNo: '111-11-11111', mailOrderNo: '시험', addr: '인천', tel: '032' },
    notify: { ntfy: 'zo-test-browser' }, items: [{ id: 1, name: '떡볶이', desc: '', img: '', opt: [] }], optGroups: [],
    prices: { items: { 1: 5000 }, opts: {} },
  };
  // 틀린 초안(가격 없는 메뉴)은 미리보기에 "고쳐야 함"으로 보이고 등록을 막는다(작업기록 3.64)
  await store.fill('#menu', JSON.stringify({ ...draft, prices: { items: {}, opts: {} } }));
  assert.match(await store.locator('#preview').textContent(), /고쳐야 함: 메뉴 "떡볶이"의 가격/);
  await store.click('#reg');
  assert.match(await store.locator('#err').textContent(), /초안을 고쳐야 합니다/);
  assert.equal(await store.evaluate(() => window.__creates), 0, '틀린 초안으로는 패스키를 만들지 않는다');
  // 다른 채널 가격(posted)은 저장하지 않는다(작업기록 3.66): 경고하고 빼고 올린다
  await store.fill('#menu', JSON.stringify({ ...draft, items: [{ ...draft.items[0], desc: '국물 떡볶이' }], posted: { baemin: { 1: { name: '떡볶이', price: 6000, pickupDiscount: 500, at: '2026-11-30' } } } }));
  // 미리보기 표(작업기록 3.63): 사장이 JSON 대신 표로 확인한다
  const pv = await store.locator('#preview').textContent();
  assert.ok(pv.includes('브라우저 분식') && pv.includes('떡볶이') && pv.includes('5,000원') && pv.includes('국물 떡볶이'), '초안 미리보기(설명 포함)');
  assert.match(pv, /다른 채널\(배민 등\) 가격\(posted\)은 저장하지 않아 빼고 올립니다/);
  // 화면을 다시 불러와도 붙여 넣은 초안이 남는다(리허설 #1)
  await store.reload();
  await store.waitForSelector('#reg', { timeout: 60000 });
  assert.match(await store.locator('#preview').textContent(), /국물 떡볶이/, '다시 불러온 뒤에도 초안 유지');
  await store.screenshot({ path: `${shots}/4-store-register-preview.png`, fullPage: true });
  await store.click('#reg');
  await store.waitForSelector('text=가게 번호 2', { timeout: 120000 });
  const atCreate = await store.evaluate(() => ({ creates: window.__creates, gets: window.__gets }));
  assert.equal(atCreate.creates, 1);
  console.log(`· 가게: 등록 화면에서 바로 "등록하기" → 패스키 만들기 ${atCreate.creates}번 + 인증 ${atCreate.gets}번(PRF를 만들 때 받으면 등록 서명 1번뿐) → 가게 2`);
  assert.equal(await store.evaluate(() => localStorage.getItem('zo.store.draft.v1')), null, '등록 뒤 초안 지움');
  assert.equal((await makeReader(d.config).readStore(2)).menu.posted, undefined, '체인에 배민 가격이 없다');
  // 만들 때 받은 PRF 값(작업기록 3.62)이 나중에 인증으로 받는 값과 같아야 새 기기(패스키 동기화)에서 같은 주문 암호화 키·배달 코드가 나온다.
  const same = await store.evaluate(async () => {
    const w = JSON.parse(localStorage.getItem('zo.wallet.store.v1'));
    const first = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('direct-order/store/root/v1')));
    const b = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
    const cred = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: location.hostname, userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: b(w.id) }], extensions: { prf: { eval: { first } } } } });
    const out = cred.getClientExtensionResults().prf?.results?.first;
    return { rootSource: w.rootSource, root: w.root, later: out ? Array.from(new Uint8Array(out)) : null };
  });
  assert.equal(same.rootSource, 'prf');
  assert.ok(same.later, '인증으로도 PRF 값이 나온다');
  assert.equal(keccak256(new Uint8Array(same.later)), same.root, '만들 때 받은 PRF 값 = 나중에 인증으로 받은 값');
  console.log('· 가게: 만들 때 받은 PRF 값과 나중 인증의 PRF 값이 같다(새 기기에서도 같은 키)');
  // 등록과 같은 서명으로 이 미러의 주문 페이지 버전을 약속했다(명세 2.7·8.2)
  const reader = makeReader(d.config);
  assert.equal((await reader.readStore(2)).pageHash.current, d.pageHash, '등록 때 페이지 버전 약속');
  console.log('· 가게: 등록과 함께 주문 페이지 버전(pageHash) 약속');
  // 같은 서명으로 이 미러 주소를 가게 2의 것으로 적고, 주문 처리 키를 등록했다. 가게번호 없는 설정이라도 다시 올리라는 안내가 없다.
  assert.equal(await reader.storeByMirror(d.url), 2, '미러 주소의 첫 가게');
  const owner2 = (await reader.readStore(2)).owner;
  assert.ok(await reader.orderKeyOf(owner2), '주문 처리 키 등록');
  assert.equal(await store.locator('#mirror-config').count(), 0, '다시 올리기 안내 없음');
  assert.match(await store.locator('#device').textContent(), /인증 없이/);
  console.log('· 가게: 같은 서명으로 미러 주소 적기·주문 처리 키 등록 → 가게번호 없는 미러에서 바로 가게 2(다시 올리기 없음)');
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
  const getsBefore = await store.evaluate(() => window.__gets);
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
  assert.equal(await store.evaluate(() => window.__gets), getsBefore, '접수·준비 완료·코드 확인에 패스키 인증 0번');
  console.log('· 가게: 접수·준비 완료·코드 확인 동안 패스키 인증 0번(주문 처리 키)');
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
