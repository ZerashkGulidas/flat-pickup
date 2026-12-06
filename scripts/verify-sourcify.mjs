// 배포한 컨트랙트의 소스를 Sourcify(sourcify.dev, 키 없음)에 올려 검증한다. 누구나 "체인 위 코드 = 공개 소스"를
// 확인할 수 있게 하는 단계다(명세 8.2, 작업기록 3.91). Basescan은 API 키가 있어야 해서 쓰지 않는다.
//
//   NODE_USE_ENV_PROXY=1 node scripts/verify-sourcify.mjs deployments/(파일).json          # 검증 올리기
//   NODE_USE_ENV_PROXY=1 node scripts/verify-sourcify.mjs deployments/(파일).json --check  # 결과만 보기
//
// 대상: 배포 파일의 registry·escrow·factory·vault와, 팩토리가 생성자에서 만든 계정 구현(factory.implementation()).
// 소스는 forge 산출물(contracts/out)의 메타데이터가 가리키는 파일을 그대로 보낸다. 보내기 전에 파일 해시가
// 메타데이터와 같은지 보고, 다르면(소스를 고친 뒤 다시 빌드하지 않음) 멈춘다. 체인 코드와 산출물이 다르면
// Sourcify가 불일치로 돌려준다. 배포 파일에 txs(생성 거래 해시)가 있으면 함께 보내 생성 코드까지 맞춰 본다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, toBytes, getAddress } from 'viem';
import { ROOT } from '../lib/common.mjs';

export const SOURCIFY = process.env.ZO_SOURCIFY || 'https://sourcify.dev/server';
const RPC = { 84532: 'https://sepolia.base.org', 8453: 'https://mainnet.base.org' };
const CONTRACTS = path.join(ROOT, 'contracts');

/** 배포 파일 칸 → 컨트랙트 이름. gasFund는 vault와 같은 주소면 건너뛴다(옛 이름). */
const TARGETS = [
  ['registry', 'StoreRegistry'],
  ['escrow', 'OrderEscrow'],
  ['factory', 'ZeroAccountFactory'],
  ['vault', 'StoreVault'],
];

/** forge 산출물의 메타데이터와, 그 메타데이터가 가리키는 소스 파일들(해시 확인 포함). */
export function sourcesFor(name) {
  const file = path.join(CONTRACTS, 'out', `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`산출물 없음: ${path.relative(ROOT, file)} (npm run build:contracts)`);
  const metadata = JSON.parse(JSON.parse(fs.readFileSync(file, 'utf8')).rawMetadata);
  const sources = {};
  for (const [p, info] of Object.entries(metadata.sources)) {
    const text = fs.readFileSync(path.resolve(CONTRACTS, p), 'utf8');
    if (keccak256(toBytes(text)) !== info.keccak256) {
      throw new Error(`${p}: 소스가 빌드 뒤에 바뀌었다(npm run build:contracts 뒤 다시, 배포한 코드와 같은 소스인지 확인)`);
    }
    sources[p] = text;
  }
  return { metadata, sources };
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 본문이 JSON이 아님 */ }
  return { status: res.status, json, text };
}

/** Sourcify에 기록된 일치 정도. match: 'exact_match'(메타데이터까지) | 'match'(코드만) | null(없음). */
export async function lookup(chainId, address) {
  const r = await api('GET', `${SOURCIFY}/v2/contract/${chainId}/${address}`);
  if (r.status === 404) return { match: null };
  if (r.status !== 200 || !r.json) throw new Error(`Sourcify 조회 실패 ${r.status}: ${r.text.slice(0, 200)}`);
  return { match: r.json.match, creationMatch: r.json.creationMatch, runtimeMatch: r.json.runtimeMatch };
}

/** 한 컨트랙트를 검증 요청하고 끝날 때까지 기다린다. */
export async function verifyOne({ chainId, address, name, txHash, timeoutMs = 180_000 }) {
  const { metadata, sources } = sourcesFor(name);
  const body = { sources, metadata };
  if (txHash) body.creationTransactionHash = txHash.toLowerCase();
  const r = await api('POST', `${SOURCIFY}/v2/verify/metadata/${chainId}/${address}`, body);
  if (r.status === 409) return { ...(await lookup(chainId, address)), note: '이미 검증됨' };
  if (r.status !== 202 || !r.json?.verificationId) throw new Error(`검증 요청 실패 ${r.status}: ${r.text.slice(0, 300)}`);
  const id = r.json.verificationId;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, 3000));
    const j = await api('GET', `${SOURCIFY}/v2/verify/${id}`);
    if (j.status !== 200 || !j.json) continue;
    if (!j.json.isJobCompleted) continue;
    if (j.json.error) throw new Error(`${j.json.error.customCode}: ${j.json.error.message}`);
    const c = j.json.contract || {};
    return { match: c.match, creationMatch: c.creationMatch, runtimeMatch: c.runtimeMatch, job: id };
  }
  throw new Error(`검증 작업 ${id}가 ${timeoutMs / 1000}초 안에 끝나지 않았다`);
}

/** 배포 파일 하나의 대상 목록(주소·이름·생성 거래). 계정 구현 주소는 체인에서 읽는다. */
export async function targetsOf(dep, rpc) {
  const list = [];
  for (const [key, name] of TARGETS) {
    if (dep[key]) list.push({ key, name, address: getAddress(dep[key]), txHash: dep.txs?.[key] });
  }
  if (dep.factory) {
    const pub = createPublicClient({ transport: http(rpc || process.env.ZO_RPC || RPC[dep.chainId]) });
    const impl = await pub.readContract({
      address: getAddress(dep.factory),
      abi: [{ type: 'function', name: 'implementation', inputs: [], outputs: [{ type: 'address' }], stateMutability: 'view' }],
      functionName: 'implementation',
    });
    list.push({ key: 'implementation', name: 'ZeroAccount', address: getAddress(impl) });
  }
  return list;
}

export const repoUrl = (chainId, address) => `${SOURCIFY}/v2/contract/${chainId}/${address}`;

/** 배포 파일의 모든 대상을 검증한다(이미 exact_match면 건너뜀). 실패가 있으면 false. */
export async function verifyDeployment(dep, { check = false, rpc, log = console.log } = {}) {
  if (!RPC[dep.chainId] && !rpc && !process.env.ZO_RPC) throw new Error(`chainId ${dep.chainId}: Sourcify 검증 대상 네트워크가 아니다`);
  let ok = true;
  for (const t of await targetsOf(dep, rpc)) {
    const label = `${t.key.padEnd(14)} ${t.name.padEnd(18)} ${t.address}`;
    try {
      const before = await lookup(dep.chainId, t.address);
      let res = before;
      if (!check && before.match !== 'exact_match') res = await verifyOne({ chainId: dep.chainId, address: t.address, name: t.name, txHash: t.txHash });
      if (!res.match) ok = false;
      const detail = res.match ? `${res.match} (생성 ${res.creationMatch ?? '-'}, 실행 ${res.runtimeMatch ?? '-'})` : '검증 안 됨';
      log(`${label}  ${detail}${res.note ? ` ${res.note}` : ''}${!check && before.match === 'exact_match' ? ' (이미 검증됨)' : ''}`);
    } catch (e) {
      ok = false;
      log(`${label}  실패: ${e.message}`);
    }
  }
  log(`확인: ${repoUrl(dep.chainId, '(주소)')}`);
  return ok;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('쓰는 법: NODE_USE_ENV_PROXY=1 node scripts/verify-sourcify.mjs deployments/(파일).json [--check]');
    process.exit(2);
  }
  const dep = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const ok = await verifyDeployment(dep, { check: args.includes('--check') });
  process.exit(ok ? 0 : 1);
}
