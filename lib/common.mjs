// 시연 공용 모듈: 배포 정보, 체인 읽기, 주문 내용 정규화·해시·암호화, 금액 계산, 비교 규칙.
// 금액은 모두 이 코드가 계산한다. AI는 계산하지 않는다(구현 명세 2.3, 멘토 조언).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, hexToBytes, bytesToHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import _sodium from 'libsodium-wrappers';

// 주문 규칙은 브라우저와 함께 쓰는 core/order.mjs에 있다. 시연 코드는 여기서 그대로 가져다 쓴다.
export * from '../core/order.mjs';
import { cleanChainMenu } from '../core/order.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEPLOY_FILE = path.join(ROOT, '.deploy.json');
export const WALLET_FILE = path.join(ROOT, '.wallet.json');

// anvil 기본 계정(공개된 시험용 키). 시연 전용이다.
export const KEYS = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  store: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  customer: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  thirdParty: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
};
export const ROLE_NAMES = { store: '가게', customer: '손님', thirdParty: '제3자(정산 호출자)' };



let artifacts;
export function loadArtifacts() {
  if (!artifacts) artifacts = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'contracts.json'), 'utf8'));
  return artifacts;
}

export function loadDeploy() {
  if (!fs.existsSync(DEPLOY_FILE)) throw new Error('시연 체인이 떠 있지 않습니다. 먼저 `npm run demo`를 실행하세요.');
  return JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
}

export function clients(rpcUrl) {
  const pub = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
  const wallet = (key) => createWalletClient({ account: privateKeyToAccount(key), chain: foundry, transport: http(rpcUrl) });
  return { pub, wallet };
}

export function addressOf(key) {
  return privateKeyToAccount(key).address;
}

// ---------- 체인 읽기 ----------

export function contracts(dep) {
  const a = loadArtifacts();
  return {
    registry: { address: dep.registry, abi: a.StoreRegistry.abi },
    escrow: { address: dep.escrow, abi: a.OrderEscrow.abi },
    token: { address: dep.token, abi: a.DemoToken.abi },
  };
}

export async function readStore(pub, dep, storeId) {
  const c = contracts(dep);
  const [owner, menuVersion, region, active, encPubKey, params] = await pub.readContract({
    ...c.registry, functionName: 'getStore', args: [BigInt(storeId)],
  });
  const body = await pub.readContract({ ...c.registry, functionName: 'menuBody', args: [BigInt(storeId)] });
  const menu = cleanChainMenu(JSON.parse(Buffer.from(hexToBytes(body)).toString('utf8'))); // 모양 고치기(작업기록 3.98)
  const prices = {};
  const optPrices = {};
  const soldOut = {};
  for (const it of menu.items) {
    prices[it.id] = Number(await pub.readContract({ ...c.registry, functionName: 'priceOf', args: [BigInt(storeId), it.id] }));
    soldOut[it.id] = await pub.readContract({ ...c.registry, functionName: 'soldOut', args: [BigInt(storeId), it.id] });
  }
  for (const g of menu.optGroups || []) {
    for (const o of g.opts) {
      optPrices[o.id] = Number(await pub.readContract({ ...c.registry, functionName: 'optPriceOf', args: [BigInt(storeId), o.id] }));
    }
  }
  return { storeId: Number(storeId), owner, menuVersion: Number(menuVersion), region, active, encPubKey, params, menu, prices, optPrices, soldOut };
}

export async function readOrder(pub, dep, orderId) {
  const c = contracts(dep);
  const o = await pub.readContract({ ...c.escrow, functionName: 'getOrder', args: [BigInt(orderId)] });
  const d = await pub.readContract({ ...c.escrow, functionName: 'deadlines', args: [BigInt(orderId)] });
  return { ...o, deadlines: { accept: d[0], freeCancel: d[1], ready: d[2], noShow: d[3], dispute: d[4] } };
}

export async function chainNow(pub) {
  const b = await pub.getBlock();
  return Number(b.timestamp);
}

// ---------- 주문 내용 ----------

// ---------- 암호화(가게 X25519 공개키로 봉인, 명세 2.3) ----------

export async function sodium() {
  await _sodium.ready;
  return _sodium;
}

export async function seal(bytesHex, storePubKeyHex) {
  const s = await sodium();
  return bytesToHex(s.crypto_box_seal(hexToBytes(bytesHex), hexToBytes(storePubKeyHex)));
}

export async function unseal(sealedHex, pubHex, secHex) {
  const s = await sodium();
  return bytesToHex(s.crypto_box_seal_open(hexToBytes(sealedHex), hexToBytes(pubHex), hexToBytes(secHex)));
}


export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, v) {
  fs.writeFileSync(file, JSON.stringify(v, null, 2));
}
