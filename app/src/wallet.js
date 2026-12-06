// 브라우저 패스키 지갑(손님·가게 공용). 키는 기기의 패스키 저장소(구글 비밀번호 관리자·iCloud 키체인)에 있고
// 이 파일은 공개키와 PRF 비밀값만 기기에 기억한다. 서버에 아무것도 보내지 않는다(명세 5.4).
//
// PRF 비밀값(root): 패스키의 PRF 확장으로 얻는 32바이트. 같은 패스키면 어느 기기에서든 같다.
// - 손님: 배달 코드 = keccak256(root, 몇 번째 주문인지). 기기를 바꿔도 코드를 다시 볼 수 있다(명세 2.4).
// - 가게: 주문 봉인을 푸는 X25519 키의 씨앗(명세 2.3).
// PRF를 지원하지 않는 기기는 무작위 값을 기기에 저장한다(기기를 바꾸면 이어서 쓸 수 없다).
import { createWebAuthnCredential, toWebAuthnAccount } from 'viem/account-abstraction';
import { keccak256, concat, toHex, bytesToHex, encodeFunctionData } from 'viem';
import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';
import { toZeroAccount, sendViaBundlers, prepareWithDeposit, gasFundPaymaster, zeroBundlerClient, splitPublicKey, networkFees, capFees } from '../../core/account.mjs';
import { factoryAbi } from '../../core/abi.mjs';

const enc = new TextEncoder();
const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

// rpName: 패스키 창에 보이는 이름(미러의 brand.json, 명세 7.6). PRF 꼬리표는 이름과 무관한 고정값이라 이름을 바꿔도 같은 패스키는 같은 씨앗을 낸다.
export function walletStore(role, { rpName = location.hostname } = {}) {
  const key = `zo.wallet.${role}.v1`;
  const prfInput = sha256(enc.encode(`direct-order/${role}/root/v1`));

  const load = () => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  const save = (w) => localStorage.setItem(key, JSON.stringify(w));

  /** PRF를 요청하며 패스키로 한 번 인증한다. 공개키를 모를 때(새 기기)도 쓴다. */
  async function assertWithPrf(credentialId) {
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: rand(32), rpId: location.hostname, userVerification: 'required',
        allowCredentials: credentialId ? [{ type: 'public-key', id: b64urlToBytes(credentialId) }] : [],
        extensions: { prf: { eval: { first: prfInput } } },
      },
    });
    const prf = cred.getClientExtensionResults?.()?.prf?.results?.first;
    return { cred, root: prf ? keccak256(new Uint8Array(prf)) : null };
  }

  /** 새 패스키를 만든다. PRF는 만든 뒤 한 번 더 인증해 얻는다(설정 때 한 번만). */
  async function create(label) {
    // 만들 때 PRF 값을 같이 달라고 한다(WebAuthn L3). 주는 기기(작업기록 3.59·3.62)는 인증 한 번이 줄고, 안 주는 기기는 한 번 더 인증해 받는다.
    const c = await createWebAuthnCredential({
      name: label, rp: { id: location.hostname, name: (typeof rpName === 'function' ? rpName() : rpName) || location.hostname },
      user: { id: rand(16), name: label, displayName: label },
      extensions: { prf: { eval: { first: prfInput } } },
    });
    let root = null;
    let rootSource = 'local';
    const atCreate = prfFromCreate(c);
    if (atCreate) { root = atCreate; rootSource = 'prf'; }
    else {
      try {
        const r = await assertWithPrf(c.id);
        if (r.root) { root = r.root; rootSource = 'prf'; }
      } catch {}
    }
    if (!root) root = bytesToHex(rand(32));
    const w = { id: c.id, publicKey: c.publicKey, root, rootSource };
    save(w);
    return w;
  }

  /**
   * 이 기기에 지갑 기록이 없을 때 기존 패스키로 불러온다(패스키 동기화로 새 기기에 온 경우).
   * 인증 응답에는 공개키가 없어서 서명에서 공개키 후보 둘을 복원하고, 체인에 계정이 있는 쪽을 고른다.
   */
  async function recover(readFactoryAddress, hasCode) {
    const { cred, root } = await assertWithPrf(null);
    const r = cred.response;
    const authData = new Uint8Array(r.authenticatorData);
    const msg = sha256(concatBytes(authData, sha256(new Uint8Array(r.clientDataJSON))));
    const sig = p256.Signature.fromDER(new Uint8Array(r.signature));
    for (const bit of [0, 1]) {
      const pub = sig.addRecoveryBit(bit).recoverPublicKey(msg).toRawBytes(false);
      const publicKey = bytesToHex(pub);
      const [qx, qy] = splitPublicKey(publicKey);
      const addr = await readFactoryAddress(qx, qy);
      if (await hasCode(addr)) {
        const w = { id: cred.id, publicKey, root: root ?? bytesToHex(rand(32)), rootSource: root ? 'prf' : 'local', address: addr };
        save(w);
        return w;
      }
    }
    throw new Error('이 패스키로 만든 계정을 찾지 못했습니다. 주문한 적이 없다면 새로 만드세요.');
  }

  function forget() { localStorage.removeItem(key); }

  /** 지갑 기록을 고친다(계정 옮기기: 옮겨 온 계정 주소와 옛 씨앗을 넣는다, 작업기록 3.71). */
  function update(patch) { const w = { ...load(), ...patch }; save(w); return w; }

  return { load, create, recover, forget, update };
}

/** 패스키를 만들 때 받은 PRF 값(지원하는 기기만). viem의 createWebAuthnCredential 결과(raw)에서 읽는다. */
function prfFromCreate(c) {
  try {
    const first = c.raw?.getClientExtensionResults?.()?.prf?.results?.first;
    return first ? keccak256(new Uint8Array(first)) : null;
  } catch { return null; }
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 지갑 기록으로 스마트 계정과 보내기 함수를 만든다. 번들러는 설정의 목록을 차례로 쓴다(core/account.mjs sendViaBundlers:
 * 서명은 한 번, 거절되면 같은 서명을 다음 번들러에, 체인에서 실행이 실패하면 다시 보내지 않는다, 작업기록 3.94).
 * 가스는 가게 금고가 낸다(작업기록 3.69). send·sendOrder에는 어느 가게 금고가 낼지 가게번호(storeId)를 준다.
 * 가게 등록·금고 채우기는 sendWithDeposit으로 계정이 자기 ETH로 내고 남는 돈을 금고에 넣는다.
 * orderSigner(선택, 가게): 주문 처리 키 서명자(app/src/orderkey.js). sendOrder는 이 키로 접수·준비 완료·코드 확인을 보내고(인증 없음),
 * 키가 없으면 패스키로 보낸다.
 * 가스 가격은 그 가게 금고의 상한 안으로 자른다(작업기록 3.99). storeOwner(가게 웹앱): 이 계정이 그 가게의 주인이다. 주인의 패스키 작업은
 * 금고가 가격 상한을 보지 않으므로 자르지 않는다(수수료가 상한을 넘었을 때 상한을 올리는 작업이 들어가야 한다). 주문 처리 키 작업은 자른다.
 */
export async function connect(config, reader, w, { orderSigner, storeId: defaultStore, storeOwner = false } = {}) {
  const owner = toWebAuthnAccount({ credential: { id: w.id, publicKey: w.publicKey }, rpId: location.hostname });
  const base = { client: reader.pub, owner, factory: config.factory, entryPointAddress: config.entryPoint, address: w.address };
  const account = await toZeroAccount(base);
  let clients = null;
  // 번들러가 여러 곳이면 한 곳에서 오래 다시 시도하지 않고 다음 곳으로 넘어간다(한 곳일 때는 viem 기본처럼 네 번, 3초부터 늘려 가며).
  const retry = config.bundlers.length > 1 ? { retryCount: 1, retryDelay: 1_000 } : {};
  const bundlers = async () => (clients ||= await Promise.all(config.bundlers.map(async (url) => ({ url, client: await zeroBundlerClient({ client: reader.pub, url, ...retry }) }))));
  const cancelled = (e) => /NotAllowedError|AbortError|Failed to request credential/.test(String(e?.cause ?? e));
  async function viaBundlers(acct, prepare) {
    let r;
    try {
      r = await sendViaBundlers(await bundlers(), acct, prepare, { stop: (e) => cancelled(e) || /모자랍니다/.test(String(e?.message)) });
    } catch (e) {
      if (cancelled(e)) throw new Error('패스키 인증이 취소됐습니다');
      if (/모자랍니다/.test(String(e?.message))) throw e;
      throw friendly(e);
    }
    if (!r.receipt.success) throw new Error('체인에서 실행이 실패했습니다');
    return r;
  }
  async function sendWith(acct, calls, storeId = defaultStore) {
    const paymaster = gasFundPaymaster(config.gasFund, storeId, { clock: reader.now });
    const exempt = storeOwner && acct === account; // 주인의 패스키 작업(작업기록 3.99)
    const limits = exempt ? null : (await reader.vaultLimits?.(storeId)) ?? null; // 옛 금고면 null(자르지 않는다)
    let over = false;
    try {
      return (await viaBundlers(acct, async (b) => {
        let fees = await networkFees(b, reader.pub);
        if (limits) { const c = capFees(fees, limits); fees = c.fees; over ||= c.over; }
        const prepared = await b.prepareUserOperation({ account: acct, calls, paymaster, ...fees });
        // preVerificationGas는 잘 수 없다(번들러가 받지 않는다). 상한을 넘으면 서명(인증) 전에 멈춘다.
        if (limits && prepared.preVerificationGas > limits.maxPreVerificationGas) { over = true; throw new Error(CAP_MSG); }
        return { prepared };
      })).receipt;
    } catch (e) {
      // 상한으로 잘라 보냈는데 들어가지 못했으면 상한 때문으로 본다. 체인에서 실행된 뒤의 실패나 다른 까닭이 분명한 거절은 그대로 둔다.
      if (over && !NOT_CAP.test(String(e?.message))) throw new Error(CAP_MSG);
      throw e;
    }
  }
  let orderAccount = null;
  const api = {
    account, address: account.address,
    send: (calls, { storeId } = {}) => sendWith(account, calls, storeId ?? defaultStore),
    /** 계정이 자기 ETH로 가스를 내고 남는 돈을 금고에 넣는다. callsFor(금액) → 호출 묶음. 돌려주는 값: { receipt, deposited } */
    async sendWithDeposit(callsFor) {
      const available = await reader.pub.getBalance({ address: account.address });
      return viaBundlers(account, (b) => prepareWithDeposit(b, account, callsFor, available));
    },
    /** 주문 처리 키를 쓰는지 */
    get usesOrderKey() { return Boolean(orderAccount); },
    async setOrderSigner(signer) {
      orderAccount = signer ? await toZeroAccount({ ...base, orderSigner: signer }) : null;
    },
    /** 접수·준비 완료·코드 확인: 주문 처리 키가 있으면 그 키로(인증 없음), 없으면 패스키로. */
    sendOrder: (calls, { storeId } = {}) => sendWith(orderAccount || account, calls, storeId ?? defaultStore),
  };
  if (orderSigner) await api.setOrderSigner(orderSigner);
  return api;
}

/** 패스키 공개키로 계정 주소를 찾는다. 패스키를 바꿔 옮겨 온 계정은 팩토리의 accountOf가 알려 준다(작업기록 3.71). 옛 팩토리는 getAddress뿐이다. */
export const readFactoryAddressWith = (reader, config) => async (qx, qy) => {
  try { return await reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'accountOf', args: [qx, qy] }); }
  catch { return reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'getAddress', args: [qx, qy] }); }
};

const sameAddr = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

/**
 * 지갑 기록에 적힌 계정 주소가 지금 배포(팩토리)의 것인지 본다(작업기록 3.100).
 * 주소는 패스키로 불러오거나(recover) 계정을 옮겨 올 때(3.71) 적힌다. 같은 미러 주소에 새 버전 컨트랙트판을 올리면
 * 옛 팩토리의 계정 주소가 남아, 새 레지스트리에 등록할 수 없고 주문도 옛 계정으로 보내려 한다.
 * 지금 팩토리의 accountOf(패스키)를 기록에 적고(같으면 그대로) 그 팩토리를 함께 적어 다음부터 묻지 않는다.
 * 옮겨 온 계정은 그 패스키를 서명자로 쓰는 동안 accountOf가 그 계정을 주므로 지워지지 않는다.
 * 체인을 읽지 못하면 기록을 그대로 둔다.
 */
export async function checkWallet(wallets, reader, config) {
  const w = wallets.load();
  if (!w?.address || !w.publicKey || sameAddr(w.factory, config.factory)) return w;
  const [qx, qy] = splitPublicKey(w.publicKey);
  let now;
  try { now = await readFactoryAddressWith(reader, config)(qx, qy); } catch { return w; }
  return wallets.update({ address: now, factory: config.factory });
}

/** 배달 코드: keccak256(root, 주문 순번). 순번은 이 계정이 낸 주문 목록에서의 위치다. */
export function deliveryCode(root, index) {
  return keccak256(concat([root, toHex(BigInt(index), { size: 32 })]));
}

/** 가게 금고 가격 상한 때문에 대납하지 않을 때(NotSponsored 2·15·16, 작업기록 3.99). */
export const CAP_MSG = '지금 Base 가스 값이 이 가게 금고의 상한보다 높아 금고가 대신 내지 않습니다. 가게가 관리 화면의 "가스 값 상한"을 올리면 다시 됩니다. 손님이면 매장에 알려 주세요.';
const NOT_SPONSORED = keccak256(toHex('NotSponsored(uint8)')).slice(2, 10);
const NOT_CAP = /인증이 취소|체인에서 실행이 실패|이미 처리됐을 수|메뉴나 가격이 바뀌|새 주문을 더 받지|주문을 받지 않|모자랍니다|대납 한도|대납 횟수|금고가 비었/;

/** 오류 글에서 가게 금고의 거절 사유 번호(NotSponsored)를 찾는다. 없으면 null. */
export function notSponsoredReason(m) {
  const hit = new RegExp(`${NOT_SPONSORED}0{62}([0-9a-f]{2})`, 'i').exec(String(m));
  if (hit) return parseInt(hit[1], 16);
  const named = /NotSponsored\(\s*(\d+)\s*\)/.exec(String(m));
  return named ? Number(named[1]) : null;
}

function friendly(e) {
  const m = String(e?.shortMessage || e?.message || e);
  if (m === CAP_MSG) return new Error(m);
  const reason = notSponsoredReason(`${m} ${e?.details ?? ''} ${e?.cause?.message ?? ''}`);
  if ([2, 15, 16].includes(reason)) return new Error(CAP_MSG);
  if (reason === 14) return new Error('이 가게 금고의 오늘 대납 한도가 찼습니다. 가게가 관리 화면에서 하루 대납액을 올리거나, 내일(한국 오전 9시 뒤) 다시 됩니다. 매장에 알려 주세요.');
  if (reason === 13) return new Error('이 계정의 오늘 대납 횟수가 찼습니다. 내일(한국 오전 9시 뒤) 다시 시도하세요.');
  if (reason === 12) return new Error('가게 금고가 비었습니다. 가게가 금고를 채우기 전까지는 주문할 수 없습니다. 매장에 알려 주세요.');
  if (/AA32/.test(m)) return new Error('이 가게 금고의 오늘 대납 한도가 찼습니다. 내일 다시 시도하거나 매장에 직접 주문하세요.');
  if (/AA31/.test(m)) return new Error('가게 금고가 비었습니다. 가게가 금고를 채우기 전까지는 주문할 수 없습니다. 매장에 알려 주세요.');
  if (/AA21/.test(m)) return new Error('가게 계정의 ETH가 모자랍니다. 주소로 ETH를 더 보내 주세요.');
  if (/AA33|NotSponsored/.test(m)) return new Error('가게 금고가 이 작업을 대신 내지 않습니다(금고가 비었거나 이 가게에 대한 작업이 아닙니다).');
  if (/StaleMenu/.test(m)) return new Error('그 사이 메뉴나 가격이 바뀌었습니다. 화면을 새로 고쳐 다시 확인하세요.');
  if (/OrdersClosed/.test(m)) return new Error('이 배포는 새 주문을 더 받지 않습니다.');
  if (/StoreInactive/.test(m)) return new Error('가게가 지금 주문을 받지 않습니다.');
  return new Error(m.length > 300 ? m.slice(0, 300) + '…' : m);
}

export { encodeFunctionData };
