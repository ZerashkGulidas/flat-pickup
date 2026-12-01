// 헤드리스 크롬으로 가게 웹앱을 눌러 본다. 가게와 손님이 각자 브라우저(가상 패스키)를 쓴다.
// 가게: 패스키 만들기 → 등록 → (손님 주문) → 주문 내용 복호화·금액 확인 → 접수 → 준비 완료 → 코드 확인 → 정산.
// 가게는 공개 묶음처럼 가게번호가 없는 미러 설정으로 시작한다(작업기록 3.62). 등록 서명 한 번에 미러 주소 적기와 주문 처리 키 등록이 함께 되고,
// 접수·준비 완료·코드 확인은 패스키 인증 없이 주문 처리 키로 한다.
import { findNearby, regionOf } from '../core/near.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { keccak256, concat, toHex } from 'viem';
import { startDev, fundLocal } from './mvp-dev.mjs';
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
  // 가게 위치(작업기록 3.73): 사장이 가게 안에서 "이 휴대폰 위치 쓰기"를 누른다(송도 어딘가)
  const SHOP = { latitude: 37.3921234, longitude: 126.6401234, accuracy: 25 };
  const storeCtx = await browser.newContext({ viewport: { width: 400, height: 860 }, geolocation: SHOP, permissions: ['geolocation'] });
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
  // 처음 온 사장은 바로 등록 화면을 본다(작업기록 3.64). 가게 금고(3.69) 때문에 등록 전에 가게 계정을 만들어 주소로 ETH를 받는다.
  await store.waitForSelector('#mk', { timeout: 60000 });
  assert.equal(await store.locator('#reg').isDisabled(), true, '계정·잔액 전에는 등록하기가 꺼져 있다');
  const draft = {
    v: 1, seller: { name: '브라우저 분식', bizNo: '111-11-11111', mailOrderNo: '시험', addr: '인천', tel: '032' },
    notify: { ntfy: 'zo-test-browser' }, items: [{ id: 1, name: '떡볶이', desc: '', img: '', opt: [] }], optGroups: [],
    prices: { items: { 1: 5000 }, opts: {} },
  };
  // 틀린 초안(가격 없는 메뉴)은 미리보기에 "고쳐야 함"으로 보인다(작업기록 3.64)
  await store.fill('#menu', JSON.stringify({ ...draft, prices: { items: {}, opts: {} } }));
  assert.match(await store.locator('#preview').textContent(), /고쳐야 함: 메뉴 "떡볶이"의 가격/);
  // 가게 계정 만들기(패스키) → 주소가 보인다 → 사장이 거래소에서 그 주소로 ETH를 보낸다(여기서는 로컬 체인에 넣는다)
  await store.click('#mk');
  await store.waitForSelector('#acct-addr', { timeout: 60000 });
  const acctAddr = (await store.locator('#acct-addr').textContent()).trim();
  assert.match(acctAddr, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(await store.evaluate(() => window.__creates), 1, '패스키 만들기 1번');
  await fundLocal(d.pub, acctAddr, 10n ** 17n);
  await store.waitForFunction(() => !document.querySelector('#reg').disabled, null, { timeout: 30000 });
  console.log('· 가게: 가게 계정 만들기(패스키 1번) → 주소·QR 표시 → 그 주소로 ETH가 들어오면 등록하기가 켜짐');
  // 틀린 초안으로는 등록하지 않는다(서명 창도 뜨지 않는다)
  const getsBeforeBad = await store.evaluate(() => window.__gets);
  await store.click('#reg');
  assert.match(await store.locator('#err').textContent(), /초안을 고쳐야 합니다/);
  assert.equal(await store.evaluate(() => window.__gets), getsBeforeBad, '틀린 초안으로는 서명하지 않는다');
  // 다른 채널 가격(posted)은 저장하지 않는다(작업기록 3.66): 경고하고 빼고 올린다
  await store.fill('#menu', JSON.stringify({ ...draft, items: [{ ...draft.items[0], desc: '국물 떡볶이' }], posted: { baemin: { 1: { name: '떡볶이', price: 6000, pickupDiscount: 500, at: '2026-11-30' } } } }));
  // 미리보기 표(작업기록 3.63): 사장이 JSON 대신 표로 확인한다
  const pv = await store.locator('#preview').textContent();
  assert.ok(pv.includes('브라우저 분식') && pv.includes('떡볶이') && pv.includes('5,000원') && pv.includes('국물 떡볶이'), '초안 미리보기(설명 포함)');
  assert.match(pv, /배민 같은 다른 앱 가격이 들어 있어 빼고 올립니다/);
  // 위치를 정하지 않으면 등록하지 않는다(서명 창도 뜨지 않는다). 가게 안에서 휴대폰 위치를 쓴다.
  const getsBeforeGeo = await store.evaluate(() => window.__gets);
  await store.click('#reg');
  assert.match(await store.locator('#err').textContent(), /"가게 위치"를 정하세요/);
  assert.equal(await store.evaluate(() => window.__gets), getsBeforeGeo);
  await store.click('#geo-here');
  await store.waitForFunction(() => /위치: 37\.39212, 126\.64012/.test(document.querySelector('#geo-state').textContent), null, { timeout: 30000 });
  assert.match(await store.locator('#geo-state').textContent(), /오차 약 25m/);
  console.log('· 가게: 위치를 정하지 않으면 등록 안 함 → "이 휴대폰 위치 쓰기"(소수 5자리, 오차·지도 링크)');
  // 화면을 다시 불러와도 붙여 넣은 초안과 가게 계정이 남는다(리허설 #1)
  await store.reload();
  await store.waitForSelector('#acct-addr', { timeout: 60000 });
  assert.match(await store.locator('#preview').textContent(), /국물 떡볶이/, '다시 불러온 뒤에도 초안 유지');
  assert.match(await store.locator('#geo-state').textContent(), /위치: 37\.39212, 126\.64012/, '다시 불러온 뒤에도 위치 유지');
  await store.waitForFunction(() => !document.querySelector('#reg').disabled, null, { timeout: 30000 });
  await store.screenshot({ path: `${shots}/4-store-register-preview.png`, fullPage: true });
  await store.click('#reg');
  await store.waitForSelector('text=가게 번호 2', { timeout: 120000 });
  const atReg = await store.evaluate(() => ({ creates: window.__creates, gets: window.__gets }));
  assert.equal(atReg.creates, 0, '다시 불러온 뒤에는 패스키를 새로 만들지 않는다');
  console.log(`· 가게: "등록하기" → 인증 ${atReg.gets}번(등록 서명) → 가게 2`);
  const vault2 = await makeReader(d.config).vaultOf(2);
  assert.ok(vault2 > 9n * 10n ** 16n, '가스를 뺀 잔액이 가게 2 금고로');
  assert.ok((await d.pub.getBalance({ address: acctAddr })) < 10n ** 15n, '가게 계정에는 거의 남지 않는다');
  console.log(`· 가게: 등록 서명 한 번에 가스를 내고 금고에 ${Number(vault2) / 1e18} ETH`);
  assert.equal(await store.evaluate(() => localStorage.getItem('zo.store.draft.v1')), null, '등록 뒤 초안 지움');
  const st2 = await makeReader(d.config).readStore(2);
  assert.equal(st2.menu.posted, undefined, '체인에 배민 가격이 없다');
  assert.deepEqual(st2.menu.seller.geo, { lat: 37.39212, lng: 126.64012 }, '메뉴 본문에 좌표');
  assert.equal(Number(st2.region), regionOf(37.39212, 126.64012), '지역 칸 = 그 좌표의 격자');
  assert.equal(await store.evaluate(() => localStorage.getItem('zo.store.geo.v1')), null, '등록 뒤 위치 기억 지움');
  const nearby = await findNearby({ rpcs: d.config.rpcs, registry: d.config.registry, lat: 37.3925, lng: 126.6395 });
  assert.ok(nearby.some((x) => x.storeId === 2 && x.name === '브라우저 분식' && x.distanceKm < 0.2), '근처 가게 목록에 나온다');
  console.log('· 가게: 등록하면 좌표(메뉴 본문)와 격자 칸(지역 칸)이 체인에, 근처 가게 목록에 나옴');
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
  await store.click('details[data-fallback="1"] > summary'); // QR이 안 찍히면(작업기록 3.67)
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
  await store.waitForSelector('#adv > summary', { timeout: 30000 });
  await store.click('#adv > summary'); // 고급(작업기록 3.67)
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

  // 절감 추정(명세 7.5): 정산 주문 1건(떡볶이 2개 10,000원) → 배민 포장 중개 이용료 6.8%면 680원
  await store.click('#calc-save');
  await store.waitForFunction(() => /정산된 직주문/.test(document.querySelector('#save-out')?.textContent || ''), null, { timeout: 60000 });
  assert.match(await store.locator('#save-out').textContent(), /1건, 매출 10,000원.*약 680원/);
  console.log('· 가게 관리: 절감 추정(정산 주문을 이 기기 키로 풀어 매출 × 배민 포장 중개 이용료 6.8%)');

  // 메뉴 바꾸기(작업기록 3.67): AI가 준 새 초안을 붙여 넣으면 표로 보이고, 저장 한 번에 메뉴 본문과 가격이 함께 오른다.
  // 연락처 칸(tel)이 섞여 있으면 여기서는 바뀌지 않는다고 알린다. 검색 등록 값(seo)은 초안에 없어도 지킨다.
  await store.click('#new-raw > summary');
  await store.fill('#new-menu', JSON.stringify({ v: 1, seller: { name: '브라우저 분식', bizNo: '111-11-11111', addr: '인천', tel: '010-9999-9999' },
    items: [{ id: 1, name: '떡볶이', desc: '국물 떡볶이', img: '', opt: [1] }, { id: 2, name: '순대', desc: '', img: '', opt: [] }],
    optGroups: [{ id: 1, name: '맵기', min: 0, max: 1, opts: [{ id: 11, name: '아주 맵게' }] }],
    prices: { items: { 1: 5500, 2: 4000 }, opts: { 11: 500 } } }));
  const np = await store.locator('#new-preview').textContent();
  assert.ok(np.includes('순대') && np.includes('4,000원') && np.includes('아주 맵게 +500원'), '새 메뉴 미리보기');
  assert.match(np, /전화은\(는\) 여기서 바뀌지 않습니다|전화.*여기서 바뀌지 않습니다/);
  await store.click('#save-new');
  await store.waitForFunction(() => /새 메뉴를 저장했습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  const m3 = await reader.readStore(2);
  assert.deepEqual(m3.menu.items.map((i) => i.name), ['떡볶이', '순대']);
  assert.equal(m3.prices[2], 4000);
  assert.equal(m3.prices[1], 5500);
  assert.equal(m3.optPrices[11], 500);
  assert.equal(m3.menu.seo?.google, 'abcDEF1234567890_-xyz', '검색 등록 값 유지');
  assert.notEqual(m3.menu.seller.tel, '010-9999-9999', '전화는 메뉴 바꾸기로 바뀌지 않는다');
  console.log('· 가게 관리: 새 초안 붙여 넣기 → 표 확인 → 메뉴 본문과 가격(옵션 포함)을 서명 한 번에, 검색 등록 값 유지');
  // 가격 칸에서 옵션 가격도 바꾼다
  await store.fill('input[data-optprice="11"]', '700');
  await store.click('#save');
  await store.waitForFunction(() => /가격을 저장했습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  assert.equal((await reader.readStore(2)).optPrices[11], 700);
  console.log('· 가게 관리: 옵션 가격 저장');
  // 연락처·결제 링크 폼: 이미 보안 칸이 있으면 7일 뒤 적용되고, 대기 카드가 무엇이 무엇으로 바뀌는지 줄로 보인다. 취소할 수 있다.
  await store.fill('#l-tel', '032-123-4567');
  await store.fill('#l-google', 'https://maps.app.goo.gl/example');
  await store.click('#save-contact');
  await store.waitForSelector('#pending', { timeout: 120000 });
  const pend = await store.locator('#pending').textContent();
  assert.match(pend, /전화: 032 → 032-123-4567/);
  assert.match(pend, /공식 프로필: 없음 → google https:\/\/maps\.app\.goo\.gl\/example/);
  const sec = (await reader.readStore(2)).security;
  assert.equal(sec.pending.tel, '032-123-4567');
  assert.equal(sec.pending.notify?.ntfy, 'zo-test-browser', '알림 칸은 그대로');
  assert.deepEqual(sec.pending.mirrors, sec.active.mirrors, '주문 페이지 주소는 그대로');
  await store.click('#cancel-links');
  await store.waitForFunction(() => !document.querySelector('#pending'), null, { timeout: 120000 });
  assert.equal((await reader.readStore(2)).security.pendingAt, 0);
  await store.screenshot({ path: `${shots}/8-store-manage-after.png`, fullPage: true });
  console.log('· 가게 관리: 연락처 폼 저장 → 7일 대기, 바뀌는 줄 표시 → 취소');
  // 가게 금고 채우기(작업기록 3.69): 가게 계정 주소로 ETH가 더 들어오면 "금고에 넣기" 한 번(인증 1번)으로 금고에 들어간다
  const vBefore = await reader.vaultOf(2);
  await fundLocal(d.pub, acctAddr, 5n * 10n ** 16n);
  await store.goto(`${d.url}/store/manage#vault`);
  await store.reload(); // 주소 끝(#)만 바뀌면 같은 문서라 다시 그리지 않는다
  await store.waitForFunction(() => document.querySelector('#vault-fill')?.open && !document.querySelector('#vault-in')?.disabled, null, { timeout: 30000 });
  await store.click('#vault-in');
  await store.waitForFunction(() => /금고에 .*넣었습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  assert.ok((await reader.vaultOf(2)) > vBefore + 4n * 10n ** 16n, '금고가 늘었다');
  console.log('· 가게 관리: 가게 계정 주소로 ETH → "금고에 넣기"(인증 1번) → 금고 증가');
  // 가게 계정 옮기기(작업기록 3.71): 새 주소(zo2.localhost)로 주문 페이지를 옮겼다고 치고, 가게 계정을 새 주소의 패스키로 옮긴 뒤 그 주소를 가게 주소로 적는다.
  const ctx2 = await browser.newContext({ viewport: { width: 400, height: 860 } });
  const page2 = await withPasskey(ctx2);
  page2.on('pageerror', (e) => errors.push('new origin: ' + e.message));
  page2.on('dialog', (dlg) => dlg.accept());
  await page2.route('**/mirror.json', (r) => r.fulfill({ json: generic })); // 가게번호 없는 공개 묶음 설정
  const newOrigin = d.url.replace('localhost', 'zo2.localhost');
  await page2.goto(`${newOrigin}/store/move-in`);
  await page2.click('#mk');
  await page2.waitForSelector('#code1', { timeout: 60000 });
  const code1 = await page2.locator('#code1').inputValue();
  await store.goto(`${d.url}/store/move-out`);
  await store.fill('#code1', code1);
  await store.click('#sign');
  await store.waitForSelector('#code2', { timeout: 120000 });
  await page2.fill('#code2', await store.locator('#code2').inputValue());
  await page2.click('#finish');
  await page2.waitForSelector('#claim-here', { timeout: 60000 });
  console.log('· 가게 계정 옮기기: 새 주소에서 패스키 → 옛 주소에서 서명 → 새 주소에서 같은 가게(2) 화면, "이 주소를 이 가게 주소로 적기"');
  // 가게 2는 이미 옛 미러 주소를 적었으므로(가게당 하나) 이 주소는 자동 연결되지 않는다. ① 가게가 적은 주소 목록에 넣고(7일 뒤)
  // ② 가게번호를 넣은 mirror.json으로 다시 올린다(여기서는 설정을 바꿔 흉내 낸다).
  const pinnedHref = await page2.locator('#mirror-config a[download="mirror.json"]').getAttribute('href');
  const pinnedCfg = await page2.evaluate(async (u) => (await fetch(u)).json(), pinnedHref);
  assert.equal(pinnedCfg.storeId, 2);
  await page2.click('#claim-here');
  for (let i = 0; i < 120 && (await reader.readStore(2)).security.pending?.mirrors?.[0] !== newOrigin; i++) await new Promise((r) => setTimeout(r, 1000));
  const moved = (await reader.readStore(2)).security;
  assert.equal(moved.pending?.mirrors?.[0], newOrigin, '가게가 적은 주소 목록 앞에 새 주소(7일 뒤 적용)');
  await page2.unroute('**/mirror.json');
  await page2.route('**/mirror.json', (r) => r.fulfill({ json: pinnedCfg }));
  await page2.reload();
  await page2.waitForSelector('text=가게 번호 2', { timeout: 60000 });
  assert.equal(await page2.locator('#mirror-config').count(), 0, '가게번호를 넣어 다시 올리면 이 주소가 가게 2를 다룬다');
  console.log('· 새 주소: 가게가 적은 주소 목록에 넣기(7일 뒤) + 가게번호 넣은 mirror.json으로 다시 올리기 → 가게 2 화면');
  assert.deepEqual(errors, []);
  console.log('\n가게 웹앱 흐름 통과');
} finally {
  await browser.close();
  d.stop();
}
