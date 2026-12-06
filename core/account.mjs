// 패스키 스마트 계정(ZeroAccount)을 viem의 스마트 계정으로 감싼다. 브라우저·Node·Workers 공용.
// - 서명: 패스키(WebAuthn)가 UserOperation 해시에 서명한다. 키는 기기 밖으로 나가지 않는다.
// - 가스: GasFund 페이마스터가 낸다. 계정은 ETH를 갖지 않는다(명세 2.5·2.10).
// - 주소: 패스키 공개키로 정해진다. 첫 작업 때 팩토리가 계정을 만든다(명세 5.4).
import {
  encodeAbiParameters, encodeFunctionData, decodeFunctionData, parseAbi, hexToBytes, bytesToHex, concat, stringToHex, size,
} from 'viem';
import { toSmartAccount, entryPoint08Abi, entryPoint08Address, getUserOperationHash } from 'viem/account-abstraction';

export const ENTRY_POINT = entryPoint08Address; // 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108 (v0.8 정식 주소)
const BATCH_MODE = '0x0100000000000000000000000000000000000000000000000000000000000000';

export const factoryAbi = parseAbi([
  'function createAccount(bytes32 qx, bytes32 qy) returns (address)',
  'function getAddress(bytes32 qx, bytes32 qy) view returns (address)',
]);
const accountAbi = parseAbi(['function execute(bytes32 mode, bytes executionData) payable']);
const executionsType = [{
  type: 'tuple[]',
  components: [{ name: 'target', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'callData', type: 'bytes' }],
}];
const webauthnAuthType = [
  { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'string' },
];

// 패스키 검증(P-256)은 체인에 따라 수십만 가스가 들 수 있어 견적보다 낮게 잡히지 않게 바닥을 둔다(추정).
const MIN_VERIFICATION_GAS = 800_000n;

/** 공개키(0x04||x||y 또는 x||y)를 (qx, qy)로 나눈다. */
export function splitPublicKey(publicKey) {
  const b = hexToBytes(publicKey);
  const xy = b.length === 65 ? b.slice(1) : b;
  if (xy.length !== 64) throw new Error('패스키 공개키 형식이 아닙니다');
  return [bytesToHex(xy.slice(0, 32)), bytesToHex(xy.slice(32))];
}

/** WebAuthn 서명(viem의 owner.sign 결과)을 ZeroAccount(OpenZeppelin SignerWebAuthn)가 읽는 형식으로 바꾼다. */
export function encodeWebAuthnSignature({ signature, webauthn }) {
  const r = `0x${signature.slice(2, 66)}`;
  const s = `0x${signature.slice(66, 130)}`;
  return encodeAbiParameters(webauthnAuthType, [
    r, s, BigInt(webauthn.challengeIndex), BigInt(webauthn.typeIndex), webauthn.authenticatorData, webauthn.clientDataJSON,
  ]);
}

// 주문 처리 키(작업기록 3.62): 가게 기기 안의 꺼낼 수 없는 P-256 키(WebCrypto). 계정(ZeroAccount)은 이 키의 서명을
// 접수·준비 완료·코드 확인만 든 작업에서만 받는다. 서명 형식은 0xd0 || validUntil(6바이트) || r || s(s는 차수의 절반 이하),
// 서명한 값은 sha256(작업 해시 || validUntil)다. 키 작업은 전용 nonce 열(ORDER_KEY_NONCE_KEY)을 쓰고 가스 기금을 거쳐야 한다.
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const ORDER_KEY_SIG = '0xd0';
export const ORDER_KEY_NONCE_KEY = 0xd0n;
const ORDER_KEY_TTL = 15 * 60; // 서명 유효 기한(초). 잠깐 들어온 스크립트가 미리 서명해 둔 작업을 오래 쓰지 못하게 한다.

/** WebCrypto ECDSA(P-256, SHA-256)의 64바이트 서명(r || s)을 계정이 읽는 형식으로. */
export function encodeOrderKeySignature(raw, validUntil) {
  const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (b.length !== 64) throw new Error('주문 처리 키 서명 형식이 아닙니다');
  let s = BigInt(bytesToHex(b.slice(32)));
  if (s > P256_N / 2n) s = P256_N - s;
  return concat([ORDER_KEY_SIG, `0x${BigInt(validUntil).toString(16).padStart(12, '0')}`, bytesToHex(b.slice(0, 32)), `0x${s.toString(16).padStart(64, '0')}`]);
}

/** WebCrypto 키 쌍으로 주문 처리 키 서명자를 만든다. 브라우저는 꺼낼 수 없는 키를 IndexedDB에 둔다(app/src/orderkey.js). */
export function webCryptoOrderSigner(privateKey, { ttl = ORDER_KEY_TTL, now = () => Date.now() } = {}) {
  return {
    async sign(hash) {
      const validUntil = BigInt(Math.floor(now() / 1000) + ttl);
      const msg = concat([hash, `0x${validUntil.toString(16).padStart(12, '0')}`]);
      const raw = await globalThis.crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, hexToBytes(msg));
      return encodeOrderKeySignature(new Uint8Array(raw), validUntil);
    },
  };
}

/** WebCrypto 공개키를 (x, y)로. */
export async function orderKeyXY(publicKey) {
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', publicKey));
  return [bytesToHex(raw.slice(1, 33)), bytesToHex(raw.slice(33, 65))];
}

/** 견적용 가짜 서명. 실제 서명과 길이·모양이 같아야 가스 견적이 맞는다. */
function stubSignature() {
  const cdj = `{"type":"webauthn.get","challenge":"${'A'.repeat(43)}","origin":"https://order.example.invalid","crossOrigin":false}`;
  const authData = concat([`0x${'49'.repeat(32)}`, '0x05', '0x00000000']);
  return encodeAbiParameters(webauthnAuthType, [`0x${'7f'.repeat(32)}`, `0x${'3f'.repeat(32)}`, 23n, 1n, authData, cdj]);
}

/**
 * @param client  체인 읽기용 viem 클라이언트(chain 포함)
 * @param owner   viem의 WebAuthn 계정(toWebAuthnAccount). 브라우저는 navigator.credentials, 시험은 가짜 인증기
 * @param factory ZeroAccountFactory 주소
 * @param orderSigner (선택) 주문 처리 키 서명자(webCryptoOrderSigner). 주면 이 계정 객체는 패스키 대신 이 키로 서명한다.
 *                접수·준비 완료·코드 확인만 보낼 때 쓴다. 그 밖의 호출은 계정이 검증에서 거부한다.
 * @param address (선택) 계정 주소. 패스키를 바꿔 옮겨 온 계정(setSigner, 작업기록 3.71)은 공개키로 계산한 주소와 다르므로 기록한 주소를 준다.
 */
export async function toZeroAccount({ client, owner, factory, entryPointAddress = ENTRY_POINT, orderSigner, address: fixedAddress }) {
  const [qx, qy] = splitPublicKey(owner.publicKey);
  const entryPoint = { abi: entryPoint08Abi, address: entryPointAddress, version: '0.8' };
  return toSmartAccount({
    client,
    entryPoint,
    owner,
    async getAddress() {
      if (fixedAddress) return fixedAddress;
      return client.readContract({ address: factory, abi: factoryAbi, functionName: 'getAddress', args: [qx, qy] });
    },
    async getFactoryArgs() {
      return { factory, factoryData: encodeFunctionData({ abi: factoryAbi, functionName: 'createAccount', args: [qx, qy] }) };
    },
    async getNonce() {
      const address = await this.getAddress();
      // 주문 처리 키 작업은 전용 nonce 열을 쓴다(패스키 작업의 순번을 건드리지 않게, 작업기록 3.62).
      return client.readContract({ address: entryPointAddress, abi: entryPoint08Abi, functionName: 'getNonce', args: [address, orderSigner ? ORDER_KEY_NONCE_KEY : 0n] });
    },
    async encodeCalls(calls) {
      const executions = calls.map((c) => ({ target: c.to, value: c.value ?? 0n, callData: c.data ?? '0x' }));
      return encodeFunctionData({
        abi: accountAbi, functionName: 'execute', args: [BATCH_MODE, encodeAbiParameters(executionsType, [executions])],
      });
    },
    async decodeCalls(data) {
      const { args } = decodeFunctionData({ abi: accountAbi, data });
      const { decodeAbiParameters } = await import('viem');
      const [executions] = decodeAbiParameters(executionsType, args[1]);
      return executions.map((e) => ({ to: e.target, value: e.value, data: e.callData }));
    },
    async getStubSignature() {
      return orderSigner ? concat([ORDER_KEY_SIG, `0x${'00ffffffffff'}`, `0x${'7f'.repeat(32)}`, `0x${'3f'.repeat(32)}`]) : stubSignature();
    },
    async sign() {
      throw new Error('이 계정은 메시지 서명을 쓰지 않습니다');
    },
    async signMessage() {
      throw new Error('이 계정은 메시지 서명을 쓰지 않습니다');
    },
    async signTypedData() {
      throw new Error('이 계정은 타입 데이터 서명을 쓰지 않습니다');
    },
    async signUserOperation(parameters) {
      const { chainId = client.chain.id, ...userOperation } = parameters;
      const address = await this.getAddress();
      const hash = getUserOperationHash({
        chainId, entryPointAddress, entryPointVersion: '0.8', userOperation: { ...userOperation, sender: address },
      });
      if (orderSigner) return orderSigner.sign(hash);
      return encodeWebAuthnSignature(await owner.sign({ hash }));
    },
  });
}

/**
 * 가게 금고 페이마스터(StoreVault, 작업기록 3.69). 서명은 필요 없고, paymasterData에 어느 가게 금고가 낼지(가게번호 8바이트)와
 * 오늘(UTC 날짜 번호 = 시각 / 86400, 4바이트)을 붙인다. 금고는 묶음의 모든 호출이 그 가게에 대한 것인지 보고, 그 날의 하루 기록에
 * 횟수·최대 비용을 더한 뒤 그 날 안에서만 유효하다고 돌려준다(작업기록 3.98). 미러 설정의 이름은 그대로 gasFund다.
 * clock: 지금 시각(초)을 주는 함수. 체인 시각(reader.now)을 주면 기기 시계가 틀려도 맞다. 없으면 기기 시계를 쓴다.
 * 날이 바뀌기 30초 안이면 번들러가 "곧 만료"로 받지 않으므로 날이 바뀔 때까지 기다린다(UTC 0시 = 한국 오전 9시).
 */
export function gasFundPaymaster(address, storeId, { verificationGas = 160_000n, postOpGas = 100_000n, clock } = {}) {
  if (!storeId) throw new Error('가게 금고가 낼 가게번호가 필요합니다');
  const now = clock || (() => Date.now() / 1000);
  async function data() {
    let t = Math.floor(Number(await now()));
    const left = 86400 - (t % 86400);
    if (left < 30) {
      await new Promise((r) => setTimeout(r, (left + 2) * 1000));
      t += left + 2;
    }
    const paymasterData = `0x${BigInt(storeId).toString(16).padStart(16, '0')}${Math.floor(t / 86400).toString(16).padStart(8, '0')}`;
    return { paymaster: address, paymasterData, paymasterVerificationGasLimit: verificationGas, paymasterPostOpGasLimit: postOpGas };
  }
  return {
    async getPaymasterStubData() { return { ...(await data()), isFinal: true }; },
    async getPaymasterData() { return data(); },
  };
}

/**
 * 가게 금고의 우선 수수료 기본 상한(체인 번호 → wei). Base·Base Sepolia 배포 값이다(scripts/deploy.mjs가 이 값을 쓴다, 작업기록 3.98).
 * 가게가 자기 금고의 상한을 바꿀 수 있다(작업기록 3.99). 그 값은 체인에서 읽어 capFees로 자른다.
 * 금고는 이보다 큰 우선 수수료의 작업을 대납하지 않으므로(NotSponsored 15) 보내기 전에 잘라 둔다. 로컬 체인은 자르지 않는다.
 */
export const VAULT_PRIORITY_CAP = { 8453: 50_000_000n, 84532: 50_000_000n };

/** 우선 수수료를 그 체인 금고의 상한 안으로 자른다(상한을 모르는 체인은 그대로). */
export function capPriorityFee(fees, chainId) {
  const cap = VAULT_PRIORITY_CAP[chainId];
  if (!cap || fees.maxPriorityFeePerGas <= cap) return fees;
  return { ...fees, maxPriorityFeePerGas: cap };
}

/**
 * 지금 가스 가격(자르지 않은 값). 번들러가 알려 주는 값(pimlico_getUserOperationGasPrice)을 먼저 쓰고,
 * 지원하지 않는 번들러면 체인 추정값의 2배를 쓴다. 체인의 우선 수수료 추정은 번들러가 낸 수수료에 끌려 올라갈 수 있다.
 */
export async function networkFees(bundlerTransportClient, pub) {
  try {
    const r = await bundlerTransportClient.request({ method: 'pimlico_getUserOperationGasPrice', params: [] });
    return { maxFeePerGas: BigInt(r.standard.maxFeePerGas), maxPriorityFeePerGas: BigInt(r.standard.maxPriorityFeePerGas) };
  } catch {
    const f = await pub.estimateFeesPerGas();
    return { maxFeePerGas: 2n * f.maxFeePerGas, maxPriorityFeePerGas: 2n * f.maxPriorityFeePerGas };
  }
}

/**
 * UserOperation 가스 가격. networkFees의 우선 수수료를 배포 기본 상한 안으로 자른다(capPriorityFee).
 * 잘린 값이 번들러 기준보다 낮으면 그 번들러가 받지 않아 다음 번들러로 넘어간다.
 * 가게마다 상한이 다를 수 있으므로(작업기록 3.99) 화면은 그 가게의 상한으로 자르는 capFees를 쓴다. 이 함수는 기본값만 아는 도구용이다.
 */
export async function userOpFees(bundlerTransportClient, pub) {
  return capPriorityFee(await networkFees(bundlerTransportClient, pub), pub?.chain?.id);
}

/**
 * 가스 가격을 그 가게 금고의 상한(limits: reader.vaultLimits) 안으로 자른다(작업기록 3.99). over: 자르기 전 값이 상한을 넘었다.
 * 우선 수수료는 잘라도 대개 들어간다(번들러 기준이 더 높으면 다음 번들러로). 가스 가격이 기본 수수료 아래로 잘리면 들어가지 못한다.
 * 그래서 보내기가 실패했고 over였으면 "가게가 상한을 올려야 한다"고 알린다.
 */
export function capFees(fees, limits) {
  const min = (a, b) => (a < b ? a : b);
  const maxFeePerGas = min(fees.maxFeePerGas, limits.maxFeePerGas);
  const maxPriorityFeePerGas = min(min(fees.maxPriorityFeePerGas, limits.maxPriorityFeePerGas), maxFeePerGas);
  return { fees: { maxFeePerGas, maxPriorityFeePerGas }, over: maxFeePerGas < fees.maxFeePerGas || maxPriorityFeePerGas < fees.maxPriorityFeePerGas };
}

/**
 * 지금 가스 값이 가게 금고 상한에 견줘 어떤가(가게 웹앱 알림용, 작업기록 3.99). fees: 체인 추정(estimateFeesPerGas) 또는 networkFees.
 * 'over': 넘음(대납이 멈출 수 있다), 'near': 상한의 절반 넘음, 'ok'. ratio: 지금 값 / 상한 가운데 큰 쪽.
 * preVerificationGas는 작업마다 달라 여기서 보지 않는다(보낼 때 확인한다).
 */
export function capStatus(fees, limits) {
  const r = (a, b) => (b > 0n ? Number(a) / Number(b) : Infinity);
  const ratio = Math.max(r(fees.maxFeePerGas, limits.maxFeePerGas), r(fees.maxPriorityFeePerGas, limits.maxPriorityFeePerGas));
  return { status: ratio > 1 ? 'over' : ratio > 0.5 ? 'near' : 'ok', ratio };
}

/**
 * 이 프로토콜용 번들러 클라이언트. 가스 가격은 userOpFees로 정한다.
 * 키 없는 공개 번들러(Pimlico public endpoint)는 IP당 분당 20회로 제한된다(2차, docs.pimlico.io/references/bundler/public-endpoint).
 * 그래서 영수증 확인 간격을 2초로 두고, 한도 초과(429)는 3초부터 두 배씩 늘려 4번까지 다시 보낸다.
 */
export async function zeroBundlerClient({ client, url, pollingInterval = 2_000, retryCount = 4, retryDelay = 3_000 }) {
  const { createBundlerClient } = await import('viem/account-abstraction');
  const { http } = await import('viem');
  const bundler = createBundlerClient({
    client,
    pollingInterval,
    transport: http(url, { retryCount, retryDelay }),
    userOperation: { estimateFeesPerGas: async () => userOpFees(bundler, client) },
  });
  return bundler;
}

/**
 * 호출 묶음을 UserOperation으로 보내고 결과를 기다린다.
 * 번들러 견적 뒤 검증 가스에 바닥을 둔다(패스키 검증은 실제 서명에서 더 든다).
 * @returns { receipt, userOpHash }  receipt.success가 false면 호출이 체인에서 실패한 것이다.
 */
export async function sendCalls(bundler, account, calls, { paymaster } = {}) {
  return sendPrepared(bundler, account, await bundler.prepareUserOperation({ account, calls, paymaster }));
}

/** 페이마스터 없이 이 작업의 최대 가스비(계정이 EntryPoint에 미리 내는 돈). */
export function selfPaidMaxCost(op) {
  return (op.verificationGasLimit + op.callGasLimit + op.preVerificationGas) * op.maxFeePerGas;
}

/**
 * 계정이 자기 ETH로 가스를 내고, 남는 돈을 같은 작업에서 가게 금고에 넣는다(가게 등록·금고 채우기, 작업기록 3.69).
 * callsFor(value): 금고에 넣을 금액을 받아 호출 묶음을 만든다. available: 계정의 ETH 잔액(wei).
 * 먼저 금액 1 wei로 가스를 견적하고, 최대 가스비의 1.3배를 남긴 나머지를 넣는다. 금액은 호출 자료의 길이를 바꾸지 않으므로 견적이 그대로 맞는다.
 * @returns { prepared, deposited } (서명 전)
 */
export async function prepareWithDeposit(bundler, account, callsFor, available) {
  const prepared = await bundler.prepareUserOperation({ account, calls: callsFor(1n) });
  if (prepared.verificationGasLimit < MIN_VERIFICATION_GAS) prepared.verificationGasLimit = MIN_VERIFICATION_GAS;
  const reserve = (selfPaidMaxCost(prepared) * 13n) / 10n;
  if (available <= reserve) throw new Error(`가게 계정의 ETH가 모자랍니다(가스에만 약 ${reserve} wei가 필요합니다)`);
  const deposited = available - reserve;
  prepared.callData = await account.encodeCalls(callsFor(deposited));
  return { prepared, deposited };
}

/** prepareWithDeposit + 서명 + 보내기. @returns { receipt, userOpHash, deposited } */
export async function sendCallsWithDeposit(bundler, account, callsFor, available) {
  const { prepared, deposited } = await prepareWithDeposit(bundler, account, callsFor, available);
  const r = await sendPrepared(bundler, account, prepared);
  return { ...r, deposited };
}

/** 견적한 작업에 서명한다. 검증 가스에 바닥을 둔다(패스키 검증은 실제 서명에서 더 든다). 돌려주는 값은 보낼 작업이다. */
export async function signPrepared(account, prepared) {
  if (prepared.verificationGasLimit < MIN_VERIFICATION_GAS) prepared.verificationGasLimit = MIN_VERIFICATION_GAS;
  prepared.signature = await account.signUserOperation(prepared);
  // account를 넘기면 viem이 다시 준비(prepare)하므로, 서명한 그대로 보내려고 sender와 EntryPoint 주소만 남긴다.
  const { account: _a, calls: _c, ...op } = prepared;
  return op;
}

/** 서명한 작업을 번들러 하나에 보낸다. 돌려주는 값: userOpHash. */
export function submitSigned(bundler, account, op) {
  return bundler.sendUserOperation({ ...op, entryPointAddress: account.entryPoint.address });
}

async function sendPrepared(bundler, account, prepared) {
  const op = await signPrepared(account, prepared);
  const userOpHash = await submitSigned(bundler, account, op);
  const receipt = await bundler.waitForUserOperationReceipt({ hash: userOpHash });
  return { receipt, userOpHash };
}

/**
 * 번들러 여러 곳으로 보낸다(명세 2.5, 작업기록 3.94). bundlers: [{ url, client }] 앞에서부터 쓴다.
 * 1. 견적은 되는 곳에서 한 번 하고 서명도 한 번만 한다(패스키 인증 한 번).
 * 2. 보내기가 거절되면 같은 서명을 다음 번들러에 보낸다. 인증이 다시 뜨지 않는다.
 * 3. 어느 곳이 받으면 다시 보내지 않고 결과만 기다린다. 그곳에서 결과를 못 받으면 다른 번들러에 같은 작업의 결과를 묻는다
 *    (작업 해시는 번들러와 무관하고, 같은 nonce라 두 번 실행되지 않는다).
 * 4. 모든 곳이 같은 서명을 거절하면(가스 가격 기준이 다른 경우 등) 다른 번들러에서 다시 견적·서명한다. 이때만 인증이 한 번 더 뜬다.
 *    다시 서명하기 전에 첫 작업이 이미 체인에 들어갔는지 본다(거절처럼 보였지만 받아서 처리한 곳이 있을 수 있다). 들어갔으면 그 결과를 돌려준다.
 *    다시 서명하는 작업은 첫 작업과 같은 nonce를 쓴다. 그래서 늦게 들어간 첫 작업과 새 작업이 둘 다 실행되는 일(주문 두 번)이 없다(작업기록 3.98).
 * prepare(client) → { prepared, ...덧붙일 값 }. stop(e)가 참이면 다음 곳으로 넘기지 않고 바로 던진다(인증 취소, 잔액 부족).
 * @returns { receipt, userOpHash, bundler(받은 곳 url), ...덧붙일 값 }
 */
export async function sendViaBundlers(bundlers, account, prepare, { stop = () => false } = {}) {
  if (!bundlers.length) throw new Error('번들러 목록이 비었습니다');
  let lastErr;
  const fail = (e) => { lastErr = e; if (stop(e)) throw e; };
  let firstOp = null;
  let firstExtra = {};
  async function signAt(i) {
    const { prepared, ...extra } = await prepare(bundlers[i].client);
    if (firstOp) prepared.nonce = firstOp.nonce; // 다시 서명: 첫 작업과 같은 nonce(둘 중 하나만 실행된다)
    return { op: await signPrepared(account, prepared), extra };
  }
  /** 첫 작업의 nonce가 체인에서 쓰였으면 그 결과를 찾아 돌려준다. 안 쓰였으면 null. 쓰였는데 결과를 못 찾으면 다시 보내지 말라는 오류. */
  async function landed(op) {
    const client = account.client;
    if (!op || op.nonce == null || !op.sender || typeof client?.readContract !== 'function') return null;
    let used;
    try {
      const n = BigInt(op.nonce);
      const now = await client.readContract({ address: account.entryPoint.address, abi: entryPoint08Abi, functionName: 'getNonce', args: [op.sender, n >> 64n] });
      used = BigInt(now) > n; // getNonce = (key << 64) | 다음 순번
    } catch { return null; }
    if (!used) return null;
    let hash = null;
    try { hash = getUserOperationHash({ chainId: client.chain.id, entryPointAddress: account.entryPoint.address, entryPointVersion: '0.8', userOperation: op }); } catch {}
    if (hash) {
      for (const b of bundlers) {
        try { return { receipt: await b.client.waitForUserOperationReceipt({ hash, timeout: 15_000 }), userOpHash: hash, bundler: b.url }; } catch {}
      }
    }
    throw new Error('보낸 요청이 이미 처리됐을 수 있습니다. 다시 누르기 전에 "내 주문"이나 주문 화면을 새로 고쳐 먼저 확인하세요.');
  }
  async function submitFrom(i, op, only) {
    for (let k = 0; k < bundlers.length; k++) {
      const at = (i + k) % bundlers.length;
      if (only != null && at !== only) continue;
      let hash;
      try { hash = await submitSigned(bundlers[at].client, account, op); } catch (e) { fail(e); continue; }
      for (let j = 0; j < bundlers.length; j++) {
        const b = bundlers[(at + j) % bundlers.length];
        try {
          const receipt = await b.client.waitForUserOperationReceipt({ hash, ...(j ? { timeout: 30_000 } : {}) });
          return { receipt, userOpHash: hash, bundler: bundlers[at].url };
        } catch (e) { lastErr = e; }
      }
      throw lastErr; // 받았는데 결과를 못 찾음: 다시 보내지 않는다
    }
    return null;
  }
  let first = -1;
  for (let i = 0; i < bundlers.length; i++) {
    let s;
    try { s = await signAt(i); } catch (e) { fail(e); continue; }
    first = i;
    firstOp = s.op;
    firstExtra = s.extra;
    const r = await submitFrom(i, s.op);
    if (r) return { ...r, ...s.extra };
    break;
  }
  if (first < 0) throw lastErr;
  const before = await landed(firstOp);
  if (before) return { ...before, ...firstExtra };
  for (let i = 0; i < bundlers.length; i++) {
    if (i === first) continue;
    let s;
    try { s = await signAt(i); } catch (e) { fail(e); continue; }
    let r;
    try { r = await submitFrom(i, s.op, i); } catch (e) {
      const l = await landed(firstOp).catch(() => null);
      if (l) return { ...l, ...firstExtra };
      throw e;
    }
    if (r) return { ...r, ...s.extra };
  }
  const after = await landed(firstOp);
  if (after) return { ...after, ...firstExtra };
  throw lastErr;
}
