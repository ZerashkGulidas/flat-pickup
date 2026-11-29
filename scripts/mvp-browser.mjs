// 헤드리스 크롬으로 주문 페이지를 실제로 눌러 본다. 패스키는 크롬의 가상 인증기(PRF 지원)를 쓴다.
// 손님: 메뉴 담기 → 확인 화면 → 패스키 만들기·서명 → 주문 상태(코드 QR). 가게 쪽 동작(접수·준비·코드)은 Node에서 한다.
import assert from 'node:assert/strict';
import { verifyPage } from '../site/verify-page.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { encodeFunctionData, toHex } from 'viem';
import { startDev } from './mvp-dev.mjs';
import { sendCalls, gasFundPaymaster, zeroBundlerClient } from '../core/account.mjs';
import { escrowAbi } from '../core/abi.mjs';
import { ROOT } from '../lib/common.mjs';

// playwright는 이 개발 환경에 전역 설치돼 있다(npm 의존성에 넣지 않음). CJS require가 NODE_PATH를 따른다.
const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.env.ZO_SHOTS || path.join(ROOT, '..', 'tmp-shots');
const d = await startDev({ quiet: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
  } });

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
  await page.waitForSelector('#ai-claude');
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
  await page.screenshot({ path: `${shots}/1-menu.png`, fullPage: true });
  await page.click('#go');
  await page.waitForSelector('#ok');
  const total = await page.locator('td.big').textContent();
  assert.equal(total, '23,500원'); // 후라이드 19,500 + 순살 2,000 + 콜라 2,000
  assert.equal(await page.locator('#pay').inputValue(), '2'); // 결제 링크가 없는 가게는 매장 결제만
  // 돈이 어디 있나 한 줄과 가게 확인 항목(명세 5.1·7.5). 페이지 버전은 이 미러 파일로 다시 계산해 체인 약속과 대조한다.
  assert.match(await page.locator('#money').textContent(), /체인에 돈이 없습니다\. 매장에서 결제합니다/);
  await page.waitForFunction(() => /페이지 버전 일치/.test(document.querySelector('#t-page')?.textContent || ''), null, { timeout: 30000 });
  for (const [id, re] of [['#t-done', /지갑이 없습니다|정산한 주문 없음/], ['#t-profile', /확인 못 함/], ['#t-registry', /0x[0-9a-fA-F]{40}/], ['#t-chain', /메뉴 버전 \d+/], ['#t-sec', /가게가 적은 주소/], ['#t-page', /최근 변경 0일 전/]]) {
    assert.match(await page.locator(id).textContent(), re, id);
  }
  console.log('· 확인 화면: 돈이 어디 있나 한 줄, 가게 확인 항목 9개(페이지 버전 일치·최근 변경, 확인 못 함 표시)');
  const vp = await verifyPage(d.url, { storeId: 1 });
  assert.ok(vp.verdict.ok === true && !vp.bad.length && vp.computed === d.pageHash, `검증 도구: ${vp.verdict.text}`);
  console.log(`· 검증 도구(site/verify-page.mjs): 미러 파일 ${vp.files}개를 받아 다시 계산한 해시가 체인 약속과 같음`);
  await page.screenshot({ path: `${shots}/2-confirm.png`, fullPage: true });
  await page.click('#ok');
  await page.waitForURL(/\/s\/1\/o\/1$/, { timeout: 120000 });
  console.log('· 손님: 패스키 만들기·서명 → 주문 #1 접수');

  // 가게: 접수 → 준비 완료 (가게 웹앱이 하는 일을 Node에서)
  const bundler = await zeroBundlerClient({ client: d.pub, url: d.info.bundler });
  const pm = gasFundPaymaster(d.info.gasFund);
  const storeCall = (fn, args) => sendCalls(bundler, d.storeOwner, [{ to: d.info.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: fn, args }) }], { paymaster: pm });
  await storeCall('accept', [1n, toHex(0, { size: 32 })]);
  await storeCall('markReady', [1n]);
  await page.reload();
  await page.waitForSelector('#qr[src^="data:image/png"]', { timeout: 30000 });
  await page.screenshot({ path: `${shots}/3-status.png`, fullPage: true });
  // 주문 상태 화면에도 안내 칸이 있고, 5초마다 상태를 다시 그려도 사라지지 않는다
  await page.waitForSelector('#ai-panel #ai-claude');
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
  await page.screenshot({ path: `${shots}/4-me.png`, fullPage: true });
  console.log('· 코드 확인 → 정산 완료, 내 주문 목록에 표시');
  // 정산 완료된 내 주문의 상태 화면에서만 AI에 기억시키기가 열린다. 가게를 (체인 ID, 레지스트리, 가게번호)로 고정한다.
  await page.goto(`${d.url}/s/1/o/1`);
  await page.waitForSelector('#ai-mem', { timeout: 30000 });
  await page.click('#ai-mem');
  const mem = await page.locator('#ai-mem-text').inputValue();
  for (const t of ['[플랫픽업 직주문 가게] 시험 치킨 연수점 (가게번호 1)', '주문 #1을 받아 왔다(정산 완료)', `체인 ${d.config.chainId}의 레지스트리 ${d.config.registry}에 있는 가게번호 1`,
    `${d.url}/s/1/`, '"시험 치킨 연수점 직주문" 커넥터', '기억한 가게와 다른 등록', '결제는 내가 주문 페이지에서 직접 승인한다']) assert.ok(mem.includes(t), `기억시킬 글에 있어야 함: ${t}`);
  await page.waitForFunction(() => (document.querySelector('#ai-mem-msg')?.textContent || '').length > 0, null, { timeout: 10000 });
  console.log('· 정산 완료 뒤 주문 상태 화면: AI에 기억시키기(체인 ID·레지스트리·가게번호·완료 주문)');
  assert.deepEqual(errors, []);
  console.log('\n주문 페이지 흐름 통과 (화면:', shots + ')');
} finally {
  await browser.close();
  d.stop();
}
