// 체인 읽기. 브라우저·Node·Workers 공용. 서버 없이 공개 RPC 여러 곳을 차례로 쓴다(명세 5.1, 상세본 7.2).
// 설정(config)은 미러의 /mirror.json에 있다: { chainId, rpcs[], bundlers[], registry, escrow, factory, gasFund(가게 금고 페이마스터), entryPoint }
import { createPublicClient, http, fallback, defineChain, hexToBytes, decodeEventLog } from 'viem';
import { base, baseSepolia, foundry } from 'viem/chains';
import { registryAbi, escrowAbi } from './abi.mjs';
import { applyLinks, changedLinkNames, mirrorKey } from './order.mjs';
import { parsePushTarget } from './webpush.mjs';

const KNOWN = { [base.id]: base, [baseSepolia.id]: baseSepolia, [foundry.id]: foundry };
const ACCOUNT_ABI = [{ type: 'function', name: 'orderKey', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }, { type: 'bytes32' }] }];
const VAULT_ABI = [{ type: 'function', name: 'vaultOf', stateMutability: 'view', inputs: [{ type: 'uint64' }], outputs: [{ type: 'uint256' }] }];

export function chainOf(config) {
  return KNOWN[config.chainId] ?? defineChain({
    id: config.chainId, name: `chain ${config.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: config.rpcs } },
  });
}

/** batch: 같은 순간에 나가는 읽기를 JSON-RPC 묶음 하나로 보낸다. 미러 함수가 쓴다. Cloudflare Workers 무료 요금제는 요청 한 번에
 *  외부 하위 요청이 50개로 제한되는데(2차, developers.cloudflare.com/workers/platform/limits), readStore는 메뉴 수 × 2 + 옵션 수만큼 읽는다.
 *  묶음 transport는 요청마다 새로 만든다(Workers에서 요청끼리 입출력을 나누지 않게). 공개 RPC가 묶음을 받는지는 Base Sepolia에서 확인한다. */
export function makeReader(config, { batch = false } = {}) {
  const chain = chainOf(config);
  const pub = createPublicClient({ chain, transport: fallback(config.rpcs.map((u) => http(u, { retryCount: 1, batch }))) });
  const reg = { address: config.registry, abi: registryAbi };
  const esc = { address: config.escrow, abi: escrowAbi };
  const read = (c, functionName, args) => pub.readContract({ ...c, functionName, args });

  async function readStore(storeId) {
    const id = BigInt(storeId);
    const [[owner, menuVersion, region, active, encPubKey, params], body, [linksNow, linksNext, linksAt], [, encNext, encAt], [phNow, phNext, phAt, phSince], pushRmAt] = await Promise.all([
      read(reg, 'getStore', [id]), read(reg, 'menuBody', [id]), read(reg, 'linksOf', [id]), read(reg, 'encKeyOf', [id]), read(reg, 'pageHashOf', [id]),
      // 받을 곳 빼기 예정(작업기록 3.72). 옛 레지스트리에는 없어 0으로 본다.
      read(reg, 'pushRemovalPendingAt', [id]).catch(() => 0n),
    ]);
    // 주문 페이지 빌드 해시(명세 2.7·8.2): 가게가 체인에 약속한 값. 0이면 약속하지 않았다.
    const ZERO = /^0x0{64}$/;
    const pageHash = {
      current: ZERO.test(phNow) ? null : phNow, since: Number(phSince),
      pending: Number(phAt) ? phNext : null, pendingAt: Number(phAt),
    };
    // 보안 칸(주소·결제 링크·전화·프로필·새 위치)은 메뉴 본문이 아니라 linksOf에서만 읽는다(작업기록 3.40)
    const json = (hex) => { if (!hex || hex === '0x') return null; try { return JSON.parse(new TextDecoder().decode(hexToBytes(hex))); } catch { return null; } };
    const now = json(linksNow);
    const next = Number(linksAt) ? json(linksNext) : null;
    // 암호화 키·주문 페이지 버전 변경 대기도 같은 "변경 예정"으로 보인다(작업기록 3.45·3.52). pendingAt은 가장 이른 적용 시각이다.
    const at = [Number(linksAt), Number(encAt), pageHash.pendingAt, Number(pushRmAt)].filter(Boolean);
    const security = {
      active: now, pending: next, linksAt: Number(linksAt), encKeyAt: Number(encAt), pendingEncKey: Number(encAt) ? encNext : null,
      pushRemovalAt: Number(pushRmAt),
      pendingAt: at.length ? Math.min(...at) : 0,
      changed: [...changedLinkNames(now, next), ...(Number(encAt) ? ['주문 암호화 키'] : []), ...(pageHash.pendingAt ? ['주문 페이지 버전'] : []), ...(Number(pushRmAt) ? ['새 주문 알림 받는 기기 빼기'] : [])],
    };
    const menu = applyLinks(JSON.parse(new TextDecoder().decode(hexToBytes(body))), now);
    const prices = {};
    const optPrices = {};
    const soldOut = {};
    const optIds = (menu.optGroups || []).flatMap((g) => g.opts.map((o) => o.id));
    await Promise.all([
      ...menu.items.map(async (it) => {
        const [p, so] = await Promise.all([read(reg, 'priceOf', [id, it.id]), read(reg, 'soldOut', [id, it.id])]);
        prices[it.id] = Number(p);
        soldOut[it.id] = so;
      }),
      ...optIds.map(async (oid) => { optPrices[oid] = Number(await read(reg, 'optPriceOf', [id, oid])); }),
    ]);
    return { storeId: Number(storeId), owner, menuVersion: Number(menuVersion), region, active, encPubKey, params, menu, prices, optPrices, soldOut, security, pageHash };
  }

  async function readOrder(orderId) {
    const id = BigInt(orderId);
    const [o, d] = await Promise.all([read(esc, 'getOrder', [id]), read(esc, 'deadlines', [id])]);
    return { orderId: Number(orderId), ...o, deadlines: { accept: d[0], freeCancel: d[1], ready: d[2], noShow: d[3], dispute: d[4] } };
  }

  /** 주문의 봉인된 내용. 주문이 들어간 블록 하나만 훑으므로 무료 RPC의 로그 범위 제한에 걸리지 않는다. */
  async function sealedContentOf(order) {
    const logs = await pub.getLogs({
      address: config.escrow,
      event: escrowAbi.find((x) => x.type === 'event' && x.name === 'OrderPlaced'),
      args: { orderId: BigInt(order.orderId) },
      fromBlock: BigInt(order.placedBlock), toBlock: BigInt(order.placedBlock),
    });
    return logs[0]?.args.sealedContent;
  }

  const ordersOfCustomer = (addr, offset = 0, limit = 50) => read(esc, 'ordersOfCustomer', [addr, BigInt(offset), BigInt(limit)]);
  /** 그 가게와 이 손님 사이의 정산 주문 수(0이면 첫 관계, 명세 1.3). */
  const relationOf = async (storeId, addr) => Number(await read(esc, 'relation', [BigInt(storeId), addr]));
  const ordersOfStore = (storeId, offset = 0, limit = 50) => read(esc, 'ordersOfStore', [BigInt(storeId), BigInt(offset), BigInt(limit)]);
  const now = async () => Number((await pub.getBlock()).timestamp);
  /** 가게 번호가 등록돼 있나. getStore와 달리 없는 번호에도 되돌리지 않는다(주인 주소 0). */
  const storeExists = async (storeId) => (await read(reg, 'ownerOf', [BigInt(storeId)])) !== '0x0000000000000000000000000000000000000000';

  /** 영수증 로그에서 새 주문 번호를 찾는다. */
  function orderIdFromLogs(logs) {
    for (const l of logs) {
      try {
        const e = decodeEventLog({ abi: escrowAbi, data: l.data, topics: l.topics });
        if (e.eventName === 'OrderPlaced') return Number(e.args.orderId);
      } catch {}
    }
    return null;
  }

  /** 이 미러 주소를 처음 적은 가게번호(없으면 0, 작업기록 3.62). */
  const storeByMirror = async (origin) => { const k = mirrorKey(origin); return k ? Number(await read(reg, 'storeByMirror', [k])) : 0; };
  /** 웹 푸시 받을 곳(형식이 맞는 것만). */
  async function pushTargets(storeId) {
    const list = await read(reg, 'pushTargetsOf', [BigInt(storeId)]);
    return list.map((hex) => { try { return parsePushTarget(JSON.parse(new TextDecoder().decode(hexToBytes(hex)))); } catch { return null; } }).filter(Boolean);
  }
  /** 받을 곳 칸별 상태(가게 웹앱 관리용, 작업기록 3.72): [{ index, target, removeAt }]. 옛 레지스트리면 빈 배열. */
  async function pushSlots(storeId) {
    try {
      const [targets, removeAt] = await read(reg, 'pushSlotsOf', [BigInt(storeId)]);
      return targets.map((hex, index) => {
        let target = null;
        try { target = parsePushTarget(JSON.parse(new TextDecoder().decode(hexToBytes(hex)))); } catch {}
        return { index, target, removeAt: Number(removeAt[index]) };
      });
    } catch { return []; }
  }
  /** 계정의 주문 처리 키(작업기록 3.62). 계정이 아직 없거나 키가 없으면 null. */
  async function orderKeyOf(account) {
    try {
      const [x, y] = await pub.readContract({ address: account, abi: ACCOUNT_ABI, functionName: 'orderKey' });
      return /^0x0{64}$/.test(x) && /^0x0{64}$/.test(y) ? null : { x, y };
    } catch { return null; }
  }

  /** 가게 금고 잔액(wei, 작업기록 3.69). 금고가 없는 옛 배포면 null. */
  async function vaultOf(storeId) {
    if (!config.gasFund) return null;
    try { return await pub.readContract({ address: config.gasFund, abi: VAULT_ABI, functionName: 'vaultOf', args: [BigInt(storeId)] }); } catch { return null; }
  }

  return { pub, chain, reg, esc, readStore, readOrder, sealedContentOf, ordersOfCustomer, ordersOfStore, relationOf, now, storeExists, orderIdFromLogs, storeByMirror, pushTargets, pushSlots, orderKeyOf, vaultOf };
}
