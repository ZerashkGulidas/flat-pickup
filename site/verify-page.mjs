// 가게 미러의 주문 페이지가 가게가 체인에 약속한 버전(pageHash)과 같은지 본다(명세 2.7·8.2, 작업기록 3.52).
// 사용: node site/verify-page.mjs https://(가게 미러) [가게번호] [--build (이름 묶음 폴더)] [--registry 0x…] [--rpc URL] [--chain 체인ID]
//   - 미러의 /page-build.json 목록에 적힌 파일을 모두 받아 SHA-256을 다시 계산한다(미러가 적은 값은 믿지 않는다).
//   - 체인은 미러가 아니라 이 저장소의 정품 배포로 읽는다(작업기록 3.98): 이름 묶음의 site.config.json(registryDeployment)
//     → deployments/(이름).json의 체인·레지스트리, 공개 RPC(core/near.mjs DEFAULT_RPCS). RPC의 eth_chainId도 확인한다.
//     미러의 /mirror.json이 정품 배포와 다르면(레지스트리·에스크로·팩토리 등) 알리고 불일치로 끝낸다.
//     로컬 시험 미러(localhost, 127.0.0.1)는 미러 설정의 체인을 쓴다. --registry·--rpc·--chain으로 직접 줄 수 있다.
//     다른 이름 묶음의 미러(리허설판 등)는 ZO_BRAND_DIR=brands/… 또는 --build로 묶음을 고른다.
//   - 가게번호를 빼면 미러 설정의 가게번호, 그것도 없으면 체인의 "이 미러 주소를 처음 적은 가게"(storeByMirror)를 쓴다.
//   - --build: 이 저장소에서 같은 이름 묶음으로 직접 빌드해 나온 해시와도 대조한다(재현 가능한 빌드). 정품 배포도 이 묶음에서 읽는다.
// 종료 코드: 0 일치, 1 불일치, 2 가게가 약속하지 않음 또는 확인 못 함.
// 이 클라우드 환경에서는 NODE_USE_ENV_PROXY=1을 붙인다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, fallback } from 'viem';
import { recomputePageBuild, pageVersionText } from '../core/page-build.mjs';
import { registryAbi } from '../core/abi.mjs';
import { mirrorKey } from '../core/order.mjs';
import { DEFAULT_RPCS } from '../core/near.mjs';
import { readBrandJson, CODE_ROOT } from '../lib/brand.mjs';

const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(u);
const SAME_FIELDS = ['chainId', 'registry', 'escrow', 'factory', 'gasFund', 'entryPoint'];

/** 이름 묶음(dir, 없으면 ZO_BRAND_DIR·code/site)이 가리키는 정품 배포. */
export function genuineDeployment(dir) {
  const { registryDeployment } = readBrandJson('site.config.json', dir);
  if (!registryDeployment) throw new Error('이름 묶음의 site.config.json에 registryDeployment가 없습니다');
  return JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'deployments', `${registryDeployment}.json`), 'utf8'));
}

export async function verifyPage(mirror, { storeId, registry, rpc, chainId, build, brandDir } = {}) {
  const base = mirror.replace(/\/$/, '');
  const get = async (p) => { const r = await fetch(base + p, { cache: 'no-store' }); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r; };
  const config = await (await get('/mirror.json')).json();
  // 기준: 직접 준 값 > 정품 배포(로컬 시험 미러가 아니면) > 미러 설정
  const genuine = isLocal(base) ? null : genuineDeployment(brandDir ?? build);
  const expected = { ...(genuine ? Object.fromEntries(SAME_FIELDS.filter((k) => genuine[k] != null).map((k) => [k, genuine[k]])) : {}), ...(registry ? { registry } : {}), ...(chainId != null ? { chainId: Number(chainId) } : {}) };
  const reg = expected.registry || config.registry;
  const wantChain = Number(expected.chainId ?? config.chainId);
  const configDiff = Object.entries(expected)
    .filter(([k, v]) => config[k] != null && String(config[k]).toLowerCase() !== String(v).toLowerCase())
    .map(([k, v]) => `${k}: 미러 ${config[k]} · 기준 ${v}`);
  const rpcs = rpc ? [rpc] : genuine && DEFAULT_RPCS[wantChain] ? DEFAULT_RPCS[wantChain] : config.rpcs;
  const pub = createPublicClient({ transport: fallback(rpcs.map((u) => http(u, { retryCount: 1 }))) });
  const gotChain = await pub.getChainId();
  if (gotChain !== wantChain) throw new Error(`RPC의 체인(${gotChain})이 기준 체인(${wantChain})과 다릅니다`);
  let id = Number(storeId ?? config.storeId ?? config.stores?.[0]);
  if (!(Number.isInteger(id) && id > 0)) {
    const key = mirrorKey(base);
    id = key ? Number(await pub.readContract({ address: reg, abi: registryAbi, functionName: 'storeByMirror', args: [key] })) : 0;
  }
  if (!(Number.isInteger(id) && id > 0)) throw new Error('가게번호를 알 수 없습니다. 미러 설정에도 없고 체인에 이 미러 주소를 적은 가게도 없습니다. 가게번호를 직접 주세요.');
  const { hash, declared, bad } = await recomputePageBuild(async (p) => (await get(p)).json(), async (p) => (await get(p)).arrayBuffer());
  const [current, pending, pendingAt, since] = await pub.readContract({ address: reg, abi: registryAbi, functionName: 'pageHashOf', args: [BigInt(id)] });
  const block = await pub.getBlock();
  const chain = { current: /^0x0{64}$/.test(current) ? null : current, pending: Number(pendingAt) ? pending : null, pendingAt: Number(pendingAt), since: Number(since) };
  const v = pageVersionText(chain, bad.length ? null : hash, Number(block.timestamp));
  let local = null;
  if (build) {
    process.env.ZO_BRAND_DIR = build;
    const { buildApp } = await import('../scripts/build-app.mjs');
    const { loadBrand } = await import('../lib/brand.mjs');
    const out = await buildApp({ quiet: true, brand: loadBrand(build) });
    local = JSON.parse(fs.readFileSync(path.join(out, 'page-build.json'), 'utf8')).hash;
  }
  return { mirror: base, storeId: id, registry: reg, chainId: wantChain, rpcs, genuine: Boolean(genuine), configDiff, files: Object.keys(declared.files || {}).length, bad, declaredHash: declared.hash, computed: hash, chain, local, verdict: v };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const build = opt('--build');
  const registry = opt('--registry');
  const rpc = opt('--rpc');
  const chainId = opt('--chain');
  const [mirror, storeId] = args;
  if (!mirror) { console.error('사용: node site/verify-page.mjs https://(가게 미러) [가게번호] [--build 이름묶음폴더] [--registry 0x…] [--rpc URL] [--chain 체인ID]'); process.exit(2); }
  const r = await verifyPage(mirror, { storeId, registry, rpc, chainId, build });
  console.log(`미러 ${r.mirror} · 가게 ${r.storeId} · 체인 ${r.chainId} 레지스트리 ${r.registry}${r.genuine ? '(이 저장소의 정품 배포)' : ''}`);
  if (r.configDiff.length) console.log(`미러 설정(mirror.json)이 기준 배포와 다름: ${r.configDiff.join(' / ')}`);
  console.log(`파일 ${r.files}개를 받아 다시 계산: ${r.computed}${r.bad.length ? ` (목록과 다른 파일: ${r.bad.join(', ')})` : ''}`);
  console.log(`체인 약속: ${r.chain.current || '없음'}${r.chain.pending ? `, 바뀔 예정 ${r.chain.pending}` : ''}`);
  if (r.local) console.log(`이 저장소에서 다시 빌드: ${r.local} ${r.local === r.computed ? '(같음)' : '(다름: 다른 커밋·잠금 파일·이름 묶음일 수 있다)'}`);
  console.log(`판정: ${r.verdict.text}`);
  const failed = r.verdict.ok === false || r.bad.length || r.configDiff.length;
  process.exit(failed ? 1 : r.verdict.ok === true ? 0 : 2);
}
