// 키 없는 공개 번들러 목록(명세 2.5·8.4, 작업기록 3.94). 미러 설정(mirror.json)의 bundlers 기본값이다.
// 손님·가게 기기는 이 목록을 차례로 쓰고, 한 곳이 막히거나 거절하면 다음 곳으로 넘어간다(app/src/wallet.js).
// 넣는 조건: API 키 없이 열려 있고, EntryPoint v0.8을 받고, 가게 금고 페이마스터(스테이크, 검증에서 등록부·에스크로 읽기)의 작업을 받아 준다.
// 확인 도구: scripts/bundler-check.mjs(probe: 체인·EntryPoint, order: 시험넷 실제 주문).
//
// 2026-12-06 확인(Base Sepolia·Base):
// - Pimlico public: EntryPoint v0.6~v0.9, IP당 분당 20회(2차, docs.pimlico.io/references/bundler/public-endpoint).
// - Candide public: EntryPoint v0.6~v0.9, 초당 10회(2차, candide.dev 가격표), 운영 보장 없음. pimlico_getUserOperationGasPrice가 없어
//   가스 가격은 체인 추정값으로 정한다(core/account.mjs userOpFees).
// 넣지 않은 것: Particle 공개(v0.6만), Etherspot 무료 주소 rpc.erc4337.io(시험넷 응답 없음, 본망은 v0.9만), Openfort(키 필요).
export const PUBLIC_BUNDLERS = {
  84532: [
    'https://public.pimlico.io/v2/84532/rpc',
    'https://api.candide.dev/public/v3/84532',
  ],
  8453: [
    'https://public.pimlico.io/v2/8453/rpc',
    'https://api.candide.dev/public/v3/8453',
  ],
};

/** 체인의 공개 번들러 목록. 환경 변수 ZO_BUNDLERS(쉼표로 구분)가 있으면 그것을 쓴다. */
export function publicBundlers(chainId, env = globalThis.process?.env ?? {}) {
  const override = (env.ZO_BUNDLERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (override.length) return override;
  const list = PUBLIC_BUNDLERS[Number(chainId)];
  if (!list) throw new Error(`체인 ${chainId}의 공개 번들러 목록이 없습니다(core/bundlers.mjs)`);
  return [...list];
}
