// MVP 배포(관리자 키 없음). 배포한 계정은 배포 뒤 아무 권한이 없다(작업기록 3.24 결정 8).
//
//   ZO_NETWORK=base-sepolia ZO_RPC=https://... ZO_DEPLOYER_KEY=0x... node scripts/deploy.mjs [--dry-run]
//
// - EntryPoint v0.8이 정식 주소에 있어야 한다(Base·Base Sepolia에는 있다고 알려져 있음, 배포 전에 확인한다).
// - 배포 값(상·하한, 가게 금고 한도, 신규 주문 마감일)은 예시값이다. 바꾸려면 아래 NETWORKS를 고친다.
// - 공용 가스 기금은 없다(작업기록 3.69). 가게마다 등록할 때 자기 금고(StoreVault)에 넣는다. 배포 계정은 금고 스테이크만 건다.
// - 키는 환경 변수로만 받는다. 파일에 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, parseEther, parseGwei, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia, foundry } from 'viem/chains';
import { ENTRY_POINT } from '../core/account.mjs';
import { MVP_BOUNDS, loadMvpArtifacts, deployAccountAndVault } from './mvp-local.mjs';
import { ROOT } from '../lib/common.mjs';

const NETWORKS = {
  // 시험넷 값은 파우셋으로 받기 쉬운 양에 맞췄다. 주문 1건 가스비가 0.00001 ETH 안팎이다(3.32 실측, 추정).
  // storeDailyBudget은 가게 금고 하나가 하루에 대납하는 상한(괴롭힘으로 금고가 하루에 비는 것을 막는다). 번들러가 더 큰 스테이크를 요구하면 누구나 addStake로 더한다.
  'base-sepolia': { chain: baseSepolia, stake: '0.002', unstakeDelay: 86400, newOrderDays: 365,
    limits: { perAccountDaily: 20, storeDailyBudget: parseEther('0.005'), maxCostPerOp: parseEther('0.003'), maxFeePerGas: parseGwei('2'), maxCalls: 6 } },
  base: { chain: base, stake: '0.01', unstakeDelay: 86400, newOrderDays: 270,
    limits: { perAccountDaily: 20, storeDailyBudget: parseEther('0.005'), maxCostPerOp: parseEther('0.003'), maxFeePerGas: parseGwei('2'), maxCalls: 6 } },
  local: { chain: foundry, stake: '0.1', unstakeDelay: 86400, newOrderDays: 365,
    limits: { perAccountDaily: 20, storeDailyBudget: parseEther('1'), maxCostPerOp: parseEther('0.05'), maxFeePerGas: parseGwei('50'), maxCalls: 6 } },
};

const name = process.env.ZO_NETWORK;
const net = NETWORKS[name];
const dry = process.argv.includes('--dry-run');
if (!net) throw new Error(`ZO_NETWORK를 ${Object.keys(NETWORKS).join(' | ')} 중 하나로 정하세요`);
// 스테이크는 ZO_STAKE(ETH)로 바꿀 수 있다. 받은 시험넷 ETH가 적을 때 쓴다.
if (process.env.ZO_STAKE) net.stake = process.env.ZO_STAKE;
const rpc = process.env.ZO_RPC || (name === 'local' ? 'http://127.0.0.1:8645' : null);
if (!rpc) throw new Error('ZO_RPC(체인 RPC 주소)가 필요합니다');
const pub = createPublicClient({ chain: net.chain, transport: http(rpc) });
if ((await pub.getChainId()) !== net.chain.id) throw new Error('RPC의 체인 번호가 네트워크와 다릅니다');
if (!(await pub.getCode({ address: ENTRY_POINT }))) throw new Error(`EntryPoint v0.8(${ENTRY_POINT})이 이 체인에 없습니다`);

const deadline = BigInt(Math.floor(Date.now() / 1000) + net.newOrderDays * 86400);
console.log(`네트워크 ${name}(${net.chain.id}) · 신규 주문 마감 ${new Date(Number(deadline) * 1000).toISOString().slice(0, 10)} · 가게 금고 스테이크 ${net.stake} ETH(영구 잠금), 공용 충전 없음`);
console.log('가게 금고 한도:', Object.fromEntries(Object.entries(net.limits).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])));
if (dry) process.exit(0);

const key = process.env.ZO_DEPLOYER_KEY;
if (!key) throw new Error('ZO_DEPLOYER_KEY(배포 계정 개인키)가 필요합니다');
const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: net.chain, transport: http(rpc) });
console.log('배포 계정', wallet.account.address, '잔액', formatEther(await pub.getBalance({ address: wallet.account.address })), 'ETH');
const art = loadMvpArtifacts();
const deploy = async (label, a, args) => {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const addr = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  console.log(`  ${label} ${addr}`);
  return addr;
};
const registry = await deploy('StoreRegistry', art.StoreRegistry, [MVP_BOUNDS]);
const escrow = await deploy('OrderEscrow', art.OrderEscrow, [registry, {
  token: '0x0000000000000000000000000000000000000000', execDeposit: 0n, perOrderCap: 0n, balanceCap: 0n,
  newOrderDeadline: deadline, newStoreK: 0, newStoreOrderCap: 0n, newStoreMaxOpen: 0,
}]);
const { factory, vault } = await deployAccountAndVault({ pub, deployer: wallet.account.address, deploy, art, entryPoint: ENTRY_POINT, registry, escrow, limits: net.limits });
const h = await wallet.writeContract({ address: vault, abi: art.StoreVault.abi, functionName: 'addStake', args: [net.unstakeDelay], value: parseEther(net.stake) });
await pub.waitForTransactionReceipt({ hash: h });

// gasFund 칸에는 가게 금고(페이마스터) 주소를 적는다(미러 설정의 이름을 그대로 쓴다).
const out = { network: name, chainId: net.chain.id, entryPoint: ENTRY_POINT, registry, escrow, factory, gasFund: vault, vault, newOrderDeadline: Number(deadline), stakeEth: net.stake, deployer: wallet.account.address, deployedAt: new Date().toISOString() };
const dir = path.join(ROOT, 'deployments');
fs.mkdirSync(dir, { recursive: true });
// 배포 기록 이름: 기본은 네트워크 이름. 같은 네트워크에 따로 띄우는 한 벌(리허설판 등)은 ZO_DEPLOY_NAME으로 이름을 준다(작업기록 3.52).
const file = process.env.ZO_DEPLOY_NAME || name;
fs.writeFileSync(path.join(dir, `${file}.json`), JSON.stringify(out, null, 2) + '\n');
console.log(`\n배포 완료 → deployments/${file}.json. 가게 미러의 mirror.json에는 이 주소와 공개 RPC·번들러 목록을 넣는다(mirror/README.md).`);
