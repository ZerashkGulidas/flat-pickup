// 정적 파일을 _worker.js 안에 품은 env.ASSETS 흉내. 이 클라우드 환경에서 시험 미러를 올릴 때만 쓴다(scripts/deploy-mirror-cf.mjs).
// 이 환경의 프록시가 Cloudflare 파일 올리기 단계의 임시 열쇠를 저장된 토큰으로 덮어써서 정적 파일을 따로 올릴 수 없다(작업기록 3.30).
// 가게가 자기 PC에서 wrangler로 올리는 실제 미러는 Pages의 진짜 정적 파일 응답을 쓴다.
// files: { '/경로': { type, text } | { type, b64 } }
import { resolveAsset } from './pages-rules.mjs';

export function embeddedAssets(files) {
  const has = (p) => Object.prototype.hasOwnProperty.call(files, p);
  const body = (f) => (f.b64 != null ? Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)) : f.text);
  return {
    async fetch(input) {
      const p = decodeURIComponent(new URL(input.url ?? input).pathname); // Request, URL, 글 모두
      const hit = resolveAsset(p, has);
      if (hit) return new Response(body(files[hit]), { headers: { 'content-type': files[hit].type } });
      const nf = files['/404.html'];
      return new Response(nf ? body(nf) : 'not found', { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  };
}
