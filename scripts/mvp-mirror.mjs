// 미러 묶음 점검: mirror/dist의 _worker.js를 Cloudflare Pages처럼 불러(ASSETS = 정적 파일, lib/pages-assets.mjs) 경로별 응답을 확인한다.
// 가게 페이지는 서버가 그린 HTML이어야 한다(명세 7.2). 스크립트를 실행하지 않는 검색봇·AI가 메뉴와 가격을 읽는 길이다(작업기록 3.28·3.30 E1).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDev } from './mvp-dev.mjs';
import { buildMirror } from './build-mirror.mjs';
import { knownFingerprints } from '../site/guide.mjs';
import { pagesAssets } from '../lib/pages-assets.mjs';
import { encodeFunctionData, bytesToHex } from 'viem';
import { registryAbi } from '../core/abi.mjs';
import { makeReader } from '../core/chain.mjs';
import { zeroBundlerClient, sendCalls, gasFundPaymaster } from '../core/account.mjs';

const indexNowKey = 'zo-test-indexnow-key-0001';
const d = await startDev({ quiet: true });
try {
  const { out } = await buildMirror({ config: { ...d.config, indexNowKey }, quiet: true });
  // 같은 묶음을 새로 불러오면 설정 캐시가 빈 새 함수가 된다(RPC 장애 점검에 쓴다)
  const load = async () => (await import(pathToFileURL(path.join(out, '_worker.js')).href + '?t=' + Math.random())).default;
  const worker = await load();
  const ASSETS = pagesAssets(out);
  const go = (p, init, w = worker, A = ASSETS) => w.fetch(new Request(`https://mirror.example${p}`, init), { ASSETS: A });
  const textOf = (html) => html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  // 0. 손님 지침 지문 목록(작업기록 3.47): 미러가 빌드 때 아는 지문을 낸다
  const gl = await go('/guide-fingerprints.json');
  assert.equal(gl.status, 200);
  const glj = await gl.json();
  assert.deepEqual(glj.versions, knownFingerprints().versions);
  console.log('통과: 미러가 손님 지침 지문 목록(/guide-fingerprints.json)을 낸다');

  // 1. 가게 페이지(S1): 서버가 그린 HTML + 앱
  const moved = await go('/s/1');
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get('location'), 'https://mirror.example/s/1/');
  // 미러 함수가 RPC를 몇 번 부르나(Workers 무료 요금제는 요청 한 번에 외부 하위 요청 50개, chain.mjs 설명). 묶음으로 보내 2~3번이어야 한다.
  const realFetch = globalThis.fetch;
  let rpcCalls = 0;
  globalThis.fetch = (input, init) => { if (String(input.url ?? input).startsWith(d.config.rpcs[0])) rpcCalls++; return realFetch(input, init); };
  const page = await go('/s/1/');
  globalThis.fetch = realFetch;
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-mirror-render'), 'mirror');
  const html = await page.text();
  for (const t of [
    '<title>시험 치킨 연수점 포장 직주문 · 플랫픽업</title>', '<link rel="canonical" href="https://mirror.example/s/1/">', '"@type":"Restaurant"',
    'id="store-page"', '<script type="module" src="/order.js">', '<link rel="stylesheet" href="/style.css">',
    d.config.registry, 'https://mirror.example/s/1/agent.txt', 'https://mirror.example/mcp', '호스팅: 시험 가게(로컬)',
  ]) assert.ok(html.includes(t), `가게 페이지 HTML에 있어야 함: ${t}`);
  assert.ok(!html.includes('noindex'), '가게 페이지는 색인 대상이다');
  const text = textOf(html);
  for (const t of ['후라이드', '19,500원', '콜라 1.25L', '2,000원', '순살', '+2,000원', '배민', '결제 방식: 매장에서 결제', '플랫픽업 수수료는 0%다', '판매자 정보', '000-00-00000', 'AI 에이전트용 정보', '메뉴 버전 1'])
    assert.ok(text.includes(t), `스크립트 없이 읽혀야 함: ${t}`);
  assert.ok(rpcCalls >= 1 && rpcCalls <= 3, `RPC 요청 ${rpcCalls}번(묶음이면 2~3번)`);
  console.log(`· /s/1 → 308 /s/1/, 서버가 그린 가게 페이지(메뉴·가격·옵션·조건·판매자·AI용 정보, JSON-LD, canonical), RPC 요청 ${rpcCalls}번`);

  const sm = await go('/s/1/sitemap.xml');
  assert.equal(sm.status, 200);
  const smText = await sm.text();
  assert.match(smText, /<loc>https:\/\/mirror\.example\/s\/1\/<\/loc>/);
  assert.ok(!smText.includes('lastmod'));
  for (const p of ['/s/999/', '/s/999/sitemap.xml', '/s/999/agent.txt']) assert.equal((await go(p)).status, 404, p);
  assert.match(await (await go('/s/999/')).text(), /noindex/);
  console.log('· 가게별 sitemap, 없는 가게는 404(noindex)');

  // 1-1. 가게별 미러(명세 7.2, 작업기록 3.38): 다른 키로 같은 상호를 등록한 사칭 가게(2번)는 1번 가게의 미러 도메인에 뜨지 않는다.
  //      정품 레지스트리·정품 코드라도 체인의 아무 등록이나 그리면 사칭이 정품 도메인과 같은 패스키 RP ID를 빌린다.
  await d.registerStore({ ownerByte: 9, menu: d.menu, params: d.params, mirrors: ['https://impostor.example'] });
  const mcpCall = (w, A, name, args) => go('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }, w, A).then((r) => r.json());
  const only = (id) => pagesAssets(out, { '/mirror.json': () => Response.json({ ...d.config, stores: undefined, storeId: id }) });
  const w1 = await load(), A1 = only(1);
  assert.equal((await go('/s/1/', undefined, w1, A1)).status, 200);
  for (const p of ['/s/2/', '/s/2/agent.txt', '/s/2/sitemap.xml', '/s/2/c', '/s/2/o/1']) assert.equal((await go(p, undefined, w1, A1)).status, 404, `1번 미러의 ${p}`);
  assert.match(await (await go('/s/2/', undefined, w1, A1)).text(), /다루지 않는 가게/);
  const m2 = await mcpCall(w1, A1, 'get_menu', { storeId: 2 });
  assert.equal(m2.result.isError, true, '1번 미러의 /mcp는 2번 가게를 답하지 않는다');
  assert.equal(JSON.parse((await mcpCall(w1, A1, 'get_menu', {})).result.content[0].text).storeId, 1);
  const w2 = await load(), A2 = only(2);
  assert.equal((await go('/s/2/', undefined, w2, A2)).status, 200);
  assert.equal((await go('/s/1/', undefined, w2, A2)).status, 404);
  console.log('· 가게별 미러: 같은 상호의 사칭 등록(2번)은 1번 미러의 /s·글 판·주문 화면·/mcp에서 404·오류, 2번 미러에서는 반대');

  // 1-2. 보안 칸(작업기록 3.40): 결제 링크·주소·전화는 linksOf에서만 읽고, 바꾸면 7일 뒤 적용, 대기 중 취소 가능.
  const reader = makeReader(d.config);
  const bundler = await zeroBundlerClient({ client: d.pub, url: d.info.bundler });
  const asStore = (fn, args) => sendCalls(bundler, d.storeOwner, [{ to: d.info.registry, data: encodeFunctionData({ abi: registryAbi, functionName: fn, args }) }], { paymaster: gasFundPaymaster(d.info.gasFund) });
  const hex = (o) => bytesToHex(new TextEncoder().encode(JSON.stringify(o)));
  let ls = await reader.readStore(1);
  assert.equal(ls.menu.seller.tel, '032-000-0000', '전화는 보안 칸에서 읽는다');
  assert.deepEqual(ls.menu.mirrors, [d.url]);
  assert.equal(ls.security.pendingAt, 0);
  // 털린 키로 메뉴 본문에 결제 링크·주소를 써도 무시된다(메뉴 본문 갱신은 바로 반영되지만 보안 칸은 아니다)
  const { seller, ...rest } = d.menu;
  await asStore('updateMenu', [1n, hex({ ...rest, seller: { ...seller, tel: '010-9999-9999' }, payLink: 'https://evil.example/pay', mirrors: ['https://evil.example'] })]);
  ls = await reader.readStore(1);
  assert.equal(ls.menu.payLink, undefined, '메뉴 본문의 payLink는 무시');
  assert.equal(ls.menu.seller.tel, '032-000-0000', '메뉴 본문의 전화는 무시');
  assert.deepEqual(ls.menu.mirrors, [d.url], '메뉴 본문의 주소는 무시');
  // 보안 칸을 바꾸면 대기, 페이지·글 판에 예정이 보이고, 취소하면 사라진다
  await asStore('setLinks', [1n, hex({ mirrors: ['https://evil.example'], payLink: 'https://evil.example/pay', tel: '010-9999-9999', notify: d.menu.notify })]);
  ls = await reader.readStore(1);
  assert.ok(ls.security.pendingAt > 0 && ls.menu.payLink === undefined && ls.menu.seller.tel === '032-000-0000', '대기 중에는 지금 값');
  assert.deepEqual(ls.security.changed, ['주문 페이지 주소', '결제 링크', '전화']);
  const pendPage = textOf(await (await go('/s/1/', undefined, await load(), ASSETS)).text());
  assert.ok(pendPage.includes('바뀔 예정이다') && pendPage.includes('바뀔 예정인 칸: 주문 페이지 주소, 결제 링크, 전화'), '가게 페이지에 변경 예정');
  assert.match(await (await go('/s/1/agent.txt', undefined, await load(), ASSETS)).text(), /바뀔 예정인 칸: 주문 페이지 주소, 결제 링크, 전화/);
  await asStore('cancelLinks', [1n]);
  ls = await reader.readStore(1);
  assert.equal(ls.security.pendingAt, 0, '취소');
  // 다시 바꾸고 7일이 지나면 적용된다(로컬 체인 시간을 앞으로 돌린다)
  await asStore('setLinks', [1n, hex({ mirrors: [d.url, 'https://backup.example'], tel: '032-111-1111', notify: d.menu.notify })]);
  const rpc = (method, params) => fetch(d.config.rpcs[0], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json());
  await rpc('evm_increaseTime', [7 * 24 * 3600 + 1]);
  await rpc('evm_mine', []);
  ls = await reader.readStore(1);
  assert.equal(ls.security.pendingAt, 0);
  assert.equal(ls.menu.seller.tel, '032-111-1111', '7일 뒤 적용');
  assert.deepEqual(ls.menu.mirrors, [d.url, 'https://backup.example'], '비상 미러가 목록에 든다');
  console.log('· 보안 칸: 메뉴 본문의 결제 링크·주소·전화는 무시, 변경은 대기(페이지·글 판에 예정 표시)·취소 가능, 7일 뒤 적용');

  // 1-3. 가게 감시(작업기록 3.45): 대기 변경이 보이면 지금 적용 중인 알림 칸(ntfy)으로 하루 한 번 알리고, 누르면 취소 화면이 열린다.
  //      사장이 새로 구독하거나 설정할 것은 없다(새 주문 알림과 같은 주제). 암호화 키 변경도 7일 대기·취소·예정 표시.
  await asStore('setLinks', [1n, hex({ mirrors: [d.url, 'https://backup.example'], tel: '010-2222-2222', notify: { ntfy: 'zo-thief-topic' } })]);
  const ntfy = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(input.url ?? input);
    if (u.startsWith('https://ntfy.sh')) { ntfy.push({ u, body: JSON.parse(init.body) }); return new Response('{}'); }
    return before(input, init);
  };
  try {
    const wa = await load();
    await go('/s/1/', undefined, wa, ASSETS);
    await go('/s/1/agent.txt', undefined, wa, ASSETS);
    assert.equal(ntfy.length, 1, '하루 한 번만');
    const a = ntfy[0].body;
    assert.equal(a.topic, d.menu.notify.ntfy, '도둑이 바꾸려는 주제가 아니라 지금 적용 중인 주제로');
    assert.equal(a.click, `${d.url}/store#pending`, '누르면 가게 웹앱 취소 화면');
    assert.ok(a.title === '플랫픽업 보안 알림' && /전화, 알림 칸 변경이/.test(a.message), a.message);
    const { watchOnce } = await import('../mirror/watch-worker.js');
    const w1 = await watchOnce(d.config);
    assert.equal(w1[1], 'sent', '예약 실행 Worker도 알린다');
    assert.equal(w1[2], 'none', '대기 없는 가게는 알리지 않음');
    assert.equal((await watchOnce(d.config))[1], 'already', '같은 날 두 번은 안 보냄');
    assert.equal(ntfy.length, 2);
  } finally { globalThis.fetch = before; }
  // 암호화 키 변경도 대기, 한 번의 취소로 보안 칸과 함께 취소
  await asStore('setEncKey', [1n, '0x' + '22'.repeat(32)]);
  ls = await reader.readStore(1);
  assert.ok(ls.security.changed.includes('주문 암호화 키') && ls.encPubKey !== '0x' + '22'.repeat(32), '암호화 키는 대기 중, 지금 키 그대로');
  await asStore('cancelLinks', [1n]);
  ls = await reader.readStore(1);
  assert.equal(ls.security.pendingAt, 0, '보안 칸·암호화 키 대기 모두 취소');
  assert.equal(ls.menu.notify.ntfy, d.menu.notify.ntfy);
  console.log('· 가게 감시: 대기 변경 → 지금 적용 중인 ntfy 주제로 하루 한 번(페이지·예약 실행 Worker), 누르면 /store#pending. 암호화 키 변경도 대기·취소');

  // 2. 검색 노출 파일
  const robots = await (await go('/robots.txt')).text();
  assert.match(robots, /User-agent: Claude-User\nUser-agent: PerplexityBot\nUser-agent: Perplexity-User\nAllow: \//);
  assert.ok(!/^Sitemap:/m.test(robots), '전체 sitemap 줄은 두지 않는다');
  assert.equal(await (await go(`/${indexNowKey}.txt`)).text(), indexNowKey);
  assert.equal((await (await go('/brand.json')).json()).keyword, '플랫픽업');
  console.log('· robots.txt(검색봇 허용, Sitemap 줄 없음), IndexNow 키 파일, brand.json');

  // 3. 앱 화면과 정적 파일(껍데기는 noindex)
  for (const p of ['/s/1/c', '/s/1/o/1', '/me']) {
    const r = await go(p);
    const b = await r.text();
    assert.equal(r.status, 200, p);
    assert.ok(b.includes('<script type="module" src="/order.js">') && b.includes('noindex'), p);
  }
  const st = await (await go('/store/manage')).text();
  assert.ok(st.includes('store.js') && st.includes('noindex'));
  assert.equal((await go('/order.js')).status, 200);
  assert.equal((await go('/no-such-file')).status, 404);
  assert.match(await (await go('/s/1/agent.txt')).text(), /메뉴번호 1 후라이드: 19500/);
  const r = await go('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await r.json()).result.tools.length, 4);
  console.log('· /s/1/c·/o/1·/me → 주문 페이지 껍데기, /store/manage → 가게 웹앱(둘 다 noindex), agent.txt, /mcp, 정적 파일');

  // 4. 미러 함수 쪽 RPC가 막히면 503(검색엔진은 색인하지 않고 다시 온다). 사람에게는 앱 껍데기를 준다(브라우저가 RPC를 직접 읽음)
  const deadAssets = pagesAssets(out, { '/mirror.json': () => Response.json({ ...d.config, rpcs: ['http://127.0.0.1:9'] }) });
  const down = await go('/s/1/', undefined, await load(), deadAssets);
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('retry-after'), '120');
  const downBody = await down.text();
  assert.ok(downBody.includes('/order.js') && !downBody.includes('noindex'));
  console.log('· RPC 장애 → 503(Retry-After), 본문은 noindex 없는 앱 껍데기');

  // 5. 파일을 품은 시험 미러(scripts/deploy-mirror-cf.mjs가 이 환경에서 올리는 형태): ASSETS 없이 같은 응답을 내는지
  const { selfContainedMirror } = await import('./deploy-mirror-cf.mjs');
  const tmp = path.join(out, '..', 'embedded-check.mjs');
  fs.writeFileSync(tmp, await selfContainedMirror(out));
  const embedded = (await import(pathToFileURL(tmp).href + '?t=' + Math.random())).default;
  const eg = (p) => embedded.fetch(new Request(`https://mirror.example${p}`), {});
  const ep = await eg('/s/1/');
  assert.equal(ep.status, 200);
  assert.ok(textOf(await ep.text()).includes('19,500원'));
  const photo = d.menu.items[0].img.replace('sha256-', '');
  assert.equal((await eg('/photos/' + photo)).status, 404, '로컬 점검 묶음에는 사진 폴더를 넣지 않았다');
  assert.match(await (await eg('/store/manage')).text(), /store\.js/);
  assert.match(await (await eg('/s/1/c')).text(), /order\.js/);
  assert.equal((await eg('/order.js')).status, 200);
  assert.equal((await eg('/nope')).status, 404);
  assert.match(await (await eg('/robots.txt')).text(), /User-agent: Googlebot/);
  fs.rmSync(tmp);
  console.log('· 파일을 품은 시험 미러(_worker.js 하나): 가게 페이지, 앱 껍데기, 정적 파일, 404 같음');

  console.log(`· 묶음 크기: ${(fs.readdirSync(out).reduce((a, f) => a + (fs.statSync(path.join(out, f)).isFile() ? fs.statSync(path.join(out, f)).size : 0), 0) / 1e6).toFixed(1)}MB`);
  console.log('\n미러 묶음 통과');
} finally {
  d.stop();
}
