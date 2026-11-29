// 가게 미러의 주문 페이지가 가게가 체인에 약속한 버전(pageHash)과 같은지 본다(명세 2.7·8.2, 작업기록 3.52).
// 사용: node site/verify-page.mjs https://(가게 미러) [가게번호] [--build (이름 묶음 폴더)]
//   - 미러의 /page-build.json 목록에 적힌 파일을 모두 받아 SHA-256을 다시 계산한다(미러가 적은 값은 믿지 않는다).
//   - 미러의 /mirror.json에 적힌 레지스트리·RPC로 체인의 pageHashOf(가게번호)를 읽어 대조한다.
//     레지스트리가 정품인지는 이 도구가 아니라 손님 지침의 정품 레지스트리와 대조한다(--registry로 직접 줄 수 있다).
//   - --build: 이 저장소에서 같은 이름 묶음으로 직접 빌드해 나온 해시와도 대조한다(재현 가능한 빌드).
// 종료 코드: 0 일치, 1 불일치, 2 가게가 약속하지 않음 또는 확인 못 함.
// 이 클라우드 환경에서는 NODE_USE_ENV_PROXY=1을 붙인다.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';
import { recomputePageBuild, pageVersionText } from '../core/page-build.mjs';
import { registryAbi } from '../core/abi.mjs';

export async function verifyPage(mirror, { storeId, registry, rpc, build } = {}) {
  const base = mirror.replace(/\/$/, '');
  const get = async (p) => { const r = await fetch(base + p, { cache: 'no-store' }); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r; };
  const config = await (await get('/mirror.json')).json();
  const id = Number(storeId ?? config.storeId ?? config.stores?.[0]);
  const reg = registry || config.registry;
  const { hash, declared, bad } = await recomputePageBuild(async (p) => (await get(p)).json(), async (p) => (await get(p)).arrayBuffer());
  const pub = createPublicClient({ transport: http(rpc || config.rpcs[0]) });
  const [current, pending, pendingAt, since] = await pub.readContract({ address: reg, abi: registryAbi, functionName: 'pageHashOf', args: [BigInt(id)] });
  const block = await pub.getBlock();
  const chain = { current: /^0x0{64}$/.test(current) ? null : current, pending: Number(pendingAt) ? pending : null, pendingAt: Number(pendingAt), since: Number(since) };
  const v = pageVersionText(chain, bad.length ? null : hash, Number(block.timestamp));
  let local = null;
  if (build) {
    process.env.ZO_BRAND_DIR = build;
    const { buildApp } = await import('../scripts/build-app.mjs');
    const { loadBrand } = await import('../lib/brand.mjs');
    const fs = await import('node:fs');
    const out = await buildApp({ quiet: true, brand: loadBrand(build) });
    local = JSON.parse(fs.readFileSync(path.join(out, 'page-build.json'), 'utf8')).hash;
  }
  return { mirror: base, storeId: id, registry: reg, chainId: config.chainId, files: Object.keys(declared.files || {}).length, bad, declaredHash: declared.hash, computed: hash, chain, local, verdict: v };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const build = opt('--build');
  const registry = opt('--registry');
  const rpc = opt('--rpc');
  const [mirror, storeId] = args;
  if (!mirror) { console.error('사용: node site/verify-page.mjs https://(가게 미러) [가게번호] [--build 이름묶음폴더] [--registry 0x…] [--rpc URL]'); process.exit(2); }
  const r = await verifyPage(mirror, { storeId, registry, rpc, build });
  console.log(`미러 ${r.mirror} · 가게 ${r.storeId} · 체인 ${r.chainId} 레지스트리 ${r.registry}`);
  console.log(`파일 ${r.files}개를 받아 다시 계산: ${r.computed}${r.bad.length ? ` (목록과 다른 파일: ${r.bad.join(', ')})` : ''}`);
  console.log(`체인 약속: ${r.chain.current || '없음'}${r.chain.pending ? `, 바뀔 예정 ${r.chain.pending}` : ''}`);
  if (r.local) console.log(`이 저장소에서 다시 빌드: ${r.local} ${r.local === r.computed ? '(같음)' : '(다름: 다른 커밋·잠금 파일·이름 묶음일 수 있다)'}`);
  console.log(`판정: ${r.verdict.text}`);
  process.exit(r.verdict.ok === true && !r.bad.length ? 0 : r.verdict.ok === false || r.bad.length ? 1 : 2);
}
