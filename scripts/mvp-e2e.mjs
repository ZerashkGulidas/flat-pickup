// MVP 흐름 점검: 패스키 계정 + 가게 금고 + 번들러로 매장 결제 포장 주문을 끝까지 돌린다.
// 가게 등록(계정이 자기 ETH로 내고 남는 돈을 금고에) → 손님 주문(암호화) → 가게 복호화·총액 확인 → 접수 → 준비 완료 → 코드 확인(정산),
// 그리고 수락 뒤 손님 취소. 손님 계정은 ETH가 0이고, 등록 뒤의 가스는 모두 그 가게 금고가 낸다(작업기록 3.69).
import assert from 'node:assert/strict';
import { bytesToHex, decodeEventLog, keccak256, encodeFunctionData, toHex } from 'viem';
import { startLocal } from './mvp-local.mjs';
import { toZeroAccount, sendCalls, sendCallsWithDeposit, gasFundPaymaster, zeroBundlerClient, webCryptoOrderSigner, orderKeyXY } from '../core/account.mjs';
import { fundLocal } from './mvp-dev.mjs';
import { fakePasskey } from '../core/test-passkey.mjs';
import { paymentChoices } from '../core/order.mjs';
import { encodeContent, orderHash, seal, unseal, decodeContent, priceLines, sodium, randomHex } from '../lib/common.mjs';

const MENU = {
  v: 1,
  seller: { name: '시험 치킨', bizNo: '000-00-00000', mailOrderNo: '시험', addr: '시험', tel: '000' },
  items: [{ id: 1, name: '후라이드', desc: '', img: '', opt: [1] }],
  optGroups: [{ id: 1, name: '순살 변경', min: 0, max: 1, opts: [{ id: 101, name: '순살' }] }],
};
const PARAMS = {
  acceptWindow: 600, prepTime: 1200, readyGrace: 1800, pickupWindow: 3600, disputeWindow: 1800,
  cookFeeBps: 3000, noShowFeeBps: 5000, bondBps: 5000, payments: 6, firstPrepaidOnly: false, maxDaysAhead: 0, arbitrator: '0x0000000000000000000000000000000000000000',
};

const log = (...a) => console.log('·', ...a);
const { info, art, pub, stop } = await startLocal({ quiet: true });
try {
  const bundler = await zeroBundlerClient({ client: pub, url: info.bundler });
  const paymaster = gasFundPaymaster(info.gasFund, 1);
  const reg = { address: info.registry, abi: art.StoreRegistry.abi };
  const esc = { address: info.escrow, abi: art.OrderEscrow.abi };
  const gasLog = [];
  let step = '';
  const send = async (acct, calls) => {
    const { receipt } = await sendCalls(bundler, acct, calls, { paymaster });
    assert.equal(receipt.success, true, '작업이 체인에서 실패했습니다');
    gasLog.push({ step, gas: receipt.actualGasUsed });
    return receipt;
  };
  // 가게: 패스키로 계정, 암호화 키를 만들고 등록한다
  const storeKey = await toZeroAccount({ client: pub, owner: fakePasskey(), factory: info.factory });
  const s = await sodium();
  const enc = s.crypto_box_keypair(); // 실제 가게 웹앱은 패스키 PRF로 만든다(명세 2.3)
  step = '가게 등록(계정 생성·금고 넣기 포함)';
  // 사장이 거래소에서 가게 계정 주소로 0.01 ETH를 보냈다고 친다. 등록 작업의 가스는 계정이 내고, 남는 돈은 같은 작업에서 금고로 간다.
  const FUND = 10n ** 16n;
  await fundLocal(pub, storeKey.address, FUND);
  const regRes = await sendCallsWithDeposit(bundler, storeKey, (value) => [
    { to: reg.address, data: encodeFunctionData({ ...reg, functionName: 'register', args: [
      bytesToHex(new TextEncoder().encode(JSON.stringify(MENU))), [{ id: 1, price: 19500n }], [{ id: 101, price: 2000n }],
      2818, bytesToHex(enc.publicKey), PARAMS,
    ] }) },
    { to: info.gasFund, value, data: encodeFunctionData({ abi: art.StoreVault.abi, functionName: 'deposit', args: [1n] }) },
  ], FUND);
  assert.equal(regRes.receipt.success, true);
  gasLog.push({ step, gas: regRes.receipt.actualGasUsed });
  const storeId = 1n;
  assert.equal(await pub.readContract({ ...reg, functionName: 'ownerOf', args: [storeId] }), storeKey.address);
  const vaultOf = () => pub.readContract({ address: info.gasFund, abi: art.StoreVault.abi, functionName: 'vaultOf', args: [storeId] });
  const fundBefore = await vaultOf();
  assert.equal(fundBefore, regRes.deposited);
  log('가게 등록: 패스키 계정', storeKey.address, `· 등록 가스는 계정이 내고 금고에 ${Number(regRes.deposited) / 1e18} ETH`);

  // 손님: 주문 내용을 만들고 가게 공개키로 봉인해 주문한다(매장 결제)
  const customer = await toZeroAccount({ client: pub, owner: fakePasskey(), factory: info.factory });
  const placeOrder = async (lines) => {
    const store = { menu: MENU, prices: { 1: 19500 }, optPrices: { 101: 2000 }, soldOut: {} };
    const priced = priceLines(store, lines);
    const code = randomHex(32); // 256비트 코드(명세 2.4: 128비트 이상)
    const content = { storeId: 1, menuVersion: 1, lines, pickupAt: 0, note: '', foodAmount: priced.total, salt: randomHex(16) };
    const sealed = await seal(encodeContent(content), bytesToHex(enc.publicKey));
    const r = await send(customer, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'placeOrder', args: [{
      storeId, payment: 2, fulfil: 0, foodAmount: 0n, orderHash: orderHash(content), codeHash: keccak256(code),
      menuVersion: 1, pickupAt: 0n, sealedContent: sealed,
    }] }) }]);
    const ev = r.logs.map((l) => { try { return decodeEventLog({ abi: esc.abi, ...l }); } catch { return null; } }).find((e) => e?.eventName === 'OrderPlaced');
    return { orderId: ev.args.orderId, code, content, total: priced.total };
  };
  step = '첫 주문(손님 계정 생성 포함)';
  const o1 = await placeOrder([{ itemId: 1, qty: 1, optIds: [101] }]);
  log('주문', o1.orderId, '접수(매장 결제). 손님 계정', customer.address);

  // 가게 웹앱이 하는 일: 이벤트의 봉인을 풀고 총액을 다시 계산해 해시까지 맞춰 본다(명세 2.3)
  const logs = await pub.getContractEvents({ ...esc, eventName: 'OrderPlaced', args: { orderId: o1.orderId }, fromBlock: 0n });
  const opened = await decodeContent(await unseal(logs[0].args.sealedContent, bytesToHex(enc.publicKey), bytesToHex(enc.privateKey)));
  const recomputed = priceLines({ menu: MENU, prices: { 1: 19500 }, optPrices: { 101: 2000 }, soldOut: {} }, opened.lines).total;
  assert.equal(recomputed, opened.foodAmount);
  const onchain = await pub.readContract({ ...esc, functionName: 'getOrder', args: [o1.orderId] });
  assert.equal(orderHash(opened), onchain.orderHash);
  log('가게: 봉인 해제, 총액', recomputed, '원, 주문 해시 일치');

  // 접수 1회(작업기록 2장 "가게 주문 접수"), 준비 완료, 코드 확인
  step = '접수';
  await send(storeKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'accept', args: [o1.orderId, toHex(0, { size: 32 })] }) }]);
  step = '준비 완료';
  await send(storeKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'markReady', args: [o1.orderId] }) }]);
  step = '코드 확인(정산)';
  await send(storeKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'submitCode', args: [o1.orderId, o1.code] }) }]);
  const st = (await pub.readContract({ ...esc, functionName: 'getOrder', args: [o1.orderId] })).status;
  assert.equal(st, 6); // Settled
  log('접수 → 준비 완료 → 코드 확인: 정산 완료');

  // 수락 뒤 손님 취소: 매장 결제라 옮길 돈은 없고 기록만 남는다
  step = '두 번째 주문(계정 있음)';
  const o2 = await placeOrder([{ itemId: 1, qty: 2, optIds: [] }]);
  step = '접수';
  await send(storeKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'accept', args: [o2.orderId, toHex(0, { size: 32 })] }) }]);
  step = '손님 취소';
  await send(customer, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'cancel', args: [o2.orderId] }) }]);
  assert.equal((await pub.readContract({ ...esc, functionName: 'getOrder', args: [o2.orderId] })).status, 7); // Refunded
  log('주문', o2.orderId, '수락 뒤 손님 취소: 환불 상태로 기록');

  // 주문 처리 키(작업기록 3.62): 패스키로 한 번 키를 등록하면, 접수·준비 완료·코드 확인은 지문·얼굴 인증 없이 기기 키로 서명한다
  step = '주문 처리 키 등록(패스키)';
  const okPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const [okX, okY] = await orderKeyXY(okPair.publicKey);
  const ACCOUNT = [{ type: 'function', name: 'setOrderKey', inputs: [{ type: 'bytes32' }, { type: 'bytes32' }], outputs: [], stateMutability: 'nonpayable' },
    { type: 'function', name: 'orderKey', inputs: [], outputs: [{ type: 'bytes32' }, { type: 'bytes32' }], stateMutability: 'view' }];
  await send(storeKey, [{ to: storeKey.address, data: encodeFunctionData({ abi: ACCOUNT, functionName: 'setOrderKey', args: [okX, okY] }) }]);
  assert.deepEqual(await pub.readContract({ address: storeKey.address, abi: ACCOUNT, functionName: 'orderKey' }), [okX, okY]);
  const storeOrderKey = await toZeroAccount({ client: pub, owner: storeKey.owner, factory: info.factory, orderSigner: webCryptoOrderSigner(okPair.privateKey) });
  assert.equal(storeOrderKey.address, storeKey.address);
  step = '세 번째 주문';
  const o3 = await placeOrder([{ itemId: 1, qty: 1, optIds: [] }]);
  step = '접수(주문 처리 키)';
  await send(storeOrderKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'accept', args: [o3.orderId, toHex(0, { size: 32 })] }) }]);
  step = '준비 완료(주문 처리 키)';
  await send(storeOrderKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'markReady', args: [o3.orderId] }) }]);
  step = '코드 확인(주문 처리 키)';
  await send(storeOrderKey, [{ to: esc.address, data: encodeFunctionData({ ...esc, functionName: 'submitCode', args: [o3.orderId, o3.code] }) }]);
  assert.equal((await pub.readContract({ ...esc, functionName: 'getOrder', args: [o3.orderId] })).status, 6);
  // 같은 키로 영업 끄기(레지스트리)는 번들러가 받지 않는다(계정 검증 실패)
  await assert.rejects(
    sendCalls(bundler, storeOrderKey, [{ to: reg.address, data: encodeFunctionData({ ...reg, functionName: 'setActive', args: [storeId, false] }) }], { paymaster }),
    /AA24|signature|validation/i,
  );
  assert.equal(await pub.readContract({ ...reg, functionName: 'isActive', args: [storeId] }), true);
  log('주문 처리 키: 접수 → 준비 완료 → 코드 확인을 인증 없이, 다른 호출은 거부');

  // 첫 손님 선결제만(작업기록 3.49): 가게가 켜면 바로 적용, 첫 손님의 매장 결제는 거부, 화면도 매장 결제를 내지 않는다
  step = '첫 손님 선결제만';
  await send(storeKey, [{ to: reg.address, data: encodeFunctionData({ ...reg, functionName: 'updateParams', args: [storeId, { ...PARAMS, firstPrepaidOnly: true }] }) }]);
  const pNow = await pub.readContract({ ...reg, functionName: 'paramsOf', args: [storeId] });
  assert.equal(pNow.firstPrepaidOnly, true);
  const shop = { params: pNow, menu: { payLink: 'https://pay.example/x' } };
  assert.deepEqual(paymentChoices(shop, { first: true }).map(([i]) => i), [1]);
  assert.deepEqual(paymentChoices(shop, { first: false }).map(([i]) => i), [2, 1]);
  await send(storeKey, [{ to: reg.address, data: encodeFunctionData({ ...reg, functionName: 'updateParams', args: [storeId, { ...PARAMS, firstPrepaidOnly: false }] }) }]);
  assert.equal((await pub.readContract({ ...reg, functionName: 'paramsOf', args: [storeId] })).firstPrepaidOnly, false);
  log('첫 손님 선결제만: 켜고 끄기 바로 적용, 첫 손님 화면에서 매장 결제 빠짐');

  assert.equal(await pub.getBalance({ address: customer.address }), 0n);
  const fundAfter = await vaultOf();
  assert.ok(fundAfter < fundBefore);
  const vaultBal = await pub.readContract({ address: info.gasFund, abi: art.StoreVault.abi, functionName: 'balance' });
  assert.ok(vaultBal >= fundAfter, '금고 합계는 EntryPoint 잔액을 넘지 않는다');
  log('손님 계정 ETH 0. 등록 뒤 가스는 가게 금고가 냄:', Number(fundBefore - fundAfter) / 1e18, 'ETH(로컬 가스 가격 기준)');
  // 공개 성능 지표(명세 7.7): 체인 기록만으로 다시 계산한다
  const { computeMetrics, formatMetrics } = await import('./metrics.mjs');
  const { makeReader } = await import('../core/chain.mjs');
  const m = await computeMetrics(makeReader({ chainId: info.chainId, rpcs: [info.rpc], registry: info.registry, escrow: info.escrow }));
  assert.equal(m.orders, 3);
  assert.equal(m.settled, 2);
  assert.equal(m.refunded, 1);
  assert.equal(m.refundReasons['조리 중 손님 취소'] ?? m.refundReasons['손님 취소'], 1);
  assert.equal(m.acceptSeconds.n, 3);
  console.log(formatMetrics(m).split('\n').map((l) => `  ${l}`).join('\n'));
  log('공개 성능 지표: 체인 기록에서 정산 성공률·접수까지 시간·환불 이유를 다시 계산');
  console.log('\n작업별 실제 가스(UserOperation 전체, 로컬 체인 기준):');
  for (const g of gasLog) console.log(`  ${g.step.padEnd(22)} ${g.gas.toLocaleString()}`);
  console.log('\nMVP 흐름 통과');
} finally {
  stop();
}
