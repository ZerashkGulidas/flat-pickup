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
 */
export async function toZeroAccount({ client, owner, factory, entryPointAddress = ENTRY_POINT }) {
  const [qx, qy] = splitPublicKey(owner.publicKey);
  const entryPoint = { abi: entryPoint08Abi, address: entryPointAddress, version: '0.8' };
  return toSmartAccount({
    client,
    entryPoint,
    owner,
    async getAddress() {
      return client.readContract({ address: factory, abi: factoryAbi, functionName: 'getAddress', args: [qx, qy] });
    },
    async getFactoryArgs() {
      return { factory, factoryData: encodeFunctionData({ abi: factoryAbi, functionName: 'createAccount', args: [qx, qy] }) };
    },
    async getNonce() {
      const address = await this.getAddress();
      return client.readContract({ address: entryPointAddress, abi: entryPoint08Abi, functionName: 'getNonce', args: [address, 0n] });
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
      return stubSignature();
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
      return encodeWebAuthnSignature(await owner.sign({ hash }));
    },
  });
}

/** 가스 기금 페이마스터. 서명이 필요 없어 주소와 가스 한도만 붙인다. */
export function gasFundPaymaster(address, { verificationGas = 120_000n, postOpGas = 60_000n } = {}) {
  const data = { paymaster: address, paymasterData: '0x', paymasterVerificationGasLimit: verificationGas, paymasterPostOpGasLimit: postOpGas };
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
  const prepared = await bundler.prepareUserOperation({ account, calls, paymaster });
  if (prepared.verificationGasLimit < MIN_VERIFICATION_GAS) prepared.verificationGasLimit = MIN_VERIFICATION_GAS;
  prepared.signature = await account.signUserOperation(prepared);
  // account를 넘기면 viem이 다시 준비(prepare)하므로, 서명한 그대로 보내려고 sender와 EntryPoint 주소만 넘긴다.
  const { account: _a, calls: _c, ...op } = prepared;
  const userOpHash = await bundler.sendUserOperation({ ...op, entryPointAddress: account.entryPoint.address });
  const receipt = await bundler.waitForUserOperationReceipt({ hash: userOpHash });
  return { receipt, userOpHash };
}
