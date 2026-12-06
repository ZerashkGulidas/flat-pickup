// 헤드리스 크롬으로 가게 웹앱을 눌러 본다. 가게와 손님이 각자 브라우저(가상 패스키)를 쓴다.
// 가게: 패스키 만들기 → 등록 → (손님 주문) → 주문 내용 복호화·금액 확인 → 접수 → 준비 완료 → 코드 확인 → 정산.
// 가게는 공개 묶음처럼 가게번호가 없는 미러 설정으로 시작한다(작업기록 3.62). 등록 서명 한 번에 미러 주소 적기와 주문 처리 키 등록이 함께 되고,
// 접수·준비 완료·코드 확인은 패스키 인증 없이 주문 처리 키로 한다.
import { findNearby, regionOf } from '../core/near.mjs';
import { checkDraft } from '../core/order.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { keccak256, concat, toHex, parseAbiItem } from 'viem';
import { startDev, fundLocal } from './mvp-dev.mjs';
import { ROOT } from '../lib/common.mjs';
import { makeReader } from '../core/chain.mjs';
import { vaultAbi } from '../core/abi.mjs';
import { ENTRY_POINT } from '../core/account.mjs';
import { encodeBackup } from '../core/backup-code.mjs';
import { keyPairFromSeed } from '../core/seal.mjs';
import { addAuthenticator, copyPasskeys } from './browser-passkey.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.ZO_SHOTS || path.join(ROOT, '..', 'tmp-shots');
const d = await startDev({ quiet: true });
const browser = await chromium.launch();
async function withPasskey(ctx) {
  const page = await ctx.newPage();
  page.passkey = await addAuthenticator(page);
  return page;
}
try {
  const errors = [];
  // 가게 위치(작업기록 3.73): 사장이 가게 안에서 "이 휴대폰 위치 쓰기"를 누른다(송도 어딘가)
  const SHOP = { latitude: 37.3921234, longitude: 126.6401234, accuracy: 25 };
  const storeCtx = await browser.newContext({ viewport: { width: 400, height: 860 }, geolocation: SHOP, permissions: ['geolocation', 'clipboard-read', 'clipboard-write'] });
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
  // AI 없이 직접 적기(작업기록 3.95): 칸을 채우면 같은 초안 칸(#menu)과 미리보기 표가 만들어진다. 옵션 묶음은 메뉴에 체크로 붙인다.
  await store.click('#direct > summary');
  await store.fill('#mf [data-s="name"]', '직접 분식');
  await store.fill('#mf [data-f="name"]', '김밥');
  await store.fill('#mf [data-f="price"]', '3,500');
  await store.click('#mf [data-add-group]');
  await store.fill('#mf [data-gf="name"]', '추가');
  await store.locator('#mf [data-gf="name"]').press('Tab'); // 묶음 이름이 정해지면 메뉴 줄에 체크 칸이 생긴다
  await store.fill('#mf [data-gf="opts"]', '치즈 500\n참치 1,000');
  await store.check('#mf .mf-row [data-g]');
  const direct = JSON.parse(await store.inputValue('#menu'));
  assert.deepEqual(checkDraft(direct).errors, [], '직접 적은 초안은 검사 통과');
  assert.deepEqual([direct.items[0].opt, direct.prices], [[1], { items: { 1: 3500 }, opts: { 101: 500, 102: 1000 } }]);
  const dpv = await store.locator('#preview').textContent();
  assert.ok(dpv.includes('김밥') && dpv.includes('3,500원') && dpv.includes('치즈 +500원') && dpv.includes('직접 분식'), '직접 적기 미리보기');
  console.log('· 가게: AI 없이 직접 적기(상호·메뉴·가격·옵션 묶음 칸) → 같은 초안·미리보기 표');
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
  assert.match(await store.locator('#err').textContent(), /메뉴를 고쳐야 합니다/);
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
  // 옛 기록(작업기록 3.100): 같은 미러 주소에 새 레지스트리판을 올리면 브라우저에 옛 가게번호와 옛 팩토리의 계정 주소가 남는다.
  // 다른 레지스트리의 번호, 남의 가게 번호(1번), 옛 팩토리의 계정 주소가 있어도 이 계정의 가게(2번)를 연다.
  for (const rec of ['1', JSON.stringify({ registry: '0x000000000000000000000000000000000000dEaD', id: 2 })]) {
    await store.evaluate((v) => localStorage.setItem('zo.store.id.v1', v), rec);
    await store.goto(`${d.url}/store`);
    await store.waitForSelector('text=가게 번호 2', { timeout: 60000 });
    const saved = JSON.parse(await store.evaluate(() => localStorage.getItem('zo.store.id.v1')));
    assert.equal(saved.id, 2, `가게번호 기록 ${rec} → 2`);
    assert.equal(saved.registry.toLowerCase(), d.config.registry.toLowerCase(), '레지스트리를 함께 적는다');
  }
  await store.evaluate(() => {
    const k = 'zo.wallet.store.v1';
    const w = JSON.parse(localStorage.getItem(k));
    Object.assign(w, { address: '0x000000000000000000000000000000000000bEEF', factory: '0x000000000000000000000000000000000000dEaD' });
    localStorage.setItem(k, JSON.stringify(w));
  });
  await store.goto(`${d.url}/store`);
  await store.waitForSelector('text=가게 번호 2', { timeout: 60000 });
  const fixedW = await store.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.store.v1')));
  assert.equal(fixedW.address.toLowerCase(), acctAddr.toLowerCase(), '옛 팩토리의 계정 주소는 지금 팩토리가 주는 계정으로 바꾼다');
  assert.equal(fixedW.factory.toLowerCase(), d.config.factory.toLowerCase());
  console.log('· 가게: 옛 기록(다른 레지스트리의 가게번호, 남의 가게번호, 옛 팩토리의 계정 주소)이 남아 있어도 이 계정의 가게를 연다');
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

  // 여러 주문 한 번에 접수(작업기록 3.91): 새 주문 2건 → "2건 한 번에 접수" 한 번 → 작업 하나(주문 처리 키, 인증 0번)로 둘 다 접수.
  // 그 뒤 1건만 들어오면 한 번에 접수 카드는 없고 하나씩 접수한다. 두 경우의 가스를 EntryPoint 기록으로 비교한다.
  const order = async (n) => {
    await cust.goto(`${d.url}/s/2`);
    await cust.locator('.item button.add').click();
    await cust.click('#go');
    await cust.click('#ok');
    await cust.waitForURL(new RegExp(`/s/2/o/${n}$`), { timeout: 120000 });
  };
  await order(2);
  await order(3);
  const dialogs = [];
  store.on('dialog', (dlg) => dialogs.push(dlg.message()));
  const keyUse = async () => (await d.pub.readContract({ address: d.config.gasFund, abi: vaultAbi, functionName: 'orderKeyUse', args: [owner2] }))[1];
  await store.reload();
  await store.waitForSelector('#accept-all', { timeout: 60000 });
  assert.match(await store.locator('#bulk').textContent(), /새 주문 2건.*#2 5,000원 · #3 5,000원/s);
  await store.screenshot({ path: `${shots}/6b-store-bulk.png`, fullPage: true });
  const [useBefore, getsBulk] = [await keyUse(), await store.evaluate(() => window.__gets)];
  await store.click('#accept-all');
  await store.waitForFunction(() => document.querySelectorAll('button[data-act="ready"]').length === 2, null, { timeout: 120000 });
  assert.ok(dialogs.some((m) => /2건을 모두 접수할까요/.test(m) && m.includes('#2 5,000원') && m.includes('#3 5,000원')), '확인 창에 주문 번호와 금액');
  assert.equal(Number((await reader.readOrder(2)).status), 3);
  assert.equal(Number((await reader.readOrder(3)).status), 3);
  assert.equal(await keyUse(), useBefore + 1, '2건을 작업 하나로');
  assert.equal(await store.evaluate(() => window.__gets), getsBulk, '패스키 인증 0번');
  assert.equal(await store.locator('#bulk').count(), 0, '접수하면 카드가 사라진다');
  await order(4);
  await store.reload();
  await store.waitForSelector('.card.order.new button[data-act="accept"]', { timeout: 60000 });
  assert.equal(await store.locator('#bulk').count(), 0, '새 주문이 1건이면 한 번에 접수 카드가 없다');
  await store.click('.card.order.new button[data-act="accept"]');
  await store.waitForFunction(() => document.querySelectorAll('button[data-act="ready"]').length === 3, null, { timeout: 120000 });
  const opEvent = parseAbiItem('event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)');
  const keyOps = (await d.pub.getLogs({ address: ENTRY_POINT, event: opEvent, args: { sender: owner2 }, fromBlock: 0n }))
    .filter((l) => l.args.nonce >> 64n === 0xd0n && l.args.success);
  const [bulkGas, singleGas] = keyOps.slice(-2).map((l) => Number(l.args.actualGasUsed));
  assert.ok(bulkGas < 2 * singleGas, '2건을 한 번에 보내면 두 번 보내는 것보다 가스가 적다');
  console.log(`· 가게: 새 주문 2건 → "2건 한 번에 접수"(확인 창, 인증 0번, 작업 하나) / 1건이면 카드 없음. 가스(로컬, L1 데이터 비용 제외): 2건 한 번에 ${bulkGas.toLocaleString()} = 건당 ${Math.round(bulkGas / 2).toLocaleString()}, 하나씩 ${singleGas.toLocaleString()}(건당 ${Math.round(100 - (bulkGas / 2 / singleGas) * 100)}% 적음)`);

  // 주문 #5(떡볶이 5,000원)는 접수하지 않고 두었다가, 아래에서 가격을 바꾼 뒤 가게 화면에서 본다(작업기록 3.98 후속 2).
  await order(5);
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
  // AI 없이 직접 고치기(작업기록 3.95): 지금 메뉴로 칸이 채워지고, 가격을 고치고 메뉴를 더해 저장한다. 있던 번호·옵션 가격·검색 등록 값은 그대로.
  await store.click('#direct-edit > summary');
  await store.locator('#mf .mf-row').nth(1).locator('[data-f="price"]').fill('4200');
  await store.click('#mf [data-add-item]');
  await store.locator('#mf .mf-row').nth(2).locator('[data-f="name"]').fill('어묵');
  await store.locator('#mf .mf-row').nth(2).locator('[data-f="price"]').fill('2000');
  assert.ok((await store.locator('#new-preview').textContent()).includes('어묵'), '직접 고치기 미리보기');
  await store.click('#save-new');
  await store.waitForFunction(() => /새 메뉴를 저장했습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  const m4 = await reader.readStore(2);
  assert.deepEqual(m4.menu.items.map((i) => [i.id, i.name]), [[1, '떡볶이'], [2, '순대'], [3, '어묵']]);
  assert.deepEqual([m4.prices[1], m4.prices[2], m4.prices[3], m4.optPrices[11]], [5500, 4200, 2000, 700]);
  assert.equal(m4.menu.seo?.google, 'abcDEF1234567890_-xyz', '검색 등록 값 유지');
  console.log('· 가게 관리: AI 없이 직접 고치기(가격 고치고 메뉴 더하기) → 서명 한 번에 저장, 번호·옵션 가격·검색 등록 값 유지');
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
  // 금고 채우기 링크 보내기(작업기록 3.102): 이 주소가 가게 2를 다루지 않으므로 가게가 적은 첫 주소의 /s/2/fund. 공유 창이 없으면 복사(막히면 주소를 보인다).
  await store.click('#vault-share');
  await store.waitForFunction(() => (document.querySelector('#vault-share-state')?.textContent || '').length > 0, null, { timeout: 10000 });
  const shared = await store.locator('#vault-share-state').textContent();
  const copiedUrl = /복사했습니다/.test(shared) ? await store.evaluate(() => navigator.clipboard.readText()).catch(() => null) : shared;
  assert.match(String(copiedUrl), /\/s\/2\/fund$/);
  console.log('· 가게 관리: 금고 채우기 링크 보내기(/s/2/fund)');
  // 가스 값 상한(작업기록 3.99): 지금 가스 값보다 낮게 직접 적으면 주문 화면 맨 위에 알림이 뜬다. 그래도 주인의 패스키 작업("올리기")은
  // 금고의 가격 상한에 막히지 않는다. 올리면 알림이 사라지고, "기본값으로 되돌리기"로 처음으로 돌아간다.
  await store.goto(`${d.url}/store/manage#caps`);
  await store.reload();
  await store.waitForSelector('#caps-save', { state: 'attached', timeout: 30000 });
  assert.match(await store.locator('#caps-state').textContent(), /상한 안입니다/);
  assert.equal(await store.locator('#caps-reset').count(), 0, '기본값이면 되돌리기 버튼이 없다');
  await store.click('#caps-edit summary');
  await store.fill('#cap-maxFeePerGas', '0.000001');
  await store.fill('#cap-maxPriorityFeePerGas', '0.000001');
  await store.click('#caps-save'); // 지금 가스 값보다 낮다는 확인 창은 위에서 받아들인다
  await store.waitForFunction(() => /상한을 저장했습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  let caps = await reader.vaultLimits(2, { full: true });
  assert.equal(caps.maxFeePerGas, 1000n, '가게가 고른 가스 가격 상한');
  assert.equal(caps.chosen.dailyBudget, 0n, '비운 칸은 기본값');
  await store.goto(`${d.url}/store`);
  await store.waitForSelector('#caps-over', { timeout: 30000 });
  await store.screenshot({ path: `${shots}/8d-store-caps-over.png`, fullPage: true });
  await Promise.all([store.waitForURL(/\/store\/manage/), store.click('#caps-over a')]);
  await store.waitForSelector('#caps-up', { timeout: 30000 });
  assert.match(await store.locator('#caps-state').textContent(), /상한보다 높습니다/);
  await store.click('#caps-up');
  await store.waitForFunction(() => /상한을 올렸습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  caps = await reader.vaultLimits(2, { full: true });
  const net = await d.pub.estimateFeesPerGas();
  assert.ok(caps.maxFeePerGas >= net.maxFeePerGas && caps.maxPriorityFeePerGas >= net.maxPriorityFeePerGas, '지금 가스 값 위로 올렸다');
  assert.ok(caps.maxFeePerGas >= caps.defaults.maxFeePerGas, '기본값보다 작지 않다');
  assert.doesNotMatch(await store.locator('#caps-state').textContent(), /높습니다|절반을 넘었/, '올린 뒤에는 여유가 있다');
  assert.equal(caps.dailyBudget, caps.defaults.dailyBudget * 2n, '하루 대납액은 두 배');
  assert.equal(caps.reserve * caps.defaults.dailyBudget, caps.defaults.reserve * caps.dailyBudget, '가게 몫은 기본 비율');
  await store.waitForSelector('#caps-reset', { timeout: 30000 });
  await store.screenshot({ path: `${shots}/8e-store-caps-raised.png`, fullPage: true });
  await store.click('#caps-reset');
  await store.waitForFunction(() => /기본값으로 되돌렸습니다/.test(document.querySelector('#flash')?.textContent || ''), null, { timeout: 120000 });
  caps = await reader.vaultLimits(2, { full: true });
  assert.deepEqual(caps.chosen, { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, maxPreVerificationGas: 0n, dailyBudget: 0n });
  await store.goto(`${d.url}/store`);
  await store.waitForSelector('.card .status-line', { timeout: 30000 });
  assert.equal(await store.locator('#caps-over').count(), 0, '상한 안이면 알림이 없다');
  await store.goto(`${d.url}/store/manage`);
  await store.waitForSelector('#key-line', { timeout: 30000 });
  console.log('· 가게 관리: 가스 값 상한을 지금 값보다 낮게 → 주문 화면 알림 → "올리기"(상한에 막히지 않음) → 기본값으로 되돌리기');
  // 주문 열쇠 복구 코드(작업기록 3.96). PRF 기기는 "예비"로 보이고, 코드를 보고 파일로 받을 수 있다.
  assert.match(await store.locator('#key-line').textContent(), /패스키에서 만드는 열쇠/);
  // 주문 뒤 가격을 바꾼 경우(작업기록 3.98 후속 2): #5는 메뉴 버전 1, 5,000원으로 들어왔고 지금 떡볶이는 5,500원이다.
  // 틀린 주문이 아니므로 빨간 경고 대신 안내를 보이고 하나씩 접수할 수 있게 둔다(한 번에 접수에서는 빠진다).
  await store.goto(`${d.url}/store`);
  const c5 = store.locator('.card.order', { hasText: '#5 새 주문' });
  await c5.waitFor({ timeout: 60000 });
  const c5text = await c5.textContent();
  assert.match(c5text, /주문 뒤 메뉴·가격을 바꿔\(메뉴 버전 1 → \d+\) 지금 가격표로는 금액을 확인할 수 없습니다\(지금 가격표로 5,500원, 주문 5,000원\)/);
  assert.doesNotMatch(c5text, /접수하지 마세요/);
  assert.equal(await c5.locator('button[data-act="accept"]').count(), 1, '가격이 바뀐 주문도 하나씩 접수할 수 있다');
  assert.equal(await c5.locator('.note.bad').count(), 0);
  console.log('· 가게: 주문 뒤 가격을 바꾼 주문 → 빨간 경고가 아니라 안내(메뉴 버전·두 금액)와 접수 버튼');
  await store.goto(`${d.url}/store/backup`);
  await store.waitForFunction(() => /가게에 등록된 주문 열쇠와 같습니다/.test(document.querySelector('#bk-state')?.textContent || ''), null, { timeout: 60000 });
  assert.equal(await store.locator('#enc-new').count(), 0, '열쇠가 맞으면 새 열쇠 칸이 없다');
  assert.equal(await store.locator('#bk-wrong').isVisible(), false);
  await store.click('#bk-show');
  const backup = await store.inputValue('#bk-code');
  assert.match(backup, /^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/);
  const [dl] = await Promise.all([store.waitForEvent('download'), store.click('#bk-file')]);
  const fileText = fs.readFileSync(await dl.path(), 'utf8');
  assert.ok(fileText.includes(backup) && fileText.includes(`${d.url}/store`) && fileText.includes('비밀입니다'), '파일에 코드·주소·경고');
  const realRoot = await store.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.store.v1')).root);
  console.log('· 가게: 주문 열쇠 복구 코드 보기(56글자)·파일로 받기, PRF 기기는 "예비"');
  // PRF를 못 받는 기기에서 패스키를 불러왔다고 친다(씨앗이 무작위): 주문 화면 맨 위에 "열쇠가 다름", 주문 내용을 못 푼다.
  const lostRoot = '0x' + '5a'.repeat(32);
  await store.evaluate((r) => { const k = 'zo.wallet.store.v1'; const w = JSON.parse(localStorage.getItem(k)); w.root = r; w.rootSource = 'local'; delete w.backedUp; localStorage.setItem(k, JSON.stringify(w)); }, lostRoot);
  await store.goto(`${d.url}/store`);
  await store.waitForSelector('#key-bad', { timeout: 60000 });
  assert.match(await store.locator('#app').textContent(), /이 기기의 주문 열쇠가 달라 주문 내용을 풀지 못했습니다/);
  await store.screenshot({ path: `${shots}/8b-store-key-bad.png`, fullPage: true });
  await store.click('#key-bad a.button');
  await store.waitForFunction(() => /다릅니다/.test(document.querySelector('#bk-state')?.textContent || ''), null, { timeout: 60000 });
  assert.equal(await store.locator('#enc-new').isDisabled(), true, '이 기기 복구 코드를 저장하기 전에는 새 열쇠로 바꾸지 않는다');
  assert.equal(await store.locator('#bk-wrong').isVisible(), true, '맞지 않는 열쇠의 코드를 진짜로 알고 저장하지 않게 알린다');
  await store.screenshot({ path: `${shots}/8c-store-backup.png`, fullPage: true });
  // 틀린 코드: 한 글자 틀림 → 검사값, 손님 코드 → 역할, 형식은 맞지만 다른 열쇠 → 체인 대조
  const flipped = backup.slice(0, -1) + (backup.endsWith('0') ? '1' : '0');
  await store.fill('#bk-in', flipped);
  await store.click('#bk-restore');
  assert.match(await store.locator('#bk-err').textContent(), /맞지 않습니다|판의 복구 코드/);
  await store.fill('#bk-in', encodeBackup(realRoot, 'customer'));
  await store.click('#bk-restore');
  assert.match(await store.locator('#bk-err').textContent(), /손님 계정의 복구 코드/);
  await store.fill('#bk-in', encodeBackup('0x' + '77'.repeat(32), 'store'));
  await store.click('#bk-restore');
  await store.waitForFunction(() => /가게에 등록된 주문 열쇠와 맞지 않습니다/.test(document.querySelector('#bk-err')?.textContent || ''), null, { timeout: 60000 });
  console.log('· 가게: 씨앗을 잃은 기기 → 주문 화면 "열쇠가 다름"·주문 못 풂 → 틀린 코드(글자·역할·다른 열쇠)는 거절');
  // 코드가 없을 때: 이 기기 복구 코드를 저장하면 "새 열쇠로 바꾸기"가 켜지고, 서명하면 대기 중인 새 열쇠가 된다. 맨 위 "변경 취소"로 되돌린다.
  await store.click('#bk-show');
  await store.click('#bk-saved');
  await store.waitForFunction(() => document.querySelector('#enc-new') && !document.querySelector('#enc-new').disabled, null, { timeout: 30000 });
  await store.click('#enc-new');
  await store.waitForFunction(() => /새 주문 열쇠입니다/.test(document.querySelector('#bk-state')?.textContent || ''), null, { timeout: 120000 });
  const lostPub = (await keyPairFromSeed(lostRoot)).publicKey;
  const sp = (await reader.readStore(2)).security;
  assert.equal(String(sp.pendingEncKey).toLowerCase(), lostPub.toLowerCase(), '대기 중인 새 주문 열쇠 = 이 기기 열쇠');
  assert.ok(sp.encKeyAt > 0 && sp.changed.includes('주문 암호화 키'));
  await store.goto(`${d.url}/store`);
  await store.waitForSelector('#key-pending', { timeout: 60000 });
  assert.match(await store.locator('#pending').textContent(), /주문 암호화 키도 바뀝니다/);
  await store.click('#cancel-links');
  await store.waitForSelector('#key-bad', { timeout: 120000 });
  assert.equal((await reader.readStore(2)).security.pendingEncKey, null, '새 열쇠 취소');
  console.log(`· 가게: 코드가 없으면 이 기기 코드 저장 → "새 열쇠로 바꾸기"(대기 중 표시, 주문 멈춤 권고) → 변경 취소로 되돌림`);
  // 저장해 둔 진짜 복구 코드를 넣는다(소문자·띄어쓰기도 받음) → 체인 열쇠와 같으면 바꾸고, 주문 내용이 다시 보인다.
  await store.goto(`${d.url}/store/backup`);
  await store.waitForSelector('#bk-in', { timeout: 60000 });
  await store.fill('#bk-in', backup.toLowerCase().replace(/-/g, ' '));
  await store.click('#bk-restore');
  await store.waitForURL(/\/store$/, { timeout: 60000 });
  await store.waitForSelector('button[data-act="ready"]', { timeout: 60000 });
  assert.equal(await store.locator('#key-bad').count(), 0);
  assert.equal(await store.locator('#key-backup').count(), 0, '복구 코드로 넣은 열쇠는 저장한 것으로 본다');
  assert.doesNotMatch(await store.locator('#app').textContent(), /풀지 못했습니다/);
  const restored = await store.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.store.v1')));
  assert.deepEqual([restored.root, restored.rootSource, restored.backedUp], [realRoot, 'backup', true]);
  console.log('· 가게: 복구 코드 넣기 → 체인의 주문 열쇠와 대조 → 주문 내용이 다시 보임');
  // 가게 계정 옮기기(작업기록 3.71·3.102): 새 주소(zo2.localhost)로 주문 페이지를 옮겼다고 치고, 가게 계정을 새 주소의 패스키로 옮긴다.
  // 복사·붙여 넣기 없이 새 주소가 옛 주소를 새 창으로 열고 창끼리 주고받는다. 새 주소는 아직 가게가 적은 주소 목록에 없다.
  const newOrigin = d.url.replace('localhost', 'zo2.localhost');
  const zo3 = d.url.replace('localhost', 'zo3.localhost');
  // (가) 목록에 없는 주소가 옛 주소를 열면(남이 보낸 링크): 옛 주소는 사장이 새 주소를 직접 적어야만 옮기고, 틀리게 적으면 옮기지 않는다.
  const fake = await withPasskey(storeCtx);
  fake.on('pageerror', (e) => errors.push('zo3: ' + e.message));
  await fake.route('**/mirror.json', (r) => r.fulfill({ json: generic }));
  await fake.goto(`${zo3}/store/move-in?from=${encodeURIComponent(d.url)}`);
  await fake.click('#mk');
  await fake.waitForSelector('#open-old:not([disabled])', { timeout: 60000 });
  assert.equal(await fake.locator('#from').inputValue(), d.url, '링크의 옛 주소를 채워 둔다');
  const [fakePop] = await Promise.all([fake.waitForEvent('popup'), fake.click('#open-old')]);
  fakePop.on('pageerror', (e) => errors.push('old (zo3): ' + e.message));
  await fakePop.waitForSelector('#typed', { timeout: 60000 });
  await fakePop.waitForSelector('#sign:not([disabled])', { timeout: 60000 });
  assert.match(await fakePop.locator('.card').textContent(), /zo3\.localhost/);
  await fakePop.fill('#typed', 'evil.pages.dev');
  await fakePop.click('#sign');
  assert.match(await fakePop.locator('#err').textContent(), /다릅니다/);
  await fakePop.close();
  await fake.close();
  console.log('· 계정 옮기기(가): 목록에 없는 주소가 옛 주소를 열면 새 주소를 직접 적게 하고, 다르게 적으면 옮기지 않음');
  // (나) 옛 주소에서 시작: 사장이 옛 주소 화면에서 새 주소를 직접 적는다 → 새 주소 화면(옛 주소 채워짐) → 패스키 → 옛 주소 새 창 → 서명 한 번(주소 목록에 넣기 + 옮기기)
  const page2 = await withPasskey(storeCtx);
  page2.on('pageerror', (e) => errors.push('new origin: ' + e.message));
  await page2.route('**/mirror.json', (r) => r.fulfill({ json: generic })); // 가게번호 없는 공개 묶음 설정
  await page2.goto(`${d.url}/store/move-out`);
  await page2.waitForSelector('#new-to', { timeout: 60000 });
  await page2.fill('#new-to', newOrigin);
  await page2.click('#go-new');
  await page2.waitForURL(new RegExp(`^${newOrigin}/store/move-in`), { timeout: 30000 });
  assert.equal(await page2.locator('#from').inputValue(), d.url);
  await page2.click('#mk');
  await page2.waitForSelector('#open-old:not([disabled])', { timeout: 60000 });
  const [oldWin] = await Promise.all([page2.waitForEvent('popup'), page2.click('#open-old')]);
  oldWin.on('pageerror', (e) => errors.push('old: ' + e.message));
  const oldPk = await addAuthenticator(oldWin);
  assert.ok(await copyPasskeys(store.passkey, oldPk, 'localhost') > 0);
  await oldWin.waitForSelector('#sign:not([disabled])', { timeout: 60000 });
  assert.equal(await oldWin.locator('#typed').count(), 0, '옛 주소 화면에서 직접 적은 새 주소라 다시 적지 않는다');
  assert.match(await oldWin.locator('.card').textContent(), /zo2\.localhost/);
  await Promise.all([oldWin.waitForEvent('close', { timeout: 120000 }), oldWin.click('#sign')]);
  assert.equal(await store.evaluate(() => localStorage.getItem('zo.wallet.store.v1')), null, '옛 주소의 지갑 기록은 지운다');
  await page2.waitForSelector('#claim-here', { timeout: 60000 });
  const pendMove = (await reader.readStore(2)).security.pending;
  assert.equal(pendMove?.mirrors?.[0], newOrigin, '옮기는 서명이 새 주소를 가게 주소 목록 앞에 넣었다(대기 뒤 적용)');
  console.log('· 계정 옮기기(나): 옛 주소에서 새 주소 적기 → 새 주소에서 패스키 → 옛 주소 새 창에서 서명 한 번 → 새 주소에서 같은 가게(2) 화면, 옛 주소 기록 지움');
  // 가게 2는 이미 옛 미러 주소를 적었으므로(가게당 하나) 이 주소는 자동 연결되지 않는다. ① "이 주소를 가게 주소로 적기"(주소 목록, 이 미러의 페이지 판)
  // ② 가게번호를 넣은 mirror.json으로 다시 올린다(여기서는 설정을 바꿔 흉내 낸다).
  const pinnedHref = await page2.locator('#mirror-config a[download="mirror.json"]').getAttribute('href');
  const pinnedCfg = await page2.evaluate(async (u) => (await fetch(u)).json(), pinnedHref);
  assert.equal(pinnedCfg.storeId, 2);
  await Promise.all([page2.waitForEvent('load', { timeout: 120000 }), page2.click('#claim-here')]);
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
