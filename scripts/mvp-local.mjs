// MVP 로컬 환경: 로컬 체인(anvil) + EntryPoint v0.8(정식 주소) + 프로토콜 컨트랙트(토큰 꺼짐) + 가스 기금 + 번들러(alto).
// 실제 배포(Base)와 같은 주소·같은 흐름으로 시험하려는 것이다. 시연(npm run demo)과 별개다.
//
// 번들러(alto)는 설치 크기가 커서(약 380MB) 기본 의존성에 넣지 않았다. 처음 한 번:
//   npm install --prefix .tools --ignore-scripts @pimlico/alto@0.0.21
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url'; // Windows 경로(드라이브 문자·한글 폴더)도 맞게 바꾼다
import { createRequire } from 'node:module';
import { createPublicClient, createWalletClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { ENTRY_POINT } from '../core/account.mjs';
import { ROOT } from '../lib/common.mjs';

const require = createRequire(import.meta.url);
export const LOCAL_FILE = path.join(ROOT, '.mvp-local.json');

// anvil 기본 계정(공개된 시험용 키)
const DEPLOYER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ALTO_UTILITY = '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97'; // #8
const ALTO_EXECUTOR = '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6'; // #9

// 실제 배포 값의 예시(명세 2.6·2.7). 숫자는 예시값이다.
export const MVP_BOUNDS = {
  acceptWindowMin: 60, acceptWindowMax: 30 * 60, prepTimeMax: 3 * 3600,
  readyGraceMin: 10 * 60, readyGraceMax: 120 * 60, pickupWindowMin: 30 * 60, pickupWindowMax: 6 * 3600,
  disputeWindowMin: 10 * 60, disputeWindowMax: 24 * 3600, cookFeeBpsMax: 3000, noShowFeeBpsMax: 5000, bondBpsMin: 1000, bondBpsMax: 10000,
  maxDaysAheadMax: 7, unfavorableDelay: 7 * 24 * 3600,
};
// 로컬 가스 기금 한도(예시값). Base 배포 값은 가스 가격을 보고 다시 정한다.
export const LOCAL_LIMITS = {
  perAccountDaily: 20, dailyBudget: parseEther('1'), maxCostPerOp: parseEther('0.05'), maxFeePerGas: 50_000_000_000n, maxCalls: 6,
};

function forgeArtifact(file, name) {
  const p = path.join(ROOT, 'contracts', 'out', file, `${name}.json`);
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object };
}

export function loadMvpArtifacts() {
  return {
    StoreRegistry: forgeArtifact('StoreRegistry.sol', 'StoreRegistry'),
    OrderEscrow: forgeArtifact('OrderEscrow.sol', 'OrderEscrow'),
    ZeroAccountFactory: forgeArtifact('ZeroAccountFactory.sol', 'ZeroAccountFactory'),
    GasFund: forgeArtifact('GasFund.sol', 'GasFund'),
  };
}

function aaArtifact(name) {
  const j = require(`@account-abstraction/contracts/artifacts/${name}.json`);
  return { abi: j.abi, bytecode: j.bytecode };
}

function altoBin() {
  const p = process.env.ALTO_BIN || path.join(ROOT, '.tools', 'node_modules', '@pimlico', 'alto', 'esm', 'cli', 'alto.js');
  if (!fs.existsSync(p)) {
    throw new Error('번들러(alto)가 없습니다. code 폴더에서 한 번 실행하세요:\n  npm install --prefix .tools --ignore-scripts @pimlico/alto@0.0.21');
  }
  return p;
}

async function waitFor(fn, what) {
  for (let i = 0; i < 150; i++) {
    try { return await fn(); } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error(`${what}에 연결하지 못했습니다`);
}

/** EntryPoint v0.8을 정식 주소에 놓는다. 정식 배포와 바이트코드가 달라도 주소·동작이 같게 한다(로컬 전용). */
async function placeEntryPoint(pub, rpc, dep) {
  const testRpc = (method, params) => pub.request({ method, params });
  // 1) 정식 주소에서 SenderCreator를 만들어 entryPoint 불변값이 정식 주소를 가리키게 한다
  await testRpc('anvil_setBalance', [ENTRY_POINT, '0xde0b6b3a7640000']);
  await testRpc('anvil_impersonateAccount', [ENTRY_POINT]);
  const sc = aaArtifact('SenderCreator');
  const impersonated = createWalletClient({ account: ENTRY_POINT, chain: foundry, transport: http(rpc) });
  // 정식 EntryPoint는 생성자에서 SenderCreator를 만든다(계약의 첫 CREATE는 nonce 1).
  // 번들러(alto)의 시뮬레이션은 그 정식 주소 CREATE(EntryPoint, 1)를 쓰므로, nonce 0을 한 번 쓰고 nonce 1로 만든다.
  let h = await impersonated.sendTransaction({ to: ENTRY_POINT, value: 0n });
  await pub.waitForTransactionReceipt({ hash: h });
  h = await impersonated.deployContract({ abi: sc.abi, bytecode: sc.bytecode });
  const goodCreator = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;
  await testRpc('anvil_stopImpersonatingAccount', [ENTRY_POINT]);
  // 2) EntryPoint를 아무 주소에 배포하고, 그 코드를 정식 주소로 옮긴다
  const ep = aaArtifact('EntryPoint');
  h = await dep.deployContract({ abi: ep.abi, bytecode: ep.bytecode });
  const tmp = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;
  const tmpCreator = await pub.readContract({ address: tmp, abi: [{ type: 'function', name: 'senderCreator', inputs: [], outputs: [{ type: 'address' }], stateMutability: 'view' }], functionName: 'senderCreator' });
  await testRpc('anvil_setCode', [ENTRY_POINT, await pub.getCode({ address: tmp })]);
  // 3) EntryPoint 코드가 가리키는 SenderCreator 자리에 정식 주소를 믿는 SenderCreator 코드를 넣는다
  await testRpc('anvil_setCode', [tmpCreator, await pub.getCode({ address: goodCreator })]);
}

export async function startLocal({ rpcPort = 8645, bundlerPort = 4337, quiet = false, newOrderDeadline } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  say('컨트랙트 빌드…');
  const b = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'forge.mjs'), 'build'], { stdio: quiet ? 'ignore' : 'inherit' });
  if (b.status !== 0) throw new Error('forge build 실패');
  const art = loadMvpArtifacts();

  say('로컬 체인 시작…');
  const rpc = `http://127.0.0.1:${rpcPort}`;
  const anvilBin = path.join(ROOT, 'node_modules', '@foundry-rs', 'anvil', 'bin.mjs');
  // 가스 가격은 Base와 비슷하게 낮게 둔다(기본 수수료 0.01 gwei). anvil 기본값(1 gwei에서 오르내림)은 가스 기금 상한에 걸린다.
  const anvil = spawn(process.execPath, [anvilBin, '--port', String(rpcPort), '--silent', '--base-fee', '10000000', '--timestamp', String(Math.floor(Date.now() / 1000))], { stdio: 'ignore' });
  const pub = createPublicClient({ chain: foundry, transport: http(rpc) });
  await waitFor(() => pub.getChainId(), '로컬 체인');

  say('EntryPoint·프로토콜 컨트랙트·가스 기금 배포…');
  const dep = createWalletClient({ account: privateKeyToAccount(DEPLOYER), chain: foundry, transport: http(rpc) });
  const deploy = async (a, args) => {
    const hash = await dep.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  };
  await placeEntryPoint(pub, rpc, dep);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const registry = await deploy(art.StoreRegistry, [MVP_BOUNDS]);
  const escrow = await deploy(art.OrderEscrow, [registry, {
    token: '0x0000000000000000000000000000000000000000', execDeposit: 0n, perOrderCap: 0n, balanceCap: 0n,
    newOrderDeadline: newOrderDeadline ?? now + 365n * 86400n, newStoreK: 0, newStoreOrderCap: 0n, newStoreMaxOpen: 0,
  }]);
  const factory = await deploy(art.ZeroAccountFactory, [ENTRY_POINT, registry, escrow]);
  const codeHash = await pub.readContract({ address: factory, abi: art.ZeroAccountFactory.abi, functionName: 'cloneCodeHash' });
  const gasFund = await deploy(art.GasFund, [ENTRY_POINT, factory, codeHash, registry, escrow, LOCAL_LIMITS]);
  const gf = { address: gasFund, abi: art.GasFund.abi };
  let h = await dep.writeContract({ ...gf, functionName: 'fund', value: parseEther('5') });
  await pub.waitForTransactionReceipt({ hash: h });
  h = await dep.writeContract({ ...gf, functionName: 'addStake', args: [86400], value: parseEther('1') });
  await pub.waitForTransactionReceipt({ hash: h });

  say('번들러(alto) 시작…');
  const bundlerUrl = `http://127.0.0.1:${bundlerPort}`;
  const alto = spawn(process.execPath, [altoBin(),
    '--rpc-url', rpc, '--entrypoints', ENTRY_POINT,
    '--executor-private-keys', ALTO_EXECUTOR, '--utility-private-key', ALTO_UTILITY,
    '--safe-mode', 'false', // anvil은 ERC-7562 추적(JS tracer)을 지원하지 않는다. 규칙 검사는 공개 번들러 시험으로 미룬다
    '--port', String(bundlerPort), '--enable-cors', 'true', '--log-level', process.env.ZO_ALTO_LOG || 'warn',
    '--min-entity-stake', '1', '--min-entity-unstake-delay', '1',
  ], { stdio: quiet && !process.env.ZO_ALTO_LOG ? 'ignore' : ['ignore', 'inherit', 'inherit'] });
  await waitFor(async () => {
    const r = await fetch(bundlerUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] }) });
    const j = await r.json();
    if (!j.result) throw new Error('not ready');
    return j.result;
  }, '번들러');

  const info = { chainId: foundry.id, rpc, bundler: bundlerUrl, entryPoint: ENTRY_POINT, registry, escrow, factory, gasFund };
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(info, null, 2));
  say('준비 완료:', info);
  const stop = () => { alto.kill(); anvil.kill(); try { fs.unlinkSync(LOCAL_FILE); } catch {} };
  return { info, art, pub, stop };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const { stop } = await startLocal();
  console.log('Ctrl+C로 끝냅니다.');
  process.on('SIGINT', () => { stop(); process.exit(0); });
}
