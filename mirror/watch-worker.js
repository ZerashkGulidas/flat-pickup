// 가게 감시 ②(작업기록 3.45): 예약 실행 Worker. 하루 한 번 이 가게의 대기 중인 보안 칸·암호화 키 변경을 보고, 있으면
// 지금 적용 중인 알림 칸으로 사장에게 알린다(core/alert.mjs). 가게 페이지를 아무도 열지 않는 날(휴업·휴가)에도 알림이 간다.
// Cloudflare Pages 함수는 예약 실행을 지원하지 않으므로(Cloudflare 포럼 답변, 2차) 미러와 따로 올린다. 무료 요금제는 계정당 예약 실행
// 5개까지다(Workers 한도 문서, 2차). 등록 스킬이 미러와 같은 wrangler 로그인으로 함께 올린다(기본 로그인이 모든 권한을 한 번에 받는다).
// 설정(mirror.json)과 이름(brand.json)은 빌드 때 묶는다(scripts/build-mirror.mjs가 __ZO_CONFIG__·__ZO_BRAND__로 넣는다). 상태를 저장하지 않는다.
import { makeReader } from '../core/chain.mjs';
import { alertPending } from '../core/alert.mjs';
import { mirrorStores, resolveMirrorStores } from '../core/order.mjs';

/** 이 미러가 다루는 가게마다 한 번 확인한다. 돌려주는 값: { 가게번호: 'sent' | 'already' | 'none' | ... } */
export async function watchOnce(config, { fetchFn = fetch, now = Date.now(), cache, brand, mirrorUrl } = {}) {
  const reader = makeReader(config, { batch: true }); // 가게마다 메뉴 수 × 2 + 옵션 수만큼 읽어 하위 요청 한도(50)를 넘지 않게 묶는다(작업기록 3.98)
  const out = {};
  // 설정에 가게번호가 없으면 미러 주소를 처음 적은 가게를 체인에서 찾는다(작업기록 3.62).
  const ids = mirrorStores(config).length || !mirrorUrl ? mirrorStores(config) : await resolveMirrorStores(config, reader, mirrorUrl);
  for (const id of ids) {
    try {
      const store = await reader.readStore(id);
      out[id] = await alertPending(store, { origin: store.menu.mirror, brand, fetchFn, now, cache, pushTargets: () => reader.pushTargets(id) });
    } catch (e) { out[id] = `error: ${e.shortMessage || e.message}`; }
  }
  return out;
}

/** 설정을 정한다. 빌드 때 묶은 설정에 가게번호가 있으면 그것을, 없으면 Worker 변수 MIRROR_URL(가게 미러 주소)의
 *  /mirror.json·/brand.json을 읽는다. 그래서 미리 빌드한 감시 Worker 하나를 어느 가게든 변수 하나만 넣어 쓴다(작업기록 3.53). */
export async function resolveConfig(baked, bakedBrand, env = {}, fetchFn = fetch) {
  if (mirrorStores(baked || {}).length) return { config: baked, brand: bakedBrand, mirrorUrl: null };
  const base = String(env.MIRROR_URL || '').replace(/\/$/, '');
  if (!/^https:\/\//.test(base)) throw new Error('MIRROR_URL(가게 미러 주소)이 없습니다');
  const get = async (p) => { const r = await fetchFn(base + p); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r.json(); };
  const [config, brand] = await Promise.all([get('/mirror.json'), get('/brand.json').catch(() => ({}))]);
  return { config, brand, mirrorUrl: base };
}

export default {
  async scheduled(event, env, exec) {
    // eslint-disable-next-line no-undef
    exec.waitUntil(resolveConfig(__ZO_CONFIG__, __ZO_BRAND__, env).then(({ config, brand, mirrorUrl }) => watchOnce(config, { brand, mirrorUrl })));
  },
  async fetch() {
    return new Response('가게 감시(예약 실행 전용)', { status: 404 });
  },
};
