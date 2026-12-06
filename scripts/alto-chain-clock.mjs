// 로컬 시험 전용: mvp-local이 번들러(alto)를 띄울 때 --import로 넣는다.
// 시험이 로컬 체인 시간을 앞으로 돌리면(evm_increaseTime, 7일 대기 시험) alto의 시계(Date.now)를 체인 시각에 맞춘다.
// 가게 금고는 작업에 적힌 날 안에서만 유효하다고 돌려주고(validAfter·validUntil, 작업기록 3.98), alto는 이를 자기 시계로 확인한다.
// 체인이 실제 시각보다 늦을 때는 그대로 둔다(앞선 만큼만 더한다).
const rpc = process.env.ZO_CHAIN_CLOCK_RPC;
if (rpc) {
  const real = Date.now.bind(Date);
  let ahead = 0;
  Date.now = () => real() + ahead;
  const sync = async () => {
    try {
      const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['latest', false] }) });
      const t = Number(BigInt((await r.json()).result.timestamp)) * 1000;
      ahead = Math.max(0, t - real());
    } catch {}
  };
  await sync();
  setInterval(sync, 200).unref();
}
