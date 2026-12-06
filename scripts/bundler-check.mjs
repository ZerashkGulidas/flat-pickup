// 공개 번들러 확인(작업기록 3.94). 후보를 core/bundlers.mjs에 넣기 전, 그리고 배포 뒤에 쓴다.
//
//   NODE_USE_ENV_PROXY=1 node scripts/bundler-check.mjs probe [체인ID] [주소…]
//     체인 번호, EntryPoint v0.8을 받는지, 가스 가격 조회(pimlico_getUserOperationGasPrice)를 묻는다. 주소를 안 주면 목록 전부.
//   NODE_USE_ENV_PROXY=1 node scripts/bundler-check.mjs order deployments/(파일).json (가게번호) [주소…]
//     번들러마다 새 가짜 손님 계정(생성 포함)으로 그 가게에 매장 결제 주문 한 건을 넣는다. 가스는 그 가게 금고가 낸다(금고에 돈이 있어야 한다).
//     실제 가게에 쓰지 않는다. 리허설 가짜 가게(근처 가게 세트)처럼 주문을 처리하지 않는 가게에 쓴다. 주문은 접수 기한이 지나면 끝난다.
//   NODE_USE_ENV_PROXY=1 node scripts/bundler-check.mjs fallback deployments/(파일).json (가게번호) 주소1 주소2 …
//     같은 주문 한 건을 손님 화면과 같은 방식(core/account.mjs sendViaBundlers)으로 목록 순서대로 보낸다. 앞에 없는 주소를 넣어 대체를 본다.
import fs from 'node:fs';
import path from 'node:path';
import { encodeFunctionData, keccak256, formatEther } from 'viem';
import { escrowAbi } from '../core/abi.mjs';
import { ENTRY_POINT, toZeroAccount, sendCalls, sendViaBundlers, gasFundPaymaster, zeroBundlerClient } from '../core/account.mjs';
import { fakePasskey } from '../core/test-passkey.mjs';
import { makeReader } from '../core/chain.mjs';
import { DEFAULT_RPCS } from '../core/near.mjs';
import { publicBundlers } from '../core/bundlers.mjs';

async function rpc(url, method, params = []) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status} ${text.slice(0, 120)}`); }
  if (j.error) throw new Error(`${j.error.code ?? ''} ${j.error.message ?? ''}`.trim());
  return j.result;
}

/** 번들러 하나의 기본 확인. ok: 체인이 맞고 v0.8을 받는다. */
export async function probe(url, chainId) {
  const out = { url };
  try {
    out.chainId = Number(await rpc(url, 'eth_chainId'));
    const eps = (await rpc(url, 'eth_supportedEntryPoints')).map((a) => a.toLowerCase());
    out.v08 = eps.includes(ENTRY_POINT.toLowerCase());
    out.entryPoints = eps.length;
    out.gasPrice = await rpc(url, 'pimlico_getUserOperationGasPrice').then(() => true, () => false);
    out.ok = out.chainId === Number(chainId) && out.v08;
  } catch (e) {
    out.ok = false;
    out.error = String(e?.cause?.code || e?.message || e).slice(0, 200);
  }
  return out;
}

/** 가짜 손님 계정과 매장 결제 주문 호출(그 가게 금고가 가스를 냄). */
async function fakeOrder({ dep, reader, storeId }) {
  const st = await reader.readStore(storeId);
  const cust = await toZeroAccount({ client: reader.pub, owner: fakePasskey(), factory: dep.factory, entryPointAddress: dep.entryPoint });
  const calls = [{ to: dep.escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: 'placeOrder', args: [{
    storeId: BigInt(storeId), payment: 2, fulfil: 0, foodAmount: 0n, orderHash: keccak256('0x01'), codeHash: keccak256('0x02'),
    menuVersion: st.menuVersion, pickupAt: 0n, sealedContent: '0x01',
  }] }) }];
  return { cust, calls, paymaster: gasFundPaymaster(dep.vault || dep.gasFund, storeId) };
}

function result(url, reader, receipt, t, extra = {}) {
  if (!receipt.success) throw new Error('주문이 체인에서 실패');
  return {
    url, ok: true, orderId: reader.orderIdFromLogs(receipt), gas: Number(receipt.actualGasUsed),
    cost: formatEther(receipt.actualGasCost), sec: (Date.now() - t) / 1000, tx: receipt.receipt.transactionHash, ...extra,
  };
}

/** 번들러 하나로 가짜 손님 주문 한 건. */
export async function orderVia(url, { dep, reader, storeId }) {
  const { cust, calls, paymaster } = await fakeOrder({ dep, reader, storeId });
  const bundler = await zeroBundlerClient({ client: reader.pub, url });
  const t = Date.now();
  try {
    const { receipt } = await sendCalls(bundler, cust, calls, { paymaster });
    return result(url, reader, receipt, t);
  } catch (e) {
    return { url, ok: false, sec: (Date.now() - t) / 1000, error: String(e?.shortMessage || e?.message || e).slice(0, 400) };
  }
}

/** 번들러 목록으로 가짜 손님 주문 한 건(손님 화면과 같은 대체, 서명 횟수를 센다). */
export async function orderViaList(urls, { dep, reader, storeId }) {
  const { cust, calls, paymaster } = await fakeOrder({ dep, reader, storeId });
  let signs = 0;
  const sign = cust.signUserOperation.bind(cust);
  cust.signUserOperation = (op) => { signs++; return sign(op); };
  const bundlers = await Promise.all(urls.map(async (url) => ({ url, client: await zeroBundlerClient({ client: reader.pub, url, retryCount: 1, retryDelay: 1_000 }) })));
  const t = Date.now();
  try {
    const r = await sendViaBundlers(bundlers, cust, async (b) => ({ prepared: await b.prepareUserOperation({ account: cust, calls, paymaster }) }));
    return result(r.bundler, reader, r.receipt, t, { signs });
  } catch (e) {
    return { url: urls.join(','), ok: false, signs, sec: (Date.now() - t) / 1000, error: String(e?.shortMessage || e?.message || e).slice(0, 400) };
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'probe') {
    const chainId = Number(rest[0] || 84532);
    const urls = rest.slice(1).length ? rest.slice(1) : publicBundlers(chainId);
    let bad = 0;
    for (const url of urls) {
      const r = await probe(url, chainId);
      if (!r.ok) bad++;
      console.log(r.ok
        ? `통과 ${url}  체인 ${r.chainId}, EntryPoint v0.8 받음(모두 ${r.entryPoints}), 가스 가격 조회 ${r.gasPrice ? '있음' : '없음(체인 추정값 사용)'}`
        : `실패 ${url}  ${r.error || `체인 ${r.chainId}, v0.8 ${r.v08 ? '받음' : '안 받음'}`}`);
    }
    process.exitCode = bad ? 1 : 0;
    return;
  }
  if (cmd === 'order') {
    const [file, sid, ...urls] = rest;
    if (!file || !sid) throw new Error('쓰는 법: node scripts/bundler-check.mjs order deployments/(파일).json (가게번호) [주소…]');
    const dep = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    const reader = makeReader({ chainId: dep.chainId, rpcs: DEFAULT_RPCS[dep.chainId], registry: dep.registry, escrow: dep.escrow, gasFund: dep.vault || dep.gasFund });
    const storeId = Number(sid);
    const before = await reader.vaultOf?.(storeId).catch(() => null);
    if (before != null) console.log(`가게 ${storeId} 금고: ${formatEther(before)} ETH`);
    let bad = 0;
    for (const url of urls.length ? urls : publicBundlers(dep.chainId)) {
      const r = await orderVia(url, { dep, reader, storeId });
      if (!r.ok) bad++;
      console.log(r.ok
        ? `받음 ${url}  주문 ${r.orderId}(새 손님 계정 생성 포함), 가스 ${r.gas.toLocaleString()}, 금고에서 ${r.cost} ETH, ${r.sec.toFixed(1)}초, tx ${r.tx}`
        : `실패 ${url}  ${r.sec.toFixed(1)}초, ${r.error}`);
    }
    process.exitCode = bad ? 1 : 0;
    return;
  }
  if (cmd === 'fallback') {
    const [file, sid, ...urls] = rest;
    if (!file || !sid || urls.length < 2) throw new Error('쓰는 법: node scripts/bundler-check.mjs fallback deployments/(파일).json (가게번호) 주소1 주소2 …');
    const dep = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    const reader = makeReader({ chainId: dep.chainId, rpcs: DEFAULT_RPCS[dep.chainId], registry: dep.registry, escrow: dep.escrow, gasFund: dep.vault || dep.gasFund });
    const r = await orderViaList(urls, { dep, reader, storeId: Number(sid) });
    console.log(r.ok
      ? `받음 ${r.url}  주문 ${r.orderId}, 서명 ${r.signs}번, 가스 ${r.gas.toLocaleString()}, 금고에서 ${r.cost} ETH, ${r.sec.toFixed(1)}초, tx ${r.tx}`
      : `실패  서명 ${r.signs}번, ${r.sec.toFixed(1)}초, ${r.error}`);
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  console.error('명령: probe [체인ID] [주소…] | order deployments/(파일).json (가게번호) [주소…] | fallback deployments/(파일).json (가게번호) 주소1 주소2 …');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) await main();
