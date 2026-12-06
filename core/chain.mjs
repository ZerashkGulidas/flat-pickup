// 체인 읽기. 브라우저·Node·Workers 공용. 서버 없이 공개 RPC 여러 곳을 차례로 쓴다(명세 5.1, 상세본 7.2).
// 설정(config)은 미러의 /mirror.json에 있다: { chainId, rpcs[], bundlers[], registry, escrow, factory, gasFund(가게 금고 페이마스터), entryPoint }
import { createPublicClient, http, fallback, defineChain, hexToBytes, decodeEventLog } from 'viem';
import { base, baseSepolia, foundry } from 'viem/chains';
import { registryAbi, escrowAbi } from './abi.mjs';
import { applyLinks, changedLinkNames, mirrorKey, cleanChainMenu } from './order.mjs';
import { parsePushTarget } from './webpush.mjs';

const KNOWN = { [base.id]: base, [baseSepolia.id]: baseSepolia, [foundry.id]: foundry };
const ACCOUNT_ABI = [{ type: 'function', name: 'orderKey', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }, { type: 'bytes32' }] }];
const u = (type) => ({ type });
const VAULT_ABI = [
  { type: 'function', name: 'vaultOf', stateMutability: 'view', inputs: [u('uint64')], outputs: [u('uint256')] },
  { type: 'function', name: 'limitsOf', stateMutability: 'view', inputs: [u('uint64')], outputs: [u('uint256'), u('uint256'), u('uint256'), u('uint256'), u('uint256')] },
  { type: 'function', name: 'capsOf', stateMutability: 'view', inputs: [u('uint64')], outputs: [u('uint64'), u('uint64'), u('uint32'), u('uint96')] },
  ...['maxFeePerGas', 'maxPriorityFeePerGas', 'maxPreVerificationGas', 'storeDailyBudget', 'storeReserve']
    .map((name) => ({ type: 'function', name, stateMutability: 'view', inputs: [], outputs: [u('uint256')] })),
];
const LIMIT_KEYS = ['maxFeePerGas', 'maxPriorityFeePerGas', 'maxPreVerificationGas', 'dailyBudget'];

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
    // 메뉴 본문은 가게 키 하나로 바로 바뀌므로 모양을 고쳐서 쓴다(번호는 정수, 이름은 한 줄. 작업기록 3.98)
    const menu = applyLinks(cleanChainMenu(JSON.parse(new TextDecoder().decode(hexToBytes(body)))), now);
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

  /**
   * 새 주문 번호를 찾는다. 로그 배열이나 작업 영수증(UserOperation receipt)을 받는다.
   * 작업 영수증의 logs는 번들러마다 다르다. Pimlico는 그 작업 안의 로그를, Candide는 EntryPoint 이벤트만 준다(2026-12-06 확인, 작업기록 3.94).
   * 그래서 작업 로그에 없으면 거래 전체 로그(receipt.receipt.logs)에서 찾는다. 한 거래에 다른 작업의 주문이 섞일 수 있으므로
   * 이 에스크로의 OrderPlaced 가운데 손님(customer, 기본은 영수증의 sender)이 맞는 것만 본다.
   */
  function orderIdFromLogs(logsOrReceipt, customer) {
    const r = Array.isArray(logsOrReceipt) ? null : logsOrReceipt;
    const sets = r ? [r.logs ?? [], r.receipt?.logs ?? []] : [logsOrReceipt ?? []];
    const who = (customer ?? r?.sender)?.toLowerCase();
    const escrow = config.escrow?.toLowerCase();
    for (const logs of sets) {
      for (const l of logs) {
        if (escrow && l.address?.toLowerCase() !== escrow) continue;
        try {
          const e = decodeEventLog({ abi: escrowAbi, data: l.data, topics: l.topics });
          if (e.eventName === 'OrderPlaced' && (!who || e.args.customer.toLowerCase() === who)) return Number(e.args.orderId);
        } catch {}
      }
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

  /**
   * 가게 금고의 상한(작업기록 3.99). 지금 쓰이는 값 { maxFeePerGas, maxPriorityFeePerGas, maxPreVerificationGas, dailyBudget, reserve }(bigint).
   * full이면 chosen(가게가 고른 값, 0은 기본값)과 defaults(배포 기본값, reserve 포함)도 붙인다. 금고가 없거나 가게가 고를 수 없는 옛 금고면 null.
   */
  async function vaultLimits(storeId, { full = false } = {}) {
    if (!config.gasFund) return null;
    const at = (functionName, args) => pub.readContract({ address: config.gasFund, abi: VAULT_ABI, functionName, args });
    let now;
    try { now = await at('limitsOf', [BigInt(storeId)]); } catch { return null; }
    const out = Object.fromEntries([...LIMIT_KEYS, 'reserve'].map((k, i) => [k, BigInt(now[i])]));
    if (!full) return out;
    const [chosen, ...defs] = await Promise.all([at('capsOf', [BigInt(storeId)]),
      ...['maxFeePerGas', 'maxPriorityFeePerGas', 'maxPreVerificationGas', 'storeDailyBudget', 'storeReserve'].map((n) => at(n))]);
    out.chosen = Object.fromEntries(LIMIT_KEYS.map((k, i) => [k, BigInt(chosen[i])]));
    out.defaults = Object.fromEntries([...LIMIT_KEYS, 'reserve'].map((k, i) => [k, BigInt(defs[i])]));
    return out;
  }

  return { pub, chain, reg, esc, readStore, readOrder, sealedContentOf, ordersOfCustomer, ordersOfStore, relationOf, now, storeExists, orderIdFromLogs, storeByMirror, pushTargets, pushSlots, orderKeyOf, vaultOf, vaultLimits };
}
