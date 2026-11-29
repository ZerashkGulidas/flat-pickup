// Cloudflare Pages의 정적 파일 응답(_worker.js의 env.ASSETS)을 흉내 낸다. 로컬 미리보기(mvp-dev)와 미러 묶음 점검(mvp-mirror)이 쓴다.
// 주소 고르기 규칙은 pages-rules.mjs에 있다. 못 찾으면 404이고 404.html이 있으면 그 내용을 낸다.
// (Pages는 최상위 404.html이 없으면 한 페이지 앱으로 보고 모든 주소에 index.html을 200으로 내므로, 미러 묶음에는 404.html을 둔다.)
import fs from 'node:fs';
import path from 'node:path';
import { resolveAsset } from './pages-rules.mjs';

export const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

/** dir: 정적 파일 폴더. extra: { '/경로': () => Response } 처럼 파일 대신 낼 응답(설정·사진 등). */
export function pagesAssets(dir, extra = {}) {
  const root = path.resolve(dir);
  const has = (p) => {
    const f = path.resolve(root, '.' + p);
    return f.startsWith(root + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile();
  };
  const send = (p, status = 200) => new Response(fs.readFileSync(path.resolve(root, '.' + p)), { status, headers: { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' } });
  return {
    async fetch(input) {
      const p = decodeURIComponent(new URL(input.url ?? input).pathname);
      for (const [k, make] of Object.entries(extra)) if (k === p || (k.endsWith('*') && p.startsWith(k.slice(0, -1)))) return make(p);
      const hit = resolveAsset(p, has);
      if (hit) return send(hit);
      return has('/404.html') ? send('/404.html', 404) : new Response('not found', { status: 404 });
    },
  };
}
