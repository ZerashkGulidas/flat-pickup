// MVP 로컬 미리보기: mvp-local 환경 + 시험 가게 1곳 등록 + 주문 페이지(app/dist) 서버.
// 실제 미러와 같은 코드로 낸다: 미러 함수(mirror/worker.js)가 /s/(번호)/ 가게 페이지·sitemap·agent.txt·/mcp를 처리하고, 나머지는 정적 파일이다.
import { regionOf } from '../core/near.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url'; // Windows 경로(드라이브 문자·한글 폴더)도 맞게 바꾼다
import crypto from 'node:crypto';
import { bytesToHex, encodeFunctionData } from 'viem';
import { startLocal } from './mvp-local.mjs';
import { buildApp } from './build-app.mjs';
import { loadBrand } from '../lib/brand.mjs';
import { toZeroAccount, sendCalls, sendCallsWithDeposit, gasFundPaymaster, zeroBundlerClient } from '../core/account.mjs';
import { fakePasskey } from '../core/test-passkey.mjs';
import { keyPairFromSeed } from '../core/seal.mjs';
import { registryAbi, vaultAbi } from '../core/abi.mjs';
import { splitLinks } from '../core/order.mjs';
import { ROOT } from '../lib/common.mjs';
import { pagesAssets } from '../lib/pages-assets.mjs';
import worker from '../mirror/worker.js';

// 시험 사진: 단색 PNG(외부 파일 없이 만든다)
export function solidPng(r, g, b) {
  const crc = (buf) => { let c = ~0; for (const x of buf) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const w = 64, h = 64;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', require_zlib().deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
import zlib from 'node:zlib';
const require_zlib = () => zlib;

export const STORE_SEED = '0x' + '11'.repeat(32); // 시험 가게 암호화 키 씨앗(실제는 패스키 PRF)

/** 로컬 체인의 계정에 ETH를 준다(사장이 거래소에서 가게 계정 주소로 보내는 것을 흉내, 작업기록 3.69). */
export async function fundLocal(pub, address, wei) {
  await pub.request({ method: 'anvil_setBalance', params: [address, `0x${BigInt(wei).toString(16)}`] });
}

/** 로컬 체인에 시험 가게를 등록한다. ownerByte로 가게 계정(가짜 패스키)을 가른다. 사칭 등록 시험(mvp-mirror)도 쓴다.
 *  주소·결제 링크·전화·프로필은 보안 칸으로 따로 올린다(registerWithLinks, 작업기록 3.40).
 *  가게 금고(작업기록 3.69): 가게 계정에 ETH를 넣어 두고, 등록 작업의 가스를 계정이 내며 남는 돈을 같은 작업에서 새 가게 금고에 넣는다. */
/** region: 지역 칸. 메뉴에 seller.geo가 있으면 그 좌표의 격자 칸(작업기록 3.73), 없으면 0(근처 목록에 안 나옴). */
export async function registerStore({ info, pub }, { ownerByte = 7, menu, params, mirrors, fundWei = 10n ** 18n, region }) {
  if (region == null) region = menu.seller?.geo ? regionOf(menu.seller.geo.lat, menu.seller.geo.lng) : 0;
  const owner = await toZeroAccount({ client: pub, owner: fakePasskey({ privateKey: new Uint8Array(32).fill(ownerByte) }), factory: info.factory });
  const encKeys = await keyPairFromSeed(STORE_SEED);
  const bundler = await zeroBundlerClient({ client: pub, url: info.bundler });
  const split = splitLinks(menu, { mirrors });
  const hex = (o) => bytesToHex(new TextEncoder().encode(JSON.stringify(o)));
  const next = (await pub.readContract({ address: info.registry, abi: registryAbi, functionName: 'storeCount' })) + 1n;
  await fundLocal(pub, owner.address, fundWei);
  await sendCallsWithDeposit(bundler, owner, (value) => [
    { to: info.registry, data: encodeFunctionData({ abi: registryAbi, functionName: 'registerWithLinks', args: [
      hex(split.menu), [{ id: 1, price: 19500n }, { id: 2, price: 2000n }], [{ id: 101, price: 2000n }],
      region, encKeys.publicKey, params, hex(split.links),
    ] }) },
    { to: info.gasFund, value, data: encodeFunctionData({ abi: vaultAbi, functionName: 'deposit', args: [next] }) },
  ], fundWei);
  return { owner, encKeys, storeId: Number(next) };
}

export async function startDev({ port = 8790, quiet = false } = {}) {
  const local = await startLocal({ quiet });
  const { info, pub } = local;
  await buildApp({ quiet: true });
  const photos = { chicken: solidPng(201, 140, 60), cola: solidPng(150, 20, 20) };
  const photoHash = Object.fromEntries(Object.entries(photos).map(([k, v]) => [k, crypto.createHash('sha256').update(v).digest('hex')]));
  const menu = {
    v: 1,
    seller: { name: '시험 치킨 연수점', bizNo: '000-00-00000', mailOrderNo: '시험용', addr: '인천 연수구(가상)', tel: '032-000-0000' },
    notify: { ntfy: 'zo-test-' + crypto.randomBytes(6).toString('hex') },
    items: [
      { id: 1, name: '후라이드', desc: '시험 메뉴', img: `sha256-${photoHash.chicken}`, opt: [1] },
      { id: 2, name: '콜라 1.25L', desc: '', img: `sha256-${photoHash.cola}`, opt: [] },
    ],
    optGroups: [{ id: 1, name: '순살 변경', min: 0, max: 1, opts: [{ id: 101, name: '순살' }] }],
  };
  const params = {
    acceptWindow: 600, prepTime: 1200, readyGrace: 1800, pickupWindow: 3600, disputeWindow: 1800,
    cookFeeBps: 3000, noShowFeeBps: 5000, bondBps: 5000, payments: 6, firstPrepaidOnly: false, maxDaysAhead: 2, arbitrator: '0x0000000000000000000000000000000000000000',
  };
  const { owner: storeOwner, encKeys } = await registerStore(local, { ownerByte: 7, menu, params, mirrors: [`http://localhost:${port}`] });
  // 가게가 이 빌드의 주문 페이지 해시를 체인에 약속한다(명세 2.7·8.2, 실제로는 등록 스킬·가게 웹앱이 한다)
  const pageHash = JSON.parse(fs.readFileSync(path.join(ROOT, 'app', 'dist', 'page-build.json'), 'utf8')).hash;
  await sendCalls(await zeroBundlerClient({ client: pub, url: info.bundler }), storeOwner, [{ to: info.registry, data: encodeFunctionData({ abi: registryAbi, functionName: 'setPageHash', args: [1n, pageHash] }) }], { paymaster: gasFundPaymaster(info.gasFund, 1) });

  const config = { chainId: info.chainId, rpcs: [info.rpc], bundlers: [info.bundler], entryPoint: info.entryPoint, registry: info.registry, escrow: info.escrow, factory: info.factory, gasFund: info.gasFund, storeId: 1,
    // 미러는 stores에 적은 가게만 다룬다(명세 7.2 가게별 미러). 로컬 시험은 한 서버에서 가게 둘(1: 미리 등록, 2: 가게 웹앱 시험이 등록)을 연다.
    stores: [1, 2], hostingOperator: '시험 가게(로컬)' };
  const dist = path.join(ROOT, 'app', 'dist');
  const url = `http://localhost:${port}`;
  // 실제 미러와 같은 코드로 낸다: 미러 함수(mirror/worker.js)를 그대로 부르고, 정적 파일은 Cloudflare Pages 규칙을 흉내 낸다.
  const ASSETS = pagesAssets(dist, {
    '/mirror.json': () => Response.json(config),
    '/brand.json': () => Response.json(loadBrand()), // 이름 묶음(lib/brand.mjs, ZO_BRAND_DIR)
    '/photos/*': (p) => {
      const k = Object.keys(photoHash).find((x) => `/photos/${photoHash[x]}` === p);
      return k ? new Response(photos[k], { headers: { 'content-type': 'image/png' } }) : new Response('not found', { status: 404 });
    },
  });
  const server = http.createServer(async (req, res) => {
    try {
      let body;
      if (req.method !== 'GET' && req.method !== 'HEAD') { const c = []; for await (const x of req) c.push(x); body = Buffer.concat(c); }
      const headers = {};
      for (const h of ['content-type', 'user-agent', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];
      const r = await worker.fetch(new Request(new URL(req.url, url), { method: req.method, headers, body }), { ASSETS });
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(e?.stack || e));
    }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  if (!quiet) {
    console.log(`\n손님 주문 페이지: ${url}/s/1/   (시험 가게 1)`);
    console.log(`가게 웹앱:        ${url}/store  (처음 열면 이 브라우저의 패스키로 새 가게를 등록한다)`);
    console.log('창을 닫거나 Ctrl+C를 누르면 로컬 체인이 처음 상태로 돌아간다.');
  }
  return { ...local, url, config, storeOwner, encKeys, menu, params, pageHash, registerStore: (o) => registerStore(local, o), stop: () => { server.close(); local.stop(); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const d = await startDev();
  console.log('Ctrl+C로 끝냅니다.');
  process.on('SIGINT', () => { d.stop(); process.exit(0); });
}
