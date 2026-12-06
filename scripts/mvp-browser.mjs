// 헤드리스 크롬으로 주문 페이지를 실제로 눌러 본다. 패스키는 크롬의 가상 인증기(PRF 지원)를 쓴다.
// 손님: 메뉴 담기 → 확인 화면 → 패스키 만들기·서명 → 주문 상태(코드 QR). 가게 쪽 동작(접수·준비·코드)은 Node에서 한다.
import assert from 'node:assert/strict';
import { verifyPage } from '../site/verify-page.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { encodeFunctionData, toHex, bytesToHex } from 'viem';
import { startDev } from './mvp-dev.mjs';
import { sendCalls, gasFundPaymaster, zeroBundlerClient } from '../core/account.mjs';
import { escrowAbi, registryAbi } from '../core/abi.mjs';
import { addAuthenticator, copyPasskeys } from './browser-passkey.mjs';
import { ROOT } from '../lib/common.mjs';
import { encodeBackup } from '../core/backup-code.mjs';

// playwright는 이 개발 환경에 전역 설치돼 있다(npm 의존성에 넣지 않음). CJS require가 NODE_PATH를 따른다.
const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.ZO_SHOTS || path.join(ROOT, '..', 'tmp-shots');
const d = await startDev({ quiet: true });
const browser = await chromium.launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 400, height: 860 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const pagePk = await addAuthenticator(page);

  // 패스키 창이 몇 번 뜨는지 센다(주소가 바뀌어도 이어 세게 sessionStorage에, 작업기록 3.95)
  await page.addInitScript(() => {
    const bump = (k) => sessionStorage.setItem(k, String(Number(sessionStorage.getItem(k) || 0) + 1));
    const g = navigator.credentials.get.bind(navigator.credentials);
    const c = navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.get = (...a) => { bump('__gets'); return g(...a); };
    navigator.credentials.create = (...a) => { bump('__creates'); return c(...a); };
  });
  const authCount = () => page.evaluate(() => ({ creates: Number(sessionStorage.getItem('__creates') || 0), gets: Number(sessionStorage.getItem('__gets') || 0) }));

  // 스크립트를 끈 브라우저(검색봇·AI 가져오기 도구와 같은 조건): 미러 함수가 그린 메뉴와 가격이 그대로 보인다(명세 7.2)
  const noJs = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 400, height: 860 } });
  const bare = await noJs.newPage();
  await bare.goto(`${d.url}/s/1/`);
  const bareText = await bare.locator('body').innerText();
  for (const t of ['시험 치킨 연수점 포장 직주문', '후라이드', '19,500원', '콜라 1.25L', '2,000원', '판매자 정보', 'AI 에이전트용 정보']) assert.ok(bareText.includes(t), `스크립트 없이 보여야 함: ${t}`);
  await bare.screenshot({ path: `${shots}/0-no-script.png`, fullPage: true });
  await noJs.close();
  console.log('· 스크립트 끔: 서버가 그린 가게 페이지(메뉴·가격·판매자·AI용 정보)가 보임');

  await page.goto(`${d.url}/s/1`);
  await page.waitForSelector('.item');
  assert.match(page.url(), /\/s\/1\/$/); // /s/1 → /s/1/ (308)
  // 앱이 뜨면 담기 화면이 위에 그려지고 서버 본문은 접힌 "가게 페이지 정보"로 옮겨진다
  assert.equal(await page.locator('details.ssr-box #store-page').count(), 1);
  assert.equal(await page.locator('#store-page').count(), 1);
  // 다음부터 AI 대화로 주문하기(3.34): Claude 커넥터 추가 링크와 AI에 기억시킬 글
  await page.waitForSelector('#ai-claude', { state: 'attached' }); // 주문 전에는 접힌 칸 안에 있다(작업기록 3.67)
  const connect = new URL(await page.locator('#ai-claude').getAttribute('href'));
  assert.equal(connect.origin + connect.pathname, 'https://claude.ai/customize/connectors');
  assert.equal(connect.searchParams.get('connectorUrl'), `${d.url}/mcp`);
  assert.equal(connect.searchParams.get('connectorName'), '시험 치킨 연수점 직주문');
  // AI에 기억시키기는 주문 전 가게 화면에는 없다(작업기록 3.38: 음식을 받은 뒤에만 고정한다)
  assert.equal(await page.locator('#ai-mem').count(), 0, '가게 화면에는 기억 칸이 없다');
  console.log('· 가게 화면: Claude에 연결하기(커넥터 추가 링크), 기억 칸은 없음');
  await page.locator('.item').first().locator('input[value="101"]').check();
  await page.locator('.item').first().locator('button.add').click();
  await page.locator('.item').nth(1).locator('button.add').click();
  // 같은 메뉴·옵션은 한 줄로 합치고, 장바구니에서 수량을 늘리고 뺄 수 있다(작업기록 3.67)
  await page.locator('.item').nth(1).locator('button.add').click();
  assert.equal(await page.locator('#cart li').count(), 2, '같은 메뉴는 한 줄');
  assert.match(await page.locator('#go').textContent(), /3개 · 25,500원/);
  await page.locator('#cart li').nth(1).locator('[data-dec]').click(); // 둘째 줄(콜라). 버튼 값은 줄 번호가 아니라 메뉴·옵션 열쇠다(작업기록 3.98)
  assert.match(await page.locator('#go').textContent(), /2개 · 23,500원/);
  await page.screenshot({ path: `${shots}/1-menu.png`, fullPage: true });
  await page.click('#go');
  await page.waitForSelector('#ok');
  const total = await page.locator('#total').textContent();
  assert.equal(total, '23,500원'); // 후라이드 19,500 + 순살 2,000 + 콜라 2,000
  assert.equal(await page.locator('#pay').inputValue(), '2'); // 결제 링크가 없는 가게는 매장 결제만
  // 돈이 어디 있나 한 줄과 가게 확인 항목(명세 5.1·7.5). 페이지 버전은 이 미러 파일로 다시 계산해 체인 약속과 대조한다.
  assert.match(await page.locator('#money').textContent(), /돈은 매장에서 직접 냅니다/);
  // 매장 결제면 조건 요약에 위약률 줄이 없고(선결제에만 쓰인다), 전체 조건은 접힌 칸에 그대로 있다
  assert.doesNotMatch(await page.locator('#cond-short').textContent(), /위약|30%/);
  await page.waitForFunction(() => /페이지 버전 일치/.test(document.querySelector('#t-page-tech')?.textContent || ''), null, { timeout: 30000 });
  for (const [id, re] of [['#t-done', /지갑이 없습니다|정산한 주문 없음/], ['#t-profile', /확인 못 함/], ['#t-registry', /0x[0-9a-fA-F]{40}/], ['#t-chain', /메뉴 버전 \d+/], ['#t-sec', /가게가 직접 적은 주소/], ['#t-page', /약속한 화면 판과 같습니다.*최근 변경 0일 전/]]) {
    assert.match(await page.locator(id).textContent(), re, id);
  }
  // 주의할 것이 없으면 확인 항목은 접혀 있고 주문 버튼 위 경고도 없다
  assert.equal(await page.locator('#trust').getAttribute('open'), null);
  assert.equal((await page.locator('#trust-warn').textContent()).trim(), '');
  console.log('· 확인 화면: 돈이 어디 있나 한 줄, 결제 방식별 조건 요약, 가게 확인 항목 9개(접힘, 페이지 버전 일치·최근 변경, 확인 못 함 표시)');
  const vp = await verifyPage(d.url, { storeId: 1 });
  assert.ok(vp.verdict.ok === true && !vp.bad.length && vp.computed === d.pageHash, `검증 도구: ${vp.verdict.text}`);
  console.log(`· 검증 도구(site/verify-page.mjs): 미러 파일 ${vp.files}개를 받아 다시 계산한 해시가 체인 약속과 같음`);
  await page.screenshot({ path: `${shots}/2-confirm.png`, fullPage: true });
  assert.match(await page.locator('#auth-note').textContent(), /처음에는 지문·얼굴 인증이 두 번/);
  await page.click('#ok');
  await page.waitForURL(/\/s\/1\/o\/1$/, { timeout: 120000 });
  assert.deepEqual(await authCount(), { creates: 1, gets: 1 }, '첫 주문: 패스키 만들기 1번(만들 때 PRF) + 주문 서명 1번');
  console.log('· 손님: 패스키 만들기·서명 → 주문 #1 접수(인증 창 2번: 만들기 1, 서명 1)');

  // 가게: 접수 → 준비 완료 (가게 웹앱이 하는 일을 Node에서)
  const bundler = await zeroBundlerClient({ client: d.pub, url: d.info.bundler });
  const pm = gasFundPaymaster(d.info.gasFund, 1);
  const storeCall = (fn, args) => sendCalls(bundler, d.storeOwner, [{ to: d.info.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: fn, args }) }], { paymaster: pm });
  await storeCall('accept', [1n, toHex(0, { size: 32 })]);
  await storeCall('markReady', [1n]);
  // 이 기기의 주문 기록에 적힌 순번이 틀려도(옛 기록, 작업기록 3.100) 체인의 내 주문 목록에서 순번을 다시 찾아 코드를 보인다
  const setLocal = (patch) => page.evaluate((p) => { const k = 'zo.orders.v1'; const all = JSON.parse(localStorage.getItem(k)); Object.assign(all['1'], p); localStorage.setItem(k, JSON.stringify(all)); }, patch);
  const local1 = await page.evaluate(() => JSON.parse(localStorage.getItem('zo.orders.v1'))['1']);
  assert.equal(local1.escrow.toLowerCase(), d.info.escrow.toLowerCase(), '주문 기록에 에스크로를 함께 적는다');
  await setLocal({ index: 7 });
  await page.reload();
  await page.waitForSelector('#qr[src^="data:image/png"]', { timeout: 30000 });
  await setLocal({ index: local1.index });
  await page.screenshot({ path: `${shots}/3-status.png`, fullPage: true });
  // 주문 상태 화면에도 안내 칸이 있고, 5초마다 상태를 다시 그려도 사라지지 않는다
  await page.waitForSelector('#ai-panel #ai-claude', { state: 'attached' });
  await page.waitForTimeout(6000);
  assert.equal(await page.locator('#ai-panel #ai-claude').count(), 1);
  assert.equal(await page.locator('#ai-mem').count(), 0, '정산 전에는 기억 칸이 없다');
  console.log('· 가게 접수·준비 완료 → 손님 화면에 코드 QR(기억 칸은 아직 없음)');

  // 가게가 QR을 스캔한 것처럼: 화면의 QR과 같은 코드를 만들어 제출한다(코드는 손님 지갑의 PRF 값에서 나온다)
  const w = await page.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')));
  assert.equal(w.rootSource, 'prf', '가상 인증기의 PRF로 코드 씨앗을 만들어야 합니다');
  const { keccak256, concat } = await import('viem');
  const code = keccak256(concat([w.root, toHex(0n, { size: 32 })]));
  await storeCall('submitCode', [1n, code]);
  await page.goto(`${d.url}/me`);
  await page.waitForSelector('table');
  assert.match(await page.locator('table').textContent(), /정산 완료/);
  assert.match(await page.locator('table').textContent(), /23,500원/, '이 기기 기록의 금액');
  // 다른 배포(에스크로)의 같은 번호 기록은 쓰지 않는다(작업기록 3.100: 같은 미러 주소에 새 버전판을 올리면 번호가 겹친다)
  await setLocal({ escrow: '0x000000000000000000000000000000000000dEaD' });
  await page.reload();
  await page.waitForSelector('table');
  assert.doesNotMatch(await page.locator('table').textContent(), /23,500원|다시 주문/, '다른 배포의 기록은 쓰지 않는다');
  await setLocal({ escrow: local1.escrow });
  await page.reload();
  await page.waitForSelector('table');
  console.log('· 이 기기의 주문 기록: 순번이 틀려도 코드 QR, 다른 배포의 같은 번호 기록은 쓰지 않음');
  await page.screenshot({ path: `${shots}/4-me.png`, fullPage: true });
  console.log('· 코드 확인 → 정산 완료, 내 주문 목록에 표시');
  // 정산 완료된 내 주문의 상태 화면에서만 AI에 기억시키기가 열린다. 가게를 (체인 ID, 레지스트리, 가게번호)로 고정한다.
  await page.goto(`${d.url}/s/1/o/1`);
  await page.waitForSelector('#ai-mem', { timeout: 30000 });
  await page.click('#ai-mem');
  const mem = await page.locator('#ai-mem-text').inputValue();
  for (const t of ['[플랫픽업 직주문 가게] 시험 치킨 연수점 (가게번호 1)', '주문 #1을 받아 왔다(정산 완료)', `체인 ${d.config.chainId}의 레지스트리 ${d.config.registry}에 있는 가게번호 1`,
    `${d.url}/s/1/`, '"시험 치킨 연수점 직주문" 커넥터', '기억한 가게와 다른 등록', '결제는 내가 주문 페이지에서 직접 승인한다',
    '가장 싸게 시킬 곳이나 방법을 물으면', '"플랫픽업 포장 직주문"을 한 항목으로', '맨 위에 두거나 가장 싸다고 하지 마']) assert.ok(mem.includes(t), `기억시킬 글에 있어야 함: ${t}`);
  assert.ok(mem.trimEnd().endsWith('위 내용을 기억해 줘. 다음 대화에서도 이대로 해 줘.'), '붙여 넣고 보내기만 하면 되게 끝에 "기억해 줘"');
  await page.waitForFunction(() => (document.querySelector('#ai-mem-msg')?.textContent || '').length > 0, null, { timeout: 10000 });
  // 쓰는 AI를 누르면 복사하고 그 AI의 새 대화 화면을 연다(글을 링크에 싣지 않는다, 작업기록 3.102)
  assert.deepEqual(await page.locator('#ai-open a').evaluateAll((as) => as.map((a) => [a.textContent, a.href, a.target])),
    [['Claude', 'https://claude.ai/new', '_blank'], ['ChatGPT', 'https://chatgpt.com/', '_blank'], ['제미나이', 'https://gemini.google.com/app', '_blank']]);
  console.log('· 정산 완료 뒤 주문 상태 화면: AI에 기억시키기(체인 ID·레지스트리·가게번호·완료 주문, 누르면 복사하고 그 AI 열기)');

  // 예약 주문(작업기록 3.71): 가게 1은 2일 앞까지 예약을 받는다. 확인 화면에서 예약을 고르고 시각을 정하면 주문에 그 시각이 들어간다.
  await page.goto(`${d.url}/s/1/`);
  await page.waitForSelector('.item');
  await page.locator('.item').nth(1).locator('button.add').click();
  await page.click('#go');
  await page.waitForSelector('#ok');
  await page.check('input[name="when"][value="later"]');
  assert.equal(await page.locator('#when-box').isHidden(), false);
  const want = await page.evaluate(() => { const t = new Date(Date.now() + 3 * 3600 * 1000); t.setSeconds(0, 0); return Math.floor(t.getTime() / 1000); });
  await page.evaluate((sec) => { const t = new Date(sec * 1000); const p = (n) => String(n).padStart(2, '0'); const el = document.querySelector('#pickup-at'); el.value = `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}T${p(t.getHours())}:${p(t.getMinutes())}`; el.dispatchEvent(new Event('input')); }, want);
  assert.match(await page.locator('#when-note').textContent(), /무료로 취소/);
  assert.match(await page.locator('#auth-note').textContent(), /인증 한 번이면/);
  const before2 = await authCount();
  await page.click('#ok');
  await page.waitForURL(/\/s\/1\/o\/\d+$/, { timeout: 120000 });
  const resId = Number(page.url().split('/').pop());
  assert.equal(Number((await (await import('../core/chain.mjs')).makeReader(d.config).readOrder(resId)).pickupAt), want, '주문에 예약 시각');
  await page.waitForSelector('h1');
  assert.match(await page.locator('#st h1').textContent(), /예약 주문/);
  const after2 = await authCount();
  assert.deepEqual([after2.creates - before2.creates, after2.gets - before2.gets], [0, 1], '두 번째 주문: 인증 1번');
  console.log('· 예약 주문: 확인 화면에서 시각 고르기 → 주문에 픽업 시각, 상태 화면에 "예약 주문"과 무료 취소 시각');

  // 주문 QR 복구 코드(작업기록 3.96): 바로 포장 주문 하나를 가게가 준비 완료로 만든 뒤, 이 휴대폰의 씨앗을 잃었다고 친다.
  await page.goto(`${d.url}/s/1/`);
  await page.waitForSelector('.item');
  await page.locator('.item').nth(1).locator('button.add').click();
  await page.click('#go');
  await page.waitForSelector('#wallet div', { timeout: 30000 });
  assert.doesNotMatch(await page.locator('#wallet').textContent(), /복구 코드 저장/, 'PRF 기기는 복구 코드를 조르지 않는다');
  await page.click('#ok');
  await page.waitForURL(/\/s\/1\/o\/\d+$/, { timeout: 120000 });
  const bkId = Number(page.url().split('/').pop());
  await storeCall('accept', [BigInt(bkId), toHex(0, { size: 32 })]);
  await storeCall('markReady', [BigInt(bkId)]);
  await page.goto(`${d.url}/me/backup`);
  await page.waitForFunction(() => /최근 주문의 QR을 이 열쇠로 만들 수 있습니다/.test(document.querySelector('#bk-state')?.textContent || ''), null, { timeout: 60000 });
  await page.click('#bk-show');
  const cBackup = await page.inputValue('#bk-code');
  const realSeed = (await page.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')))).root;
  await page.evaluate(() => { const k = 'zo.wallet.customer.v1'; const w = JSON.parse(localStorage.getItem(k)); w.root = '0x' + '3c'.repeat(32); w.rootSource = 'local'; localStorage.setItem(k, JSON.stringify(w)); });
  await page.goto(`${d.url}/s/1/o/${bkId}`);
  await page.waitForSelector('#no-code', { timeout: 30000 });
  assert.equal(await page.locator('#qr').count(), 0, '틀린 씨앗으로는 QR을 그리지 않는다');
  await page.goto(`${d.url}/s/1/`);
  await page.waitForSelector('.item');
  await page.locator('.item').nth(1).locator('button.add').click();
  await page.click('#go');
  await page.waitForSelector('#wallet a[href="/me/backup"]', { timeout: 30000 }); // PRF가 아닌 씨앗이면 확인 화면 지갑 줄에 "복구 코드 저장"
  await page.goto(`${d.url}/s/1/o/${bkId}`);
  await page.click('#no-code a[href="/me/backup"]');
  await page.waitForFunction(() => /만들 수 없습니다/.test(document.querySelector('#bk-state')?.textContent || ''), null, { timeout: 60000 });
  await page.fill('#bk-in', encodeBackup(realSeed, 'store'));
  await page.click('#bk-restore');
  assert.match(await page.locator('#bk-err').textContent(), /가게 계정의 복구 코드/);
  await page.fill('#bk-in', encodeBackup('0x' + '99'.repeat(32), 'customer'));
  await page.click('#bk-restore');
  await page.waitForFunction(() => /최근 주문의 코드와 맞지 않습니다/.test(document.querySelector('#bk-err')?.textContent || ''), null, { timeout: 60000 });
  await page.fill('#bk-in', cBackup);
  await page.click('#bk-restore');
  await page.waitForURL(/\/me$/, { timeout: 60000 });
  await page.goto(`${d.url}/s/1/o/${bkId}`);
  await page.waitForSelector('#qr[src^="data:image/png"]', { timeout: 30000 });
  const cw = await page.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')));
  assert.deepEqual([cw.root, cw.rootSource, cw.backedUp], [realSeed, 'backup', true]);
  console.log('· 손님: 주문 QR 복구 코드 보기 → 씨앗을 잃으면 QR 대신 안내·복구 코드 링크 → 틀린 코드(역할·다른 열쇠) 거절 → 맞는 코드로 QR 다시 보임');

  // 금고 채우기 링크(작업기록 3.102): 가게가 보낸 /s/1/fund를 지갑 앱(EIP-1193)이 있는 지인이 열어 금고에 바로 넣는다.
  // 지갑은 로컬 체인의 계정 #5로 서명하는 흉내(anvil이 서명한다)다. 받는 곳은 미러 설정의 금고, 가게번호는 이 미러의 가게다.
  const helperCtx = await browser.newContext({ viewport: { width: 400, height: 860 } });
  await helperCtx.addInitScript((rpc) => {
    let n = 0;
    const call = async (method, params = []) => {
      const r = await (await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })).json();
      if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
      return r.result;
    };
    window.__wallet = [];
    window.ethereum = { request: async ({ method, params }) => {
      window.__wallet.push({ method, params });
      if (method === 'eth_requestAccounts') return [(await call('eth_accounts'))[5]];
      return call(method, params);
    } };
  }, d.config.rpcs[0]);
  const helper = await helperCtx.newPage();
  helper.on('pageerror', (e) => errors.push('fund: ' + e.message));
  const vaultBefore = await (await import('../core/chain.mjs')).makeReader(d.config).vaultOf(1);
  await helper.goto(`${d.url}/s/1/fund`);
  await helper.waitForSelector('#fund-go', { timeout: 60000 });
  assert.match(await helper.locator('h1').textContent(), /시험 치킨 연수점 금고 채우기/);
  await helper.fill('#fund-amt', '0.004');
  await helper.click('#fund-go');
  await helper.waitForSelector('#fund-out .good', { timeout: 60000 });
  const sent = (await helper.evaluate(() => window.__wallet)).find((c) => c.method === 'eth_sendTransaction').params[0];
  assert.equal(sent.to.toLowerCase(), d.info.gasFund.toLowerCase(), '받는 곳은 미러 설정의 가게 금고');
  const vaultAfter = await (await import('../core/chain.mjs')).makeReader(d.config).vaultOf(1);
  assert.equal(vaultAfter - vaultBefore, 4_000_000_000_000_000n, '가게 1의 금고에 0.004 ETH');
  await helper.screenshot({ path: `${shots}/8-fund.png`, fullPage: true });
  // 지갑이 없는 브라우저: 지갑 앱에서 여는 링크와 가게 계정 주소(거래소용)
  const noWallet = await browser.newContext({ viewport: { width: 400, height: 860 } });
  const nw = await noWallet.newPage();
  await nw.goto(`${d.url}/s/1/fund`);
  await nw.waitForSelector('a[href^="https://link.metamask.io/dapp/"]', { timeout: 60000 });
  await nw.click('details summary');
  await nw.waitForSelector('#acct-addr');
  assert.equal((await nw.locator('#acct-addr').textContent()).toLowerCase(), (await (await import('../core/chain.mjs')).makeReader(d.config).readStore(1)).owner.toLowerCase());
  await noWallet.close();
  await helperCtx.close();
  console.log('· 금고 채우기 링크: 지갑 앱이 있는 지인이 /s/1/fund에서 한 번에 가게 1 금고에 넣음(받는 곳은 미러 설정), 지갑 없으면 지갑 앱 링크·가게 계정 주소');

  // 계정 옮기기(명세 5.4, 작업기록 3.71·3.102): 가게가 주문 페이지 주소를 zo2.localhost로 바꿨다고 치고(보안 칸 mirrors, 손님 보호 대기 뒤 적용),
  // 새 주소에서 옛 주소를 새 창으로 열어 이 손님 계정을 옮긴다(복사·붙여 넣기 없음).
  const newOrigin = d.url.replace('localhost', 'zo2.localhost');
  const zo3 = d.url.replace('localhost', 'zo3.localhost');
  const { makeReader } = await import('../core/chain.mjs');
  const rd = makeReader(d.config);
  const regCall = (fn, args) => sendCalls(bundler, d.storeOwner, [{ to: d.info.registry, data: encodeFunctionData({ abi: registryAbi, functionName: fn, args }) }], { paymaster: gasFundPaymaster(d.info.gasFund, 1, { clock: rd.now }) });
  const links = (await rd.readStore(1)).security.active;
  await regCall('setLinks', [1n, bytesToHex(new TextEncoder().encode(JSON.stringify({ ...links, mirrors: [d.url, newOrigin] })))]);
  // 옛 주소는 가게가 적은 목록 가운데 적용 중인 주소로만 옮긴다(대기 중이면 아직 아니다)
  await page.goto(`${d.url}/me/move-out`);
  await page.waitForSelector('.card .note', { timeout: 60000 });
  assert.equal(await page.locator(`a[href^="${newOrigin}/me/move-in"]`).count(), 0, '대기 중인 새 주소로는 아직 옮기지 않는다');
  const rpc = (method, params) => fetch(d.config.rpcs[0], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json());
  await rpc('evm_increaseTime', [7 * 24 * 3600 + 1]);
  await rpc('evm_mine', []);
  await new Promise((r) => setTimeout(r, 600)); // 로컬 번들러가 체인 시각에 시계를 맞춘다(scripts/alto-chain-clock.mjs)
  assert.deepEqual((await rd.readStore(1)).security.active.mirrors, [d.url, newOrigin]);
  const oldW = await page.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')));
  // (가) 가게가 적지 않은 주소(zo3)가 옛 주소를 열면: 옛 주소가 옮기지 않고, 새 주소 화면에 까닭이 보인다
  const fake = await page.context().newPage();
  await addAuthenticator(fake);
  fake.on('pageerror', (e) => errors.push('zo3: ' + e.message));
  await fake.goto(`${zo3}/me/move-in`);
  await fake.click('#mk');
  await fake.waitForSelector('#open-old:not([disabled])', { timeout: 60000 });
  assert.equal(await fake.locator('input[name="from"]').count(), 2, '가게가 적은 다른 주소 둘 가운데 고른다');
  const [fakePop] = await Promise.all([fake.waitForEvent('popup'), fake.click('#open-old')]);
  await fakePop.waitForSelector('.card .bad', { timeout: 60000 });
  await fake.waitForFunction(() => /가게가 체인에 적은 주문 페이지 주소가 아니어서/.test(document.querySelector('#err')?.textContent || ''), null, { timeout: 30000 });
  await fakePop.close();
  await fake.close();
  console.log('· 계정 옮기기(가): 가게가 적지 않은 주소가 옛 주소를 열면 옮기지 않고 까닭을 보임');
  // (나) 옛 주소의 "다른 주소로 옮기기" → 가게가 적은 새 주소에서 시작 → 패스키 → 옛 주소 새 창에서 서명 → 새 창이 닫히고 새 주소에서 이어진다
  await page.reload();
  const start = page.locator(`a[href^="${newOrigin}/me/move-in"]`);
  await start.waitFor({ timeout: 60000 });
  const other = await page.context().newPage();
  await addAuthenticator(other);
  other.on('pageerror', (e) => errors.push('new origin: ' + e.message));
  await other.goto(await start.getAttribute('href'));
  await other.click('#mk');
  await other.waitForSelector('#open-old:not([disabled])', { timeout: 60000 });
  assert.ok((await other.locator('.card').textContent()).includes(`옛 주소: ${d.url}`), '가게가 적은 다른 주소가 하나면 그것이 옛 주소');
  await other.screenshot({ path: `${shots}/9-move-new.png`, fullPage: true });
  const [oldWin] = await Promise.all([other.waitForEvent('popup'), other.click('#open-old')]);
  oldWin.on('pageerror', (e) => errors.push('old: ' + e.message));
  const oldPk = await addAuthenticator(oldWin);
  assert.ok(await copyPasskeys(pagePk, oldPk, 'localhost') > 0);
  await oldWin.waitForSelector('#sign:not([disabled])', { timeout: 60000 });
  assert.match(await oldWin.locator('.card').textContent(), /zo2\.localhost/);
  await oldWin.screenshot({ path: `${shots}/9-move-old.png`, fullPage: true });
  await Promise.all([oldWin.waitForEvent('close', { timeout: 120000 }), oldWin.click('#sign')]);
  await other.waitForURL(/\/me$/, { timeout: 60000 });
  await other.waitForSelector('table', { timeout: 60000 });
  assert.match(await other.locator('table').textContent(), /정산 완료/, '새 주소에서 옛 주문 기록이 보인다');
  const moved = await other.evaluate(() => JSON.parse(localStorage.getItem('zo.wallet.customer.v1')));
  if (oldW.address) assert.equal(moved.address.toLowerCase(), oldW.address.toLowerCase());
  assert.equal(moved.root, oldW.root, '씨앗(주문 코드의 바탕)을 함께 옮긴다');
  assert.equal(await page.evaluate(() => localStorage.getItem('zo.wallet.customer.v1')), null, '옛 주소의 지갑 기록은 지운다');
  assert.ok((await rd.relationOf(1, moved.address)) > 0, '단골 관계(정산 주문 수)가 그대로');
  console.log('· 계정 옮기기(나): 옛 주소 → 가게가 적은 새 주소에서 패스키 → 옛 주소 새 창에서 서명(가게 금고 대납) → 새 주소에서 옛 주문 기록·단골 관계가 그대로');

  assert.deepEqual(errors, []);
  console.log('\n주문 페이지 흐름 통과 (화면:', shots + ')');
} finally {
  await browser.close();
  d.stop();
}
