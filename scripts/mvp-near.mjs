// 근처 가게 찾기 점검(작업기록 3.73). 격자·거리 계산, 의존성 없는 ABI가 레지스트리 ABI와 같은지,
// 로컬 체인에 여러 위치의 가게를 등록하고 손님 위치에서 가까운 가게만 거르는지 본다.
import assert from 'node:assert/strict';
import { encodeFunctionData, encodeFunctionResult, toFunctionSelector, bytesToHex } from 'viem';
import { registryAbi } from '../core/abi.mjs';
import {
  regionOf, cellBounds, geohashOf, nearCells, distanceKm, isGeoRegion, geoField, parseLatLng,
  SEL, encode, decode, ethCalls, findNearby, formatNearby,
} from '../core/near.mjs';
import { startLocal } from './mvp-local.mjs';
import { jsonLd } from '../site/render.mjs';
import { guideFiles } from '../site/guide.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerStore } from './mvp-dev.mjs';
import { sendCalls, gasFundPaymaster, zeroBundlerClient } from '../core/account.mjs';

const log = (...a) => console.log('·', ...a);

// 1. 격자와 거리
assert.equal(geohashOf(regionOf(57.64911, 10.40744)), 'u4pru', 'geohash 표준 예(u4pruydqqvj)와 앞 5자리가 같다');
assert.ok(isGeoRegion(regionOf(37.5, 127)) && !isGeoRegion(0) && !isGeoRegion(2818));
for (const [la, lo] of [[37.3925, 126.639], [35.1796, 129.0756], [-33.86, 151.2], [0, 0], [89.99, 179.99], [-89.99, -179.99]]) {
  const b = cellBounds(regionOf(la, lo));
  assert.ok(la >= b.lat[0] && la <= b.lat[1] && lo >= b.lng[0] && lo <= b.lng[1], `칸 안: ${la},${lo}`);
}
const songdo = { lat: 37.392, lng: 126.64 };
const cells = nearCells(songdo.lat, songdo.lng);
assert.equal(cells.length, 9);
assert.ok(cells.includes(regionOf(songdo.lat, songdo.lng)));
assert.ok(nearCells(0, 179.99).length === 9, '날짜 변경선 건너편 칸');
const seoulBusan = distanceKm({ lat: 37.5665, lng: 126.978 }, { lat: 35.1796, lng: 129.0756 });
assert.ok(seoulBusan > 320 && seoulBusan < 330, `서울-부산 약 325km: ${seoulBusan}`);
const b0 = cellBounds(regionOf(songdo.lat, songdo.lng));
const kmLat = distanceKm({ lat: b0.lat[0], lng: songdo.lng }, { lat: b0.lat[1], lng: songdo.lng });
const kmLng = distanceKm({ lat: songdo.lat, lng: b0.lng[0] }, { lat: songdo.lat, lng: b0.lng[1] });
assert.ok(kmLat > 4.8 && kmLat < 5 && kmLng > 3.8 && kmLng < 4, `송도 칸 크기 ${kmLat.toFixed(2)} × ${kmLng.toFixed(2)}km`);
assert.deepEqual(geoField(37.3920012345, 126.6400098765), { lat: 37.392, lng: 126.64001 });
assert.deepEqual(parseLatLng('37.39201, 126.64012'), { lat: 37.39201, lng: 126.64012 });
assert.deepEqual(parseLatLng('위치: 37.5 127.1'), { lat: 37.5, lng: 127.1 });
assert.equal(parseLatLng('인천 연수구'), null);
assert.equal(parseLatLng('137.5, 127'), null);
log(`격자: geohash 5자리(송도 칸 ${kmLat.toFixed(1)} × ${kmLng.toFixed(1)}km), 둘레 9칸, 거리, 좌표 읽기`);

// 2. 의존성 없는 ABI = 레지스트리 ABI
for (const [name, sig] of Object.entries({ storesByRegion: 'storesByRegion(uint32,uint256,uint256)', getStore: 'getStore(uint64)', menuBody: 'menuBody(uint64)', linksOf: 'linksOf(uint64)' })) {
  assert.equal(SEL[name], toFunctionSelector(sig));
  assert.ok(registryAbi.some((x) => x.type === 'function' && x.name === name));
}
assert.equal(encode.storesByRegion(regionOf(37.39, 126.64), 200, 50), encodeFunctionData({ abi: registryAbi, functionName: 'storesByRegion', args: [regionOf(37.39, 126.64), 200n, 50n] }));
assert.equal(encode.getStore(7), encodeFunctionData({ abi: registryAbi, functionName: 'getStore', args: [7n] }));
const P = {
  acceptWindow: 600, prepTime: 1500, readyGrace: 1800, pickupWindow: 3600, disputeWindow: 1800,
  cookFeeBps: 3000, noShowFeeBps: 5000, bondBps: 5000, payments: 6, firstPrepaidOnly: true, maxDaysAhead: 2, arbitrator: '0x0000000000000000000000000000000000000001',
};
const gs = decode.getStore(encodeFunctionResult({ abi: registryAbi, functionName: 'getStore', result: ['0x00000000000000000000000000000000000000aa', 3, regionOf(37.39, 126.64), true, '0x' + '11'.repeat(32), P] }));
assert.deepEqual(gs, { owner: '0x00000000000000000000000000000000000000aa', menuVersion: 3, region: regionOf(37.39, 126.64), active: true, prepTime: 1500, payments: 6, firstPrepaidOnly: true, maxDaysAhead: 2 });
assert.deepEqual(decode.storesByRegion(encodeFunctionResult({ abi: registryAbi, functionName: 'storesByRegion', result: [3n, 9n, 12n] })), [3, 9, 12]);
const hex = (o) => bytesToHex(new TextEncoder().encode(JSON.stringify(o)));
assert.deepEqual(decode.menuBody(encodeFunctionResult({ abi: registryAbi, functionName: 'menuBody', result: hex({ v: 1, seller: { name: '한글 가게' } }) })), { v: 1, seller: { name: '한글 가게' } });
assert.deepEqual(decode.linksOf(encodeFunctionResult({ abi: registryAbi, functionName: 'linksOf', result: [hex({ mirrors: ['https://a.example'] }), hex({ mirrors: ['https://b.example'] }), 9n] })), { mirrors: ['https://a.example'] });
assert.equal(decode.linksOf(encodeFunctionResult({ abi: registryAbi, functionName: 'linksOf', result: ['0x', '0x', 0n] })), null);
log('의존성 없는 ABI: 선택자·인코딩·디코딩이 레지스트리 ABI(viem)와 같음');

// 가게 페이지 JSON-LD에 좌표(검색엔진 지역 검색에도 쓰인다)
{
  const store = { storeId: 1, menuVersion: 1, menu: { v: 1, seller: { name: '좌표 가게', addr: '인천', geo: { lat: 37.39212, lng: 126.64012 } }, items: [{ id: 1, name: '메뉴' }] }, prices: { 1: 1000 } };
  const ld = JSON.parse(jsonLd({ keyword: '시험' }, { baseUrl: 'https://m.example' }, store));
  assert.deepEqual(ld.geo, { '@type': 'GeoCoordinates', latitude: 37.39212, longitude: 126.64012 });
  assert.equal(JSON.parse(jsonLd({ keyword: '시험' }, { baseUrl: 'https://m.example' }, { ...store, menu: { ...store.menu, seller: { name: '좌표 없음', addr: '인천' } } })).geo, undefined);
  log('가게 페이지 JSON-LD: 좌표가 있으면 GeoCoordinates');
}

// 3. 로컬 체인에 여러 위치의 가게
const { info, pub, stop } = await startLocal({ quiet: true });
try {
  const local = { info, pub };
  const PARAMS = {
    acceptWindow: 600, prepTime: 1200, readyGrace: 1800, pickupWindow: 3600, disputeWindow: 1800,
    cookFeeBps: 3000, noShowFeeBps: 5000, bondBps: 5000, payments: 4, firstPrepaidOnly: false, maxDaysAhead: 0, arbitrator: '0x0000000000000000000000000000000000000000',
  };
  const kmN = 1 / 111.2; // 위도 1km
  const kmE = 1 / (111.32 * Math.cos((songdo.lat * Math.PI) / 180)); // 이 위도에서 경도 1km
  const at = (n, e) => geoField(songdo.lat + n * kmN, songdo.lng + e * kmE);
  const menu = (name, geo, extra = {}) => ({
    v: 1, seller: { name, bizNo: '000-00-00000', mailOrderNo: '시험', addr: `인천 연수구 시험로 ${name}`, tel: '032-000-0000', ...(geo ? { geo } : {}) },
    cuisine: extra.cuisine || '치킨', items: [{ id: 1, name: '메뉴', desc: '', img: '', opt: [1] }, { id: 2, name: '음료', desc: '', img: '', opt: [] }],
    optGroups: [{ id: 1, name: '옵션', min: 0, max: 1, opts: [{ id: 101, name: '옵션' }] }], ...(extra.payLink ? { payLink: extra.payLink } : {}),
  });
  let byte = 0x60;
  const reg = (name, geo, o = {}) => registerStore(local, { ownerByte: byte++, menu: menu(name, geo, o), params: { ...PARAMS, ...(o.params || {}) }, mirrors: [`https://m${byte}.example`], region: o.region });
  const near1 = await reg('가까운 치킨', at(0.3, 0.4)); // 0.5km
  const pizza = await reg('조금 먼 피자', at(-1.5, 2), { cuisine: '피자', payLink: 'https://pg.example/pay', params: { payments: 6, firstPrepaidOnly: true } }); // 2.5km
  const far = await reg('먼 국밥', at(8, 0), { cuisine: '국밥' }); // 8km
  const noLoc = await reg('위치 안 적은 분식', null); // 지역 칸 0
  const twin = await reg('가까운 치킨', at(-0.5, -0.6)); // 같은 상호 0.78km(사칭일 수도, 키 잃고 다시 등록한 진짜일 수도)
  const closed = await reg('쉬는 카페', at(0.2, 0)); // 영업 중지
  const liar = await reg('엉뚱한 좌표 떡볶이', geoField(35.1796, 129.0756), { region: regionOf(songdo.lat, songdo.lng) }); // 칸은 송도(가운데 2.1km), 좌표는 부산
  const bundler = await zeroBundlerClient({ client: pub, url: info.bundler });
  await sendCalls(bundler, closed.owner, [{ to: info.registry, data: encodeFunctionData({ abi: registryAbi, functionName: 'setActive', args: [BigInt(closed.storeId), false] }) }], { paymaster: gasFundPaymaster(info.gasFund, closed.storeId) });
  const s = (await pub.readContract({ address: info.registry, abi: registryAbi, functionName: 'getStore', args: [BigInt(noLoc.storeId)] }));
  assert.equal(Number(s[2]), 0, '위치 없으면 지역 칸 0');

  const rpcs = ['http://127.0.0.1:9', info.rpc]; // 첫 RPC는 죽어 있다(다음 RPC로 넘어간다)
  const list = await findNearby({ rpcs, registry: info.registry, ...songdo, radiusKm: 3 });
  const names = list.map((x) => `${x.name}#${x.storeId}`);
  assert.deepEqual(list.map((x) => x.storeId).sort((a, b) => a - b), [near1.storeId, pizza.storeId, twin.storeId, liar.storeId].sort((a, b) => a - b), names.join(', '));
  assert.deepEqual(list.map((x) => x.storeId), [near1.storeId, twin.storeId, liar.storeId, pizza.storeId], `가까운 순: ${names.join(', ')}`);
  assert.ok(!list.some((x) => [far.storeId, noLoc.storeId, closed.storeId].includes(x.storeId)), '먼 가게·위치 없는 가게·영업 중지 가게는 빠진다');
  const g = (id) => list.find((x) => x.storeId === id);
  assert.ok(Math.abs(g(near1.storeId).distanceKm - 0.5) < 0.05 && Math.abs(g(pizza.storeId).distanceKm - 2.5) < 0.05, names.join(', '));
  assert.equal(g(near1.storeId).sameNameNearby, true);
  assert.equal(g(twin.storeId).sameNameNearby, true);
  assert.equal(g(pizza.storeId).sameNameNearby, false);
  assert.equal(g(liar.storeId).approx, true, '칸 밖 좌표는 칸 가운데로 보고 대략 표시');
  assert.equal(g(near1.storeId).approx, false);
  assert.deepEqual(g(near1.storeId).payments, ['매장 결제']);
  assert.deepEqual(g(pizza.storeId).payments, ['매장 결제', '카드 선결제']);
  assert.equal(g(pizza.storeId).firstPrepaidOnly, true);
  assert.equal(g(near1.storeId).page, `https://m${0x61}.example/s/${near1.storeId}/`);
  assert.equal(g(near1.storeId).cuisine, '치킨');
  assert.equal((await findNearby({ rpcs: [info.rpc], registry: info.registry, ...songdo, radiusKm: 1 })).length, 2, '반경 1km: 가까운 치킨 둘');
  assert.equal((await findNearby({ rpcs: [info.rpc], registry: info.registry, lat: 35.1796, lng: 129.0756 })).length, 0, '부산: 칸이 송도라 안 나온다');
  log(`근처 목록(송도, 3km): ${list.map((x) => `${x.name} ${x.distanceKm}km${x.approx ? '(대략)' : ''}${x.sameNameNearby ? '(같은 상호)' : ''}`).join(', ')}. 8km·위치 없음·영업 중지는 뺌`);

  // 한 칸에 가게가 많으면 나눠 읽는다, 묶음 요청을 거부하는 RPC면 하나씩 보낸다
  let batches = 0;
  let singles = 0;
  const noBatch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body)) { batches++; return new Response('batch not allowed', { status: 400 }); }
    singles++;
    return fetch(url, init);
  };
  const paged = await findNearby({ rpcs: [info.rpc], registry: info.registry, ...songdo, perCell: 1, fetchFn: noBatch });
  assert.deepEqual(paged.map((x) => x.storeId), list.map((x) => x.storeId));
  assert.ok(batches > 0 && singles > 0);
  await assert.rejects(ethCalls(['http://127.0.0.1:9'], info.registry, [encode.getStore(1)]), /체인을 읽지 못했습니다/);
  // 공개 RPC의 초당 한도(작업기록 3.75): 묶음 안 일부 호출에만 오류(-32007)가 와도 가게를 빼지 않고 다시 읽는다. 되돌림만 "값 없음"이다.
  let limited = 0;
  const rateLimited = async (url, init) => {
    const body = JSON.parse(init.body);
    const r = await fetch(url, init);
    if (!Array.isArray(body)) return r;
    const res = await r.json();
    return Response.json(res.map((x, k) => (k % 2 === 0 && limited++ < 6 ? { jsonrpc: '2.0', id: x.id, error: { code: -32007, message: '25/second request limit reached' } } : x)));
  };
  const flaky = await findNearby({ rpcs: [info.rpc], registry: info.registry, ...songdo, fetchFn: rateLimited });
  assert.deepEqual(flaky.map((x) => x.storeId), list.map((x) => x.storeId), '한도 오류가 섞여도 같은 목록');
  assert.ok(limited >= 6);
  const [ok1, missing] = await ethCalls([info.rpc], info.registry, [encode.getStore(near1.storeId), encode.getStore(999)], { pause: 10 });
  assert.ok(ok1 && missing === null, '없는 가게(되돌림)만 값 없음');
  await assert.rejects(ethCalls([info.rpc], info.registry, [encode.getStore(1)], { pause: 10, fetchFn: async () => Response.json([{ jsonrpc: '2.0', id: 0, error: { code: -32007, message: 'limit' } }]) }), /체인을 읽지 못했습니다\(limit\)/, '끝내 한도 오류면 빼지 않고 오류');
  log('칸 나눠 읽기, 묶음 요청 거부 RPC에서 하나씩, 한도 오류는 다시 읽기(가게를 빼지 않음), 되돌림만 값 없음, 끝내 실패하면 오류');

  // 손님 지침에 동봉한 near.mjs(작업기록 3.73): 정품 레지스트리가 박힌 단독 파일. 명령을 실행할 수 있는 AI가 그대로 돌린다.
  const files = guideFiles({ keyword: '시험', skillName: 'near-test', tagline: '시험', chainId: 31337, registry: info.registry, network: 'local', rpcs: [info.rpc] });
  const script = files['skill/near-test/near.mjs'];
  assert.ok(!/^import /m.test(script), '동봉 스크립트는 다른 파일을 불러오지 않는다');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'near-'));
  fs.writeFileSync(path.join(dir, 'near.mjs'), script);
  const run = (...a) => execFileSync(process.execPath, [path.join(dir, 'near.mjs'), ...a], { cwd: dir, encoding: 'utf8' });
  const out = run(String(songdo.lat), String(songdo.lng));
  assert.match(out, /반경 3km 안 4곳/);
  assert.match(out, /가까운 치킨 · 치킨 · 0\.5km/);
  const js = JSON.parse(run(String(songdo.lat), String(songdo.lng), '1', '--json'));
  assert.deepEqual(js.map((x) => x.storeId), [near1.storeId, twin.storeId]);
  assert.match(JSON.parse(run(String(songdo.lat), String(songdo.lng), '9', '--json')).length + '', /^4$/, '반경은 최대 4km로 자른다');
  assert.throws(() => execFileSync(process.execPath, [path.join(dir, 'near.mjs'), 'x'], { stdio: 'pipe' }), /사용법|status 2/);
  fs.rmSync(dir, { recursive: true, force: true });
  log('손님 지침 동봉 near.mjs: 단독 실행(다른 파일 없이), 반경·JSON 출력, 최대 반경 4km');

  const text = formatNearby(list);
  assert.match(text, /확인되지 않은 가게/);
  assert.match(text, /같은 상호가 근처에 둘 이상/);
  console.log(text.split('\n').map((l) => `    ${l}`).join('\n'));
} finally {
  stop();
}
console.log('\n근처 가게 통과');
