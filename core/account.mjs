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
 * 가게 금고 페이마스터(StoreVault, 작업기록 3.69). 서명은 필요 없고, 어느 가게 금고가 낼지를 paymasterData(가게번호 8바이트)로 붙인다.
 * 금고는 묶음의 모든 호출이 그 가게에 대한 것인지 확인한다. 미러 설정의 이름은 그대로 gasFund다.
 */
export function gasFundPaymaster(address, storeId, { verificationGas = 160_000n, postOpGas = 100_000n } = {}) {
  if (!storeId) throw new Error('가게 금고가 낼 가게번호가 필요합니다');
  const paymasterData = `0x${BigInt(storeId).toString(16).padStart(16, '0')}`;
  const data = { paymaster: address, paymasterData, paymasterVerificationGasLimit: verificationGas, paymasterPostOpGasLimit: postOpGas };
  return {
    async getPaymasterStubData() { return { ...data, isFinal: true }; },
    async getPaymasterData() { return data; },
  };
}

/**
 * UserOperation 가스 가격. 번들러가 알려 주는 값(pimlico_getUserOperationGasPrice)을 먼저 쓰고,
 * 지원하지 않는 번들러면 체인 추정값을 쓴다. 체인의 우선 수수료 추정은 번들러가 낸 수수료에 끌려 올라갈 수 있다.
 */
export async function userOpFees(bundlerTransportClient, pub) {
  try {
    const r = await bundlerTransportClient.request({ method: 'pimlico_getUserOperationGasPrice', params: [] });
    return { maxFeePerGas: BigInt(r.standard.maxFeePerGas), maxPriorityFeePerGas: BigInt(r.standard.maxPriorityFeePerGas) };
  } catch {
    const f = await pub.estimateFeesPerGas();
    return { maxFeePerGas: 2n * f.maxFeePerGas, maxPriorityFeePerGas: 2n * f.maxPriorityFeePerGas };
  }
}

/**
 * 이 프로토콜용 번들러 클라이언트. 가스 가격은 userOpFees로 정한다.
 * 키 없는 공개 번들러(Pimlico public endpoint)는 IP당 분당 20회로 제한된다(2차, docs.pimlico.io/references/bundler/public-endpoint).
 * 그래서 영수증 확인 간격을 2초로 두고, 한도 초과(429)는 3초부터 두 배씩 늘려 4번까지 다시 보낸다.
 */
export async function zeroBundlerClient({ client, url, pollingInterval = 2_000 }) {
  const { createBundlerClient } = await import('viem/account-abstraction');
  const { http } = await import('viem');
  const bundler = createBundlerClient({
    client,
    pollingInterval,
    transport: http(url, { retryCount: 4, retryDelay: 3_000 }),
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
 * @returns { receipt, userOpHash, deposited }
 */
export async function sendCallsWithDeposit(bundler, account, callsFor, available) {
  const prepared = await bundler.prepareUserOperation({ account, calls: callsFor(1n) });
  if (prepared.verificationGasLimit < MIN_VERIFICATION_GAS) prepared.verificationGasLimit = MIN_VERIFICATION_GAS;
  const reserve = (selfPaidMaxCost(prepared) * 13n) / 10n;
  if (available <= reserve) throw new Error(`가게 계정의 ETH가 모자랍니다(가스에만 약 ${reserve} wei가 필요합니다)`);
  const deposited = available - reserve;
  prepared.callData = await account.encodeCalls(callsFor(deposited));
  const r = await sendPrepared(bundler, account, prepared);
  return { ...r, deposited };
}

async function sendPrepared(bundler, account, prepared) {
  if (prepared.verificationGasLimit < MIN_VERIFICATION_GAS) prepared.verificationGasLimit = MIN_VERIFICATION_GAS;
  prepared.signature = await account.signUserOperation(prepared);
  // account를 넘기면 viem이 다시 준비(prepare)하므로, 서명한 그대로 보내려고 sender와 EntryPoint 주소만 넘긴다.
  const { account: _a, calls: _c, ...op } = prepared;
  const userOpHash = await bundler.sendUserOperation({ ...op, entryPointAddress: account.entryPoint.address });
  const receipt = await bundler.waitForUserOperationReceipt({ hash: userOpHash });
  return { receipt, userOpHash };
}
