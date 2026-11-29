// 시험 미러를 Cloudflare Pages에 올린다(이 클라우드 환경용). 먼저 build-mirror.mjs로 mirror/dist를 만든다.
//
//   CLOUDFLARE_API_TOKEN=… [CLOUDFLARE_ACCOUNT_ID=…] NODE_USE_ENV_PROXY=1 node scripts/deploy-mirror-cf.mjs (프로젝트 이름) [--dry-run]
//
// 방식: mirror/dist의 정적 파일을 모두 미러 함수(mirror/worker.js)와 함께 _worker.js 한 파일에 품고(lib/embedded-assets.mjs),
//   파일 목록(manifest) 없이 배포 API 하나만 부른다. 이 환경의 프록시가 Cloudflare 파일 올리기 단계의 임시 열쇠를
//   저장된 토큰으로 덮어써서 정적 파일을 따로 올릴 수 없기 때문이다(작업기록 3.30). 응답 규칙은 lib/pages-rules.mjs로 같다.
//   가게가 자기 PC에서 올리는 실제 미러는 `npx wrangler pages deploy mirror/dist`(mirror/README.md)로 정적 파일을 그대로 올린다.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { ROOT } from '../lib/common.mjs';
import { TYPES } from '../lib/pages-assets.mjs';

const API = 'https://api.cloudflare.com/client/v4';
const TEXT = /\.(html|js|mjs|css|json|webmanifest|txt|xml|svg)$/;

function listFiles(dir, base = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = `${base}/${e.name}`;
    return e.isDirectory() ? listFiles(path.join(dir, e.name), rel) : [rel];
  });
}

/** mirror/dist → 파일을 품은 _worker.js 한 파일(글). */
export async function selfContainedMirror(dist = path.join(ROOT, 'mirror', 'dist')) {
  const files = {};
  for (const rel of listFiles(dist)) {
    if (rel === '/_worker.js') continue;
    const buf = fs.readFileSync(path.join(dist, rel));
    const type = TYPES[path.extname(rel)] || 'application/octet-stream';
    files[rel] = TEXT.test(rel) ? { type, text: buf.toString('utf8') } : { type, b64: buf.toString('base64') };
  }
  const entry = `import mirror from './mirror/worker.js';
import { embeddedAssets } from './lib/embedded-assets.mjs';
const ASSETS = embeddedAssets(${JSON.stringify(files)});
export default { fetch: (request, env, ctx) => mirror.fetch(request, { ...env, ASSETS }, ctx) };
`;
  const out = await build({
    stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'embedded-mirror.js', loader: 'js' },
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, write: false, logLevel: 'error', external: ['fs', 'path', 'crypto'],
  });
  return out.outputFiles[0].text;
}

export async function cf(pathname, init = {}) {
  const res = await fetch(API + pathname, { ...init, headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, ...(init.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) throw Object.assign(new Error(`Cloudflare API ${pathname}: ${res.status} ${JSON.stringify(body.errors || body)}`), { status: res.status });
  return body.result;
}

export async function deployMirror(project, { dryRun = false, dist } = {}) {
  const worker = await selfContainedMirror(dist);
  const gz = zlib.gzipSync(worker).length;
  console.log(`_worker.js ${(worker.length / 1e6).toFixed(2)}MB (gzip ${(gz / 1e6).toFixed(2)}MB). Workers 무료 요금제의 스크립트 크기 상한은 압축 뒤 3MB다(2차).`);
  if (gz > 3e6) throw new Error('압축 뒤 3MB를 넘습니다');
  if (dryRun) return null;
  if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error('CLOUDFLARE_API_TOKEN이 없습니다');
  const account = process.env.CLOUDFLARE_ACCOUNT_ID || (await cf('/accounts?per_page=2'))[0]?.id;
  try {
    await cf(`/accounts/${account}/pages/projects/${project}`);
  } catch (e) {
    if (e.status !== 404) throw e;
    await cf(`/accounts/${account}/pages/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: project, production_branch: 'main' }) });
    console.log(`프로젝트를 만들었습니다: ${project}`);
  }
  const form = new FormData();
  form.append('manifest', '{}');
  form.append('branch', 'main');
  form.append('_worker.js', new Blob([worker], { type: 'application/javascript+module' }), '_worker.js');
  const r = await cf(`/accounts/${account}/pages/projects/${project}/deployments`, { method: 'POST', body: form });
  const sub = (await cf(`/accounts/${account}/pages/projects/${project}`)).subdomain;
  console.log(`배포했습니다: ${r.url}\n프로젝트 주소: https://${sub} (반영까지 몇 초~1분)`);
  return r;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const project = process.argv[2];
  if (!project) throw new Error('프로젝트 이름을 주세요. 예: flat-pickup-mvp-test');
  deployMirror(project, { dryRun: process.argv.includes('--dry-run') }).catch((e) => { console.error(e.message || e); process.exit(1); });
}
