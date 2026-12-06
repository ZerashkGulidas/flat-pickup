// 번들러 여러 곳 대체 시험(core/account.mjs sendViaBundlers, 명세 2.5·8.4, 작업기록 3.94). 체인 없이 가짜 번들러로 본다.
//
//   node scripts/mvp-bundlers.mjs
//
// 확인하는 것: 서명(패스키 인증)은 되도록 한 번만, 받은 작업은 다시 보내지 않음, 인증 취소는 바로 멈춤,
// 다시 서명하기 전에 첫 작업이 이미 들어갔는지 보고, 다시 서명한 작업도 첫 작업의 nonce를 씀(주문 두 번 막기, 작업기록 3.98).
import assert from 'node:assert/strict';
import { encodeEventTopics, encodeAbiParameters, encodeErrorResult } from 'viem';
import { getUserOperationHash } from 'viem/account-abstraction';
import { sendViaBundlers, userOpFees, VAULT_PRIORITY_CAP, capFees, capStatus, networkFees } from '../core/account.mjs';
import { makeReader } from '../core/chain.mjs';
import { escrowAbi } from '../core/abi.mjs';

const EP = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108';

const SENDER = '0x00000000000000000000000000000000000000a1';

/** nonceNow: 체인의 EntryPoint getNonce 값(주면 account.client가 생긴다). 첫 작업 nonce는 7이다. */
function world({ nonceNow } = {}) {
  const log = [];
  const sent = [];
  let signs = 0;
  const account = {
    entryPoint: { address: EP },
    ...(nonceNow != null ? { client: { chain: { id: 84532 }, async readContract({ functionName, args }) { log.push(`${functionName}(${args[1]})`); return nonceNow; } } } : {}),
    async signUserOperation(op) { signs++; log.push(`sign@${op.at}`); if (op.cancel) throw new Error('NotAllowedError: The operation either timed out or was not allowed'); return `0x${String(signs).padStart(2, '0')}`; },
  };
  /** b: { prepare: 'ok'|'down', send: 'ok'|'reject'|'reject-signed1', wait: 'ok'|'timeout'|'fail', cancel, nonce(견적이 주는 nonce, 기본 7) } */
  const make = (name, b) => ({
    url: `https://${name}.example`,
    client: {
      async prepareUserOperation() {
        log.push(`prepare@${name}`);
        if (b.prepare === 'down') throw new Error(`${name} fetch failed`);
        return { at: name, sender: SENDER, nonce: b.nonce ?? 7n, callData: '0x', verificationGasLimit: 1n, callGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, account, calls: [], cancel: b.cancel };
      },
      async sendUserOperation(op) {
        log.push(`send@${name}:${op.signature}`);
        sent.push(op);
        assert.equal(op.entryPointAddress, EP);
        assert.equal(op.account, undefined, '서명한 작업에서 account를 빼야 viem이 다시 준비하지 않는다');
        if (b.send === 'reject' || (b.send === 'reject-signed1' && op.signature === '0x01')) throw new Error(`${name} rejected: fee too low`);
        return `0xhash${op.signature.slice(2)}`;
      },
      async waitForUserOperationReceipt({ hash, timeout }) {
        log.push(`wait@${name}${timeout ? `(${timeout})` : ''}`);
        if (b.wait === 'timeout') throw new Error(`Timed out while waiting for ${hash}`);
        if (b.wait === 'fail') throw new Error(`${name} 500`);
        return { success: true, userOpHash: hash, from: name };
      },
    },
  });
  return { log, sent, account, make, signs: () => signs };
}

const prepare = (c) => c.prepareUserOperation().then((prepared) => ({ prepared, extra: 1 }));
const stop = (e) => /NotAllowedError/.test(String(e?.message));
const cases = [];
const it = (name, fn) => cases.push([name, fn]);

it('첫 곳이 받으면 그곳 하나만 쓴다', async () => {
  const w = world();
  const r = await sendViaBundlers([w.make('a', {}), w.make('b', {})], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://a.example');
  assert.equal(r.extra, 1);
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'wait@a']);
});

it('첫 곳이 꺼져 있으면 다음 곳에서 견적·서명한다(서명 한 번)', async () => {
  const w = world();
  const r = await sendViaBundlers([w.make('a', { prepare: 'down' }), w.make('b', {})], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://b.example');
  assert.equal(w.signs(), 1);
});

it('첫 곳이 거절하면 같은 서명을 다음 곳에 보낸다(인증이 다시 뜨지 않는다)', async () => {
  const w = world();
  const r = await sendViaBundlers([w.make('a', { send: 'reject' }), w.make('b', {})], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://b.example');
  assert.equal(w.signs(), 1);
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'send@b:0x01', 'wait@b']);
});

it('모든 곳이 같은 서명을 거절하면 다른 곳에서 다시 견적·서명한다(인증 두 번)', async () => {
  const w = world();
  const r = await sendViaBundlers([w.make('a', { send: 'reject' }), w.make('b', { send: 'reject-signed1' })], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://b.example');
  assert.equal(w.signs(), 2);
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'send@b:0x01', 'prepare@b', 'sign@b', 'send@b:0x02', 'wait@b']);
});

it('받은 곳에서 결과를 못 받으면 다른 곳에 결과만 묻고 다시 보내지 않는다', async () => {
  const w = world();
  const r = await sendViaBundlers([w.make('a', { wait: 'timeout' }), w.make('b', {})], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://a.example', '받은 곳은 a');
  assert.equal(r.receipt.from, 'b', '결과는 b에서');
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'wait@a', 'wait@b(30000)']);
});

it('어디서도 결과를 못 받으면 오류를 내고 다시 보내지 않는다', async () => {
  const w = world();
  await assert.rejects(sendViaBundlers([w.make('a', { wait: 'fail' }), w.make('b', { wait: 'fail' })], w.account, prepare, { stop }), /b 500/);
  assert.equal(w.log.filter((l) => l.startsWith('send@')).length, 1);
  assert.equal(w.signs(), 1);
});

it('모두 거절했어도 첫 작업이 이미 체인에 들어갔으면 다시 서명하지 않고 그 결과를 준다', async () => {
  const w = world({ nonceNow: 8n });
  const r = await sendViaBundlers([w.make('a', { send: 'reject' }), w.make('b', { send: 'reject' })], w.account, prepare, { stop });
  assert.equal(w.signs(), 1, '인증 한 번');
  const { at: _at, cancel: _c, ...op } = w.sent[0];
  const hash = getUserOperationHash({ chainId: 84532, entryPointAddress: EP, entryPointVersion: '0.8', userOperation: op });
  assert.equal(r.userOpHash, hash, '첫 작업의 해시로 결과를 찾는다');
  assert.equal(r.extra, 1);
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'send@b:0x01', 'getNonce(0)', 'wait@a(15000)']);
});

it('첫 작업의 nonce가 쓰였는데 결과를 못 찾으면 다시 서명하지 않고 확인하라는 오류', async () => {
  const w = world({ nonceNow: 8n });
  await assert.rejects(sendViaBundlers([w.make('a', { send: 'reject', wait: 'fail' }), w.make('b', { send: 'reject', wait: 'fail' })], w.account, prepare, { stop }), /이미 처리됐을 수 있습니다/);
  assert.equal(w.signs(), 1);
});

it('다시 서명하는 작업은 첫 작업과 같은 nonce를 쓴다(늦게 들어간 첫 작업과 둘 다 실행되지 않게)', async () => {
  const w = world({ nonceNow: 7n });
  const r = await sendViaBundlers([w.make('a', { send: 'reject' }), w.make('b', { send: 'reject-signed1', nonce: 8n })], w.account, prepare, { stop });
  assert.equal(r.bundler, 'https://b.example');
  assert.equal(w.signs(), 2);
  assert.equal(w.sent.at(-1).nonce, 7n, 'b의 견적 nonce(8)가 아니라 첫 작업의 nonce(7)');
  assert.deepEqual(w.log, ['prepare@a', 'sign@a', 'send@a:0x01', 'send@b:0x01', 'getNonce(0)', 'prepare@b', 'sign@b', 'send@b:0x02', 'wait@b']);
});

it('인증을 취소하면 다음 곳으로 넘기지 않고 바로 멈춘다', async () => {
  const w = world();
  await assert.rejects(sendViaBundlers([w.make('a', { cancel: true }), w.make('b', {})], w.account, prepare, { stop }), /NotAllowedError/);
  assert.deepEqual(w.log, ['prepare@a', 'sign@a']);
});

it('모든 곳이 꺼져 있으면 마지막 오류를 낸다', async () => {
  const w = world();
  await assert.rejects(sendViaBundlers([w.make('a', { prepare: 'down' }), w.make('b', { prepare: 'down' })], w.account, prepare, { stop }), /b fetch failed/);
  assert.equal(w.signs(), 0);
});

it('빈 목록은 오류', async () => {
  const w = world();
  await assert.rejects(sendViaBundlers([], w.account, prepare), /비었습니다/);
});

// 작업 영수증의 logs가 번들러마다 다르다(Pimlico: 그 작업의 로그, Candide: EntryPoint 이벤트만, 2026-12-06 확인).
it('주문 번호: 작업 로그에 없으면 거래 전체 로그에서 이 손님의 주문을 찾는다', async () => {
  const escrow = '0x00000000000000000000000000000000000000e5';
  const me = '0x00000000000000000000000000000000000000a1';
  const other = '0x00000000000000000000000000000000000000b2';
  const reader = makeReader({ chainId: 84532, rpcs: ['http://127.0.0.1:9'], registry: '0x00000000000000000000000000000000000000f1', escrow });
  const placed = (orderId, customer, address = escrow) => ({
    address,
    topics: encodeEventTopics({ abi: escrowAbi, eventName: 'OrderPlaced', args: { orderId: BigInt(orderId), storeId: 2n, customer } }),
    data: encodeAbiParameters([{ type: 'uint8' }, { type: 'uint64' }, { type: 'bytes' }], [2, 0n, '0x01']),
  });
  const epEvent = { address: EP, topics: ['0x' + '11'.repeat(32)], data: '0x' };
  // Pimlico 모양: 작업 로그에 주문이 있다
  assert.equal(reader.orderIdFromLogs({ sender: me, logs: [placed(5, me), epEvent], receipt: { logs: [] } }), 5);
  // Candide 모양: 작업 로그에는 EntryPoint 이벤트뿐, 같은 거래에 다른 손님 주문(같은 묶음의 다른 작업)과 다른 컨트랙트 로그가 섞여 있다
  const candide = { sender: me, logs: [epEvent], receipt: { logs: [placed(8, other), placed(99, me, '0x00000000000000000000000000000000000000c3'), placed(9, me), epEvent] } };
  assert.equal(reader.orderIdFromLogs(candide), 9);
  // 예전처럼 로그 배열도 받는다(손님을 따로 줄 수 있다)
  assert.equal(reader.orderIdFromLogs([placed(8, other), placed(9, me)]), 8);
  assert.equal(reader.orderIdFromLogs([placed(8, other), placed(9, me)], me), 9);
  assert.equal(reader.orderIdFromLogs({ sender: me, logs: [epEvent], receipt: { logs: [placed(8, other)] } }), null);
});

it('우선 수수료를 금고 상한 안으로 자른다(작업기록 3.98)', async () => {
  const cap = VAULT_PRIORITY_CAP[84532];
  const pim = (p) => ({ request: async () => ({ standard: { maxFeePerGas: '0x' + (10n * cap).toString(16), maxPriorityFeePerGas: '0x' + p.toString(16) } }) });
  const chainOnly = { request: async () => { throw new Error('지원하지 않는 메서드'); } };
  const pub = (id, prio) => ({ chain: { id }, estimateFeesPerGas: async () => ({ maxFeePerGas: 5n * cap, maxPriorityFeePerGas: prio }) });
  assert.equal((await userOpFees(pim(3n * cap), pub(84532))).maxPriorityFeePerGas, cap, '번들러 값이 크면 자른다');
  assert.equal((await userOpFees(pim(cap / 10n), pub(84532))).maxPriorityFeePerGas, cap / 10n, '작으면 그대로');
  assert.equal((await userOpFees(chainOnly, pub(8453, cap))).maxPriorityFeePerGas, cap, '체인 추정 2배도 자른다');
  assert.equal((await userOpFees(pim(3n * cap), pub(31337))).maxPriorityFeePerGas, 3n * cap, '로컬은 자르지 않는다');
  assert.equal((await userOpFees(pim(3n * cap), {})).maxPriorityFeePerGas, 3n * cap, '체인을 모르면 그대로');
});

it('가게가 고른 금고 상한으로 자르고 상태를 본다(작업기록 3.99)', async () => {
  const lim = { maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n, maxPreVerificationGas: 50_000n };
  assert.deepEqual(capFees({ maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }, lim), { fees: { maxFeePerGas: 500n, maxPriorityFeePerGas: 50n }, over: false });
  assert.deepEqual(capFees({ maxFeePerGas: 3000n, maxPriorityFeePerGas: 50n }, lim), { fees: { maxFeePerGas: 1000n, maxPriorityFeePerGas: 50n }, over: true });
  assert.deepEqual(capFees({ maxFeePerGas: 500n, maxPriorityFeePerGas: 300n }, lim), { fees: { maxFeePerGas: 500n, maxPriorityFeePerGas: 100n }, over: true });
  // 우선 수수료는 가스 가격을 넘지 않는다
  assert.deepEqual(capFees({ maxFeePerGas: 80n, maxPriorityFeePerGas: 90n }, lim).fees, { maxFeePerGas: 80n, maxPriorityFeePerGas: 80n });
  assert.equal(capStatus({ maxFeePerGas: 400n, maxPriorityFeePerGas: 10n }, lim).status, 'ok');
  assert.equal(capStatus({ maxFeePerGas: 600n, maxPriorityFeePerGas: 10n }, lim).status, 'near');
  assert.equal(capStatus({ maxFeePerGas: 600n, maxPriorityFeePerGas: 101n }, lim).status, 'over');
  assert.equal(capStatus({ maxFeePerGas: 2000n, maxPriorityFeePerGas: 10n }, lim).ratio, 2);
  // networkFees는 자르지 않는다(주인 패스키 작업용)
  const cap = VAULT_PRIORITY_CAP[84532];
  const pim = { request: async () => ({ standard: { maxFeePerGas: '0x' + (10n * cap).toString(16), maxPriorityFeePerGas: '0x' + (3n * cap).toString(16) } }) };
  assert.equal((await networkFees(pim, { chain: { id: 84532 } })).maxPriorityFeePerGas, 3n * cap);
  // 오류 글에서 금고 거절 사유를 찾는다(가게 웹앱·손님 화면 안내)
  const { notSponsoredReason, CAP_MSG } = await import('../app/src/wallet.js');
  const data = encodeErrorResult({ abi: [{ type: 'error', name: 'NotSponsored', inputs: [{ type: 'uint8' }] }], errorName: 'NotSponsored', args: [16] });
  assert.equal(notSponsoredReason(`UserOperation reverted during simulation with reason: AA33 reverted ${data}`), 16);
  assert.equal(notSponsoredReason('execution reverted: NotSponsored(15)'), 15);
  assert.equal(notSponsoredReason('AA33 reverted 0x1234'), null);
  assert.match(CAP_MSG, /가스 값 상한/);
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`통과: ${name}`);
}
console.log(`번들러 대체 시험 ${cases.length}개 통과`);
