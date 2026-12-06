// MVP 배포(관리자 키 없음). 배포한 계정은 배포 뒤 아무 권한이 없다(작업기록 3.24 결정 8).
//
//   ZO_NETWORK=base-sepolia ZO_RPC=https://... ZO_DEPLOYER_KEY=0x... node scripts/deploy.mjs [--dry-run]
//
// - EntryPoint v0.8이 정식 주소에 있어야 한다(Base·Base Sepolia에는 있다고 알려져 있음, 배포 전에 확인한다).
// - 배포 값(상·하한, 가게 금고 한도, 신규 주문 마감일)은 예시값이다. 바꾸려면 아래 NETWORKS를 고친다.
// - 공용 가스 기금은 없다(작업기록 3.69). 가게마다 등록할 때 자기 금고(StoreVault)에 넣는다. 배포 계정은 금고 스테이크만 건다.
// - 키는 환경 변수로만 받는다. 파일에 쓰지 않는다.
// - 배포가 끝나면 소스를 Sourcify에 검증해 올린다(키 없음, 작업기록 3.91). 생성 거래 해시는 배포 기록의 txs에 남긴다.
//   검증만 다시 하려면 `NODE_USE_ENV_PROXY=1 node scripts/verify-sourcify.mjs deployments/(파일).json`. 건너뛰려면 ZO_NO_VERIFY=1.
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, parseEther, parseGwei, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia, foundry } from 'viem/chains';
import { ENTRY_POINT, VAULT_PRIORITY_CAP } from '../core/account.mjs';
import { MVP_BOUNDS, loadMvpArtifacts, deployAccountAndVault } from './mvp-local.mjs';
import { sourcesFor, verifyDeployment } from './verify-sourcify.mjs';
import { ROOT } from '../lib/common.mjs';

const NETWORKS = {
  // 시험넷 값은 파우셋으로 받기 쉬운 양에 맞췄다. 주문 1건 가스비가 0.00001 ETH 안팎이다(3.32 실측, 추정).
  // storeDailyBudget은 가게 금고 하나가 하루에 대납하는 상한(괴롭힘으로 금고가 하루에 비는 것을 막는다). 번들러가 더 큰 스테이크를 요구하면 누구나 addStake로 더한다.
  // orderKeyDaily는 가게 주인 계정의 주문 처리 키 작업 하루 횟수(주문 하나에 3번, 300이면 하루 100건). storeReserve는 하루 대납액 가운데
  // 손님 작업이 쓰지 못하는 가게의 주문 처리 몫이다(가짜 손님이 하루 몫을 다 써도 들어온 주문은 처리한다). 모두 예시값이다(작업기록 3.92).
  // maxPriorityFeePerGas·maxPreVerificationGas는 스스로 번들러가 되어 가스비를 부풀리는 것을 막는 상한이다(작업기록 3.98).
  // 2026-12-06 시험넷 실제 주문(Candide)은 우선 수수료 0.002 gwei, preVerificationGas 약 5.4만이었고, Pimlico 표준 우선 수수료는 Base 0.0017 gwei였다.
  // 상한은 그 25배·9배쯤이다. L1 자료 비용이 크게 오르면 번들러가 더 큰 preVerificationGas를 요구해 대납이 그동안 멈출 수 있다.
  // 우선 수수료 상한은 손님·가게 화면이 보내기 전에 자르는 값(core/account.mjs VAULT_PRIORITY_CAP)과 같아야 한다.
  'base-sepolia': { chain: baseSepolia, stake: '0.002', unstakeDelay: 86400, newOrderDays: 365,
    limits: { perAccountDaily: 20, orderKeyDaily: 300, storeDailyBudget: parseEther('0.005'), storeReserve: parseEther('0.002'), maxCostPerOp: parseEther('0.003'), maxFeePerGas: parseGwei('2'), maxPriorityFeePerGas: VAULT_PRIORITY_CAP[baseSepolia.id], maxPreVerificationGas: 500_000, maxCalls: 6 } },
  base: { chain: base, stake: '0.01', unstakeDelay: 86400, newOrderDays: 270,
    limits: { perAccountDaily: 20, orderKeyDaily: 300, storeDailyBudget: parseEther('0.005'), storeReserve: parseEther('0.002'), maxCostPerOp: parseEther('0.003'), maxFeePerGas: parseGwei('2'), maxPriorityFeePerGas: VAULT_PRIORITY_CAP[base.id], maxPreVerificationGas: 500_000, maxCalls: 6 } },
  local: { chain: foundry, stake: '0.1', unstakeDelay: 86400, newOrderDays: 365,
    limits: { perAccountDaily: 20, orderKeyDaily: 300, storeDailyBudget: parseEther('1'), storeReserve: parseEther('0.2'), maxCostPerOp: parseEther('0.05'), maxFeePerGas: parseGwei('50'), maxPriorityFeePerGas: parseGwei('50'), maxPreVerificationGas: 2_000_000, maxCalls: 6 } },
};

const name = process.env.ZO_NETWORK;
const net = NETWORKS[name];
const dry = process.argv.includes('--dry-run');
if (!net) throw new Error(`ZO_NETWORK를 ${Object.keys(NETWORKS).join(' | ')} 중 하나로 정하세요`);
// 스테이크는 ZO_STAKE(ETH)로 바꿀 수 있다. 받은 시험넷 ETH가 적을 때 쓴다.
if (process.env.ZO_STAKE) net.stake = process.env.ZO_STAKE;
// 손님에게 불리한 변경의 대기 시간(초). 본판은 MVP_BOUNDS의 7일. 리허설판은 ZO_UNFAVORABLE_DELAY=0으로 배포한다(2026-12-03 사용자 결정, 작업기록 3.89)
const bounds = { ...MVP_BOUNDS };
if (process.env.ZO_UNFAVORABLE_DELAY !== undefined) {
  const d = Number(process.env.ZO_UNFAVORABLE_DELAY);
  if (!Number.isInteger(d) || d < 0 || d > 30 * 86400) throw new Error('ZO_UNFAVORABLE_DELAY는 0~2592000(초) 정수입니다');
  bounds.unfavorableDelay = d;
}
const rpc = process.env.ZO_RPC || (name === 'local' ? 'http://127.0.0.1:8645' : null);
if (!rpc) throw new Error('ZO_RPC(체인 RPC 주소)가 필요합니다');
const pub = createPublicClient({ chain: net.chain, transport: http(rpc) });
if ((await pub.getChainId()) !== net.chain.id) throw new Error('RPC의 체인 번호가 네트워크와 다릅니다');
if (!(await pub.getCode({ address: ENTRY_POINT }))) throw new Error(`EntryPoint v0.8(${ENTRY_POINT})이 이 체인에 없습니다`);

const deadline = BigInt(Math.floor(Date.now() / 1000) + net.newOrderDays * 86400);
console.log(`네트워크 ${name}(${net.chain.id}) · 신규 주문 마감 ${new Date(Number(deadline) * 1000).toISOString().slice(0, 10)} · 가게 금고 스테이크 ${net.stake} ETH(영구 잠금), 공용 충전 없음`);
console.log(`손님에게 불리한 변경 대기: ${bounds.unfavorableDelay}초`);
console.log('가게 금고 한도:', Object.fromEntries(Object.entries(net.limits).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])));
// 배포할 산출물이 지금 소스로 빌드된 것인지 먼저 본다. 다르면 배포한 코드를 공개 소스로 검증할 수 없다.
const verify = name !== 'local' && !process.env.ZO_NO_VERIFY;
if (verify) for (const c of ['StoreRegistry', 'OrderEscrow', 'ZeroAccountFactory', 'StoreVault', 'ZeroAccount']) sourcesFor(c);
if (dry) process.exit(0);

const key = process.env.ZO_DEPLOYER_KEY;
if (!key) throw new Error('ZO_DEPLOYER_KEY(배포 계정 개인키)가 필요합니다');
const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: net.chain, transport: http(rpc) });
console.log('배포 계정', wallet.account.address, '잔액', formatEther(await pub.getBalance({ address: wallet.account.address })), 'ETH');
const art = loadMvpArtifacts();
const txs = {};
const TX_KEY = { StoreRegistry: 'registry', OrderEscrow: 'escrow', ZeroAccountFactory: 'factory', StoreVault: 'vault' };
const deploy = async (label, a, args) => {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const addr = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  txs[TX_KEY[label] || label] = hash;
  console.log(`  ${label} ${addr}`);
  return addr;
};
const registry = await deploy('StoreRegistry', art.StoreRegistry, [bounds]);
const escrow = await deploy('OrderEscrow', art.OrderEscrow, [registry, {
  token: '0x0000000000000000000000000000000000000000', execDeposit: 0n, perOrderCap: 0n, balanceCap: 0n,
  newOrderDeadline: deadline, newStoreK: 0, newStoreOrderCap: 0n, newStoreMaxOpen: 0,
}]);
const { factory, vault } = await deployAccountAndVault({ pub, deployer: wallet.account.address, deploy, art, entryPoint: ENTRY_POINT, registry, escrow, limits: net.limits });
const h = await wallet.writeContract({ address: vault, abi: art.StoreVault.abi, functionName: 'addStake', args: [net.unstakeDelay], value: parseEther(net.stake) });
await pub.waitForTransactionReceipt({ hash: h });

// gasFund 칸에는 가게 금고(페이마스터) 주소를 적는다(미러 설정의 이름을 그대로 쓴다).
const out = { network: name, chainId: net.chain.id, entryPoint: ENTRY_POINT, registry, escrow, factory, gasFund: vault, vault, newOrderDeadline: Number(deadline), unfavorableDelay: bounds.unfavorableDelay, stakeEth: net.stake, deployer: wallet.account.address, deployedAt: new Date().toISOString(), txs };
const dir = path.join(ROOT, 'deployments');
fs.mkdirSync(dir, { recursive: true });
// 배포 기록 이름: 기본은 네트워크 이름. 같은 네트워크에 따로 띄우는 한 벌(리허설판 등)은 ZO_DEPLOY_NAME으로 이름을 준다(작업기록 3.52).
const file = process.env.ZO_DEPLOY_NAME || name;
fs.writeFileSync(path.join(dir, `${file}.json`), JSON.stringify(out, null, 2) + '\n');
console.log(`\n배포 완료 → deployments/${file}.json. 가게 미러의 mirror.json에는 이 주소와 공개 RPC·번들러 목록을 넣는다(mirror/README.md).`);
if (verify) {
  // Sourcify가 새 블록을 읽기까지 조금 걸릴 수 있다. 실패해도 배포는 끝난 것이므로 다시 검증만 하면 된다.
  console.log('\nSourcify 소스 검증:');
  const ok = await verifyDeployment(out, { rpc }).catch((e) => (console.log(`  실패: ${e.message}`), false));
  if (!ok) console.log(`검증이 끝나지 않았다. 다시: NODE_USE_ENV_PROXY=1 node scripts/verify-sourcify.mjs deployments/${file}.json`);
}
