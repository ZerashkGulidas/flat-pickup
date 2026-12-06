// 근처 가게 찾기(작업기록 3.73). 운영자 없이 손님 쪽에서 돈다: 체인의 공개 기록을 읽어 손님 기기 안에서 가까운 가게만 거른다.
// - 서버·인덱서가 없다. 손님 위치는 이 코드가 도는 기기 밖으로 나가지 않는다(RPC에는 격자 번호와 가게번호만 간다).
// - 가게는 등록 때 지역 칸(StoreRegistry의 region, 바꾸는 함수 없음)에 약 5km 격자 번호를 적고, 메뉴 본문 seller.geo에 좌표를 적는다.
//   손님은 자기 칸과 둘레 8칸의 가게번호를 storesByRegion으로 읽고, 좌표로 거리를 재 반경 안만 남긴다.
// - 목록은 "확인되지 않은 가게"의 목록이다. 누구나 아무 위치로 등록할 수 있어 진짜 가게라는 보장이 없다.
//   주문 판정은 손님 지침의 근거(앵커) 규칙을 그대로 따른다(근거 없으면 매장 결제만 경고와 함께, 같은 이름이 둘 이상이면 링크 없음).
//
// 의존성이 없다(fetch·TextDecoder만). 브라우저, Node 18+, 손님 지침에 동봉한 스크립트가 같은 코드를 쓴다.
// 가게 이름(브랜드)을 적지 않는다(명세 7.6).

/** 지역 칸의 격자 표시. 위쪽 비트가 01이면 아래 25비트가 geohash 5자리(약 4.9km × 3.9km, 위도 37도 기준)다. 0은 "위치 안 적음". */
export const GEO5_TAG = 0x40000000;
const BITS = 25;
const B32 = '0123456789bcdefghjkmnpqrstuvwxyz';

const validLatLng = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;

/** 좌표 → 지역 칸 번호(uint32). geohash와 같은 비트 순서(경도부터 번갈아). */
export function regionOf(lat, lng) {
  if (!validLatLng(lat, lng)) throw new Error('위도·경도 범위가 아닙니다');
  let [la0, la1, lo0, lo1] = [-90, 90, -180, 180];
  let v = 0;
  for (let i = 0; i < BITS; i++) {
    if (i % 2 === 0) { const m = (lo0 + lo1) / 2; if (lng >= m) { v = v * 2 + 1; lo0 = m; } else { v *= 2; lo1 = m; } }
    else { const m = (la0 + la1) / 2; if (lat >= m) { v = v * 2 + 1; la0 = m; } else { v *= 2; la1 = m; } }
  }
  return (GEO5_TAG | v) >>> 0;
}

export const isGeoRegion = (region) => ((Number(region) >>> 0) & 0xc0000000) === GEO5_TAG;

/** 지역 칸 번호 → 칸의 경계 { lat: [남, 북], lng: [서, 동] }. 격자 칸이 아니면 null. */
export function cellBounds(region) {
  if (!isGeoRegion(region)) return null;
  const v = (Number(region) >>> 0) & ((1 << BITS) - 1);
  let [la0, la1, lo0, lo1] = [-90, 90, -180, 180];
  for (let i = 0; i < BITS; i++) {
    const bit = (v >>> (BITS - 1 - i)) & 1;
    if (i % 2 === 0) { const m = (lo0 + lo1) / 2; if (bit) lo0 = m; else lo1 = m; }
    else { const m = (la0 + la1) / 2; if (bit) la0 = m; else la1 = m; }
  }
  return { lat: [la0, la1], lng: [lo0, lo1] };
}

/** 격자 칸의 geohash 글자(사람이 보는 용도). */
export function geohashOf(region) {
  const v = (Number(region) >>> 0) & ((1 << BITS) - 1);
  let s = '';
  for (let i = 4; i >= 0; i--) s += B32[(v >>> (i * 5)) & 31];
  return s;
}

/** 이 좌표의 칸과 둘레 8칸(겹치면 한 번만). 남·북극 근처는 위도를 자른다. */
export function nearCells(lat, lng) {
  const b = cellBounds(regionOf(lat, lng));
  const dLat = b.lat[1] - b.lat[0];
  const dLng = b.lng[1] - b.lng[0];
  const cLat = (b.lat[0] + b.lat[1]) / 2;
  const cLng = (b.lng[0] + b.lng[1]) / 2;
  const out = new Set();
  for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) {
    const la = Math.max(-90, Math.min(90, cLat + i * dLat));
    let lo = cLng + j * dLng;
    if (lo >= 180) lo -= 360;
    if (lo < -180) lo += 360;
    out.add(regionOf(la, lo));
  }
  return [...out];
}

/** 두 좌표 사이 거리(km, 구면). */
export function distanceKm(a, b) {
  const R = 6371.0088;
  const r = (d) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 가게가 메뉴 본문에 적는 좌표(seller.geo). 소수 5자리(약 1m)로 자른다. */
export function geoField(lat, lng) {
  if (!validLatLng(lat, lng)) throw new Error('위도·경도 범위가 아닙니다');
  const r5 = (x) => Math.round(x * 1e5) / 1e5;
  return { lat: r5(lat), lng: r5(lng) };
}

/** "37.39, 126.64" 같은 글(지도 앱에서 복사한 좌표)을 읽는다. 못 읽으면 null. */
export function parseLatLng(text) {
  const m = String(text || '').match(/(?<![\d.])(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)(?![\d.])/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return validLatLng(lat, lng) ? { lat, lng } : null;
}

// ---------- 체인 읽기(eth_call, 의존성 없는 최소 ABI) ----------

/** 체인별 공개 RPC(손님 기기에서 바로 부른다). 미러 설정의 rpcs가 있으면 그것을 쓴다. */
export const DEFAULT_RPCS = {
  84532: ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'],
  8453: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
};

// 함수 선택자(keccak256 앞 4바이트). scripts/mvp-near.mjs가 레지스트리 ABI와 같은지 확인한다.
export const SEL = {
  storesByRegion: '0xe7e2f40c', // storesByRegion(uint32,uint256,uint256)
  getStore: '0xc8caa0b2', // getStore(uint64)
  menuBody: '0x85f85765', // menuBody(uint64)
  linksOf: '0x4c8187be', // linksOf(uint64)
};

const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const words = (hex) => { const h = hex.replace(/^0x/, ''); const out = []; for (let i = 0; i < h.length; i += 64) out.push(h.slice(i, i + 64)); return out; };
const wnum = (w) => BigInt('0x' + w);
const hexBytes = (h) => { const b = new Uint8Array(h.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16); return b; };

/** ABI의 동적 bytes 하나를 읽는다(머리 위치 off는 바이트). */
function readBytes(hex, off) {
  const h = hex.replace(/^0x/, '');
  const len = Number(BigInt('0x' + h.slice(off * 2, off * 2 + 64)));
  return hexBytes(h.slice(off * 2 + 64, off * 2 + 64 + len * 2));
}
const json = (bytes) => { try { return bytes.length ? JSON.parse(new TextDecoder().decode(bytes)) : null; } catch { return null; } };

export const encode = {
  storesByRegion: (region, offset, limit) => SEL.storesByRegion + word(region) + word(offset) + word(limit),
  getStore: (id) => SEL.getStore + word(id),
  menuBody: (id) => SEL.menuBody + word(id),
  linksOf: (id) => SEL.linksOf + word(id),
};

export const decode = {
  /** uint64[] */
  storesByRegion(hex) {
    const w = words(hex);
    const n = Number(wnum(w[1]));
    return w.slice(2, 2 + n).map((x) => Number(wnum(x)));
  },
  /** (address owner, uint32 menuVersion, uint32 region, bool active, bytes32 encPubKey, Params p) — 모두 고정 길이 */
  getStore(hex) {
    const w = words(hex);
    return {
      owner: '0x' + w[0].slice(24), menuVersion: Number(wnum(w[1])), region: Number(wnum(w[2])), active: wnum(w[3]) === 1n,
      // Params: acceptWindow, prepTime, readyGrace, pickupWindow, disputeWindow, cookFeeBps, noShowFeeBps, bondBps, payments, firstPrepaidOnly, maxDaysAhead, arbitrator
      prepTime: Number(wnum(w[6])), payments: Number(wnum(w[13])), firstPrepaidOnly: wnum(w[14]) === 1n, maxDaysAhead: Number(wnum(w[15])),
    };
  },
  /** bytes(머리의 첫 단어가 본문 위치) */
  menuBody: (hex) => json(readBytes(hex, Number(wnum(words(hex)[0])))),
  /** (bytes active, bytes pending, uint64 pendingAt) → 지금 적용 중인 보안 칸만 */
  linksOf(hex) {
    const w = words(hex);
    return json(readBytes(hex, Number(wnum(w[0]))));
  },
};

/**
 * JSON-RPC eth_call 여러 개를 묶어 보낸다(작업기록 3.75).
 * - 되돌림(revert)만 "값 없음"(null)이다. 그 밖의 오류(공개 RPC의 초당 요청 한도 등, 묶음 안의 일부 호출에만 오기도 한다)는
 *   잠시 쉬고 다음 RPC로 그 호출만 다시 보낸다. 끝내 못 읽으면 오류를 낸다. 가게를 조용히 빼지 않는다.
 * - RPC가 묶음 요청 자체를 거부하면(HTTP 오류, 배열이 아닌 응답) 하나씩 보낸다.
 */
export async function ethCalls(rpcs, to, datas, { fetchFn = globalThis.fetch, chunk = 10, tries = 5, pause = 1000 } = {}) {
  const out = new Array(datas.length);
  const isRevert = (e) => e && (e.code === 3 || /revert/i.test(String(e.message || '')));
  let pending = datas.map((_, i) => i);
  let single = false;
  let lastErr;
  for (let attempt = 0; attempt < tries && pending.length; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, pause * attempt));
    const rpc = rpcs[attempt % rpcs.length];
    const failed = [];
    const size = single ? 1 : chunk;
    for (let s = 0; s < pending.length; s += size) {
      const ids = pending.slice(s, s + size);
      const reqs = ids.map((i) => ({ jsonrpc: '2.0', id: i, method: 'eth_call', params: [{ to, data: datas[i] }, 'latest'] }));
      try {
        const r = await fetchFn(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(single ? reqs[0] : reqs) });
        // 요청 한도(HTTP 429)는 묶음 탓이 아니다. 하나씩 보내기로 바꾸지 않고 잠시 뒤 다시 보낸다(작업기록 3.98).
        if (r.status === 429) throw new Error('RPC 요청 한도(429)');
        const res = r.ok ? await r.json().catch(() => null) : null;
        if (!single && !Array.isArray(res)) { single = true; throw new Error(`RPC가 묶음 요청을 받지 않음(${r.status})`); }
        if (!res) throw new Error(`RPC ${r.status}`);
        const got = new Map((Array.isArray(res) ? res : [res]).map((x) => [x.id, x]));
        for (const i of ids) {
          const x = got.get(i);
          if (x && !x.error) out[i] = x.result;
          else if (x && isRevert(x.error)) out[i] = null;
          else { failed.push(i); lastErr = new Error(x?.error?.message || '빠진 응답'); }
        }
      } catch (e) { lastErr = e; failed.push(...ids); }
    }
    pending = failed;
  }
  if (pending.length) throw new Error(`체인을 읽지 못했습니다(${lastErr?.message || '연결 실패'})`);
  return out;
}

const PAY = [[4, '매장 결제'], [2, '카드 선결제']];
// 같은 상호 비교: 호환 글자(전각 등)를 맞추고(NFKC) 빈칸·보이지 않는 글자를 뺀다. 보이지 않는 글자로 같은 상호 경고를 피하지 못하게(작업기록 3.98).
export const normName = (s) => String(s || '').normalize('NFKC').replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '').toLowerCase();
// 가게가 쓴 글은 한 줄로(줄바꿈·제어 문자를 빈칸으로). 목록 글에 가짜 줄·지시를 끼워 넣지 못하게(작업기록 3.98).
const line = (s, max = 100) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

/**
 * 손님 위치 근처의 가게. { lat, lng }는 손님이 준 위치, radiusKm는 반경(기본 3km, 둘레 칸이 덮는 범위라 최대 약 4km).
 * 돌려주는 값: [{ storeId, name, branch, cuisine, addr, lat, lng, distanceKm, approx, page, payments, firstPrepaidOnly, prepMin, sameNameNearby }] 가까운 순.
 * - 영업 중(active)이 아닌 가게, 주문 페이지 주소(보안 칸 mirrors)가 없는 가게는 뺀다.
 * - 좌표가 없거나 칸에서 먼 좌표(칸 둘레 밖)는 칸 가운데로 보고 approx를 단다.
 * - sameNameNearby: 반경 안에 같은 상호가 둘 이상. 손님 지침은 이때 어느 쪽 링크도 주지 않는다.
 */
export async function findNearby({ rpcs, registry, lat, lng, radiusKm = 3, max = 30, fetchFn = globalThis.fetch, perCell = 200 }) {
  if (!validLatLng(lat, lng)) throw new Error('위도·경도 범위가 아닙니다');
  const me = { lat, lng };
  const cells = nearCells(lat, lng);
  // 칸마다 가게번호(한 칸에 많으면 나눠 읽는다)
  const ids = [];
  let pending = cells.map((c) => ({ c, off: 0 }));
  while (pending.length) {
    const res = await ethCalls(rpcs, registry, pending.map((p) => encode.storesByRegion(p.c, p.off, perCell)), { fetchFn });
    const next = [];
    res.forEach((hex, i) => {
      const got = hex ? decode.storesByRegion(hex) : [];
      for (const id of got) ids.push({ id, cell: pending[i].c });
      if (got.length === perCell) next.push({ c: pending[i].c, off: pending[i].off + perCell });
    });
    pending = next;
  }
  if (!ids.length) return [];
  const datas = ids.flatMap(({ id }) => [encode.getStore(id), encode.menuBody(id), encode.linksOf(id)]);
  const res = await ethCalls(rpcs, registry, datas, { fetchFn });
  const list = [];
  ids.forEach(({ id, cell }, i) => {
    const [g, m, l] = res.slice(i * 3, i * 3 + 3);
    if (!g || !m) return;
    const st = decode.getStore(g);
    const menu = decode.menuBody(m);
    const links = l ? decode.linksOf(l) : null;
    if (!st.active || !line(menu?.seller?.name)) return;
    const mirror = Array.isArray(links?.mirrors) ? links.mirrors[0] : null;
    let page = null;
    try { page = new URL(`/s/${id}/`, mirror).href; } catch {}
    if (!page) return;
    const b = cellBounds(cell);
    const geo = menu.seller.geo;
    const dLat = b.lat[1] - b.lat[0];
    const dLng = b.lng[1] - b.lng[0];
    const inside = geo && validLatLng(Number(geo.lat), Number(geo.lng))
      && geo.lat >= b.lat[0] - dLat && geo.lat <= b.lat[1] + dLat && geo.lng >= b.lng[0] - dLng && geo.lng <= b.lng[1] + dLng;
    const at = inside ? { lat: Number(geo.lat), lng: Number(geo.lng) } : { lat: (b.lat[0] + b.lat[1]) / 2, lng: (b.lng[0] + b.lng[1]) / 2 };
    const d = distanceKm(me, at);
    if (d > radiusKm) return;
    list.push({
      storeId: id, name: line(menu.seller.name), branch: line(menu.seller.branch), cuisine: line(menu.cuisine, 50), addr: line(menu.seller.addr, 200),
      lat: at.lat, lng: at.lng, distanceKm: Math.round(d * 100) / 100, approx: !inside, page,
      payments: PAY.filter(([bit]) => st.payments & bit).filter(([bit]) => bit !== 2 || links?.payLink).map(([, t]) => t),
      firstPrepaidOnly: st.firstPrepaidOnly, prepMin: Math.round(st.prepTime / 60),
    });
  });
  const count = new Map();
  for (const s of list) count.set(normName(s.name + s.branch), (count.get(normName(s.name + s.branch)) || 0) + 1);
  for (const s of list) s.sameNameNearby = count.get(normName(s.name + s.branch)) > 1;
  return list.sort((a, b) => a.distanceKm - b.distanceKm || a.storeId - b.storeId).slice(0, max);
}

/** 목록을 사람이 읽는 글로(손님 지침 동봉 스크립트의 출력). */
export function formatNearby(list, { radiusKm = 3 } = {}) {
  if (!list.length) return `반경 ${radiusKm}km 안에 위치를 적은 가게가 없습니다.`;
  return [
    `반경 ${radiusKm}km 안 ${list.length}곳(가까운 순). 모두 "확인되지 않은 가게"입니다: 누구나 아무 위치로 등록할 수 있습니다.`,
    ...list.map((s) => `- ${line(s.name)}${line(s.branch) ? ` ${line(s.branch)}` : ''} · ${line(s.cuisine, 50) || '업종 없음'} · ${s.distanceKm}km${s.approx ? '(대략)' : ''} · ${line(s.addr, 200) || '주소 없음'} · ${s.payments.join('/') || '결제 방식 없음'}${s.firstPrepaidOnly ? '(처음 손님은 선결제만)' : ''} · 가게번호 ${s.storeId} · ${s.page}${s.sameNameNearby ? ' · 같은 상호가 근처에 둘 이상' : ''}`),
  ].join('\n');
}

// ---------- 실행(손님 지침 동봉판, 플랫픽업) ----------
// node near.mjs 위도 경도 [반경km] [--json] [--rpc=https://다른-공개-RPC]
// 정품 레지스트리: 체인 ID 84532, 0x90a48a852cd81fd6b5e05b0d5d7e5b8d1ad1e35a. 다른 레지스트리를 넣는 옵션은 두지 않는다.
const REGISTRY = '0x90a48a852cd81fd6b5e05b0d5d7e5b8d1ad1e35a';
const CHAIN_ID = 84532;
const RPCS = null;
{
  const argv = process.argv.slice(2);
  const [lat, lng, r] = argv.filter((a) => !a.startsWith('--')).map(Number);
  const radiusKm = Number.isFinite(r) && r > 0 ? Math.min(r, 4) : 3;
  const rpcArg = argv.find((a) => a.startsWith('--rpc='));
  const rpcs = rpcArg ? rpcArg.slice(6).split(',') : RPCS || DEFAULT_RPCS[CHAIN_ID];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    console.error('사용법: node near.mjs 위도 경도 [반경km(최대 4)] [--json]');
    process.exit(2);
  }
  const list = await findNearby({ rpcs, registry: REGISTRY, lat, lng, radiusKm });
  console.log(argv.includes('--json') ? JSON.stringify(list, null, 2) : formatNearby(list, { radiusKm }));
}
