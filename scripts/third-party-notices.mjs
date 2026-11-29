// 묶음(번들)에 들어간 외부 라이브러리의 라이선스 고지(third-party-notices.txt).
// 미러 묶음(주문 페이지·가게 웹앱·미러 함수·가게 감시 Worker)은 MIT·ISC 라이브러리를 품어 배포되므로, 그 저작권·허락 고지를 함께 낸다.
// esbuild의 metafile로 실제로 묶인 패키지만 모은다.
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { ROOT } from '../lib/common.mjs';

const ENTRIES = ['app/src/order.js', 'app/src/store.js', 'app/src/card.js', 'mirror/worker.js', 'mirror/watch-worker.js'];

function packageRoots(inputs) {
  const roots = new Set();
  for (const f of inputs) {
    const i = f.lastIndexOf('node_modules/');
    if (i < 0) continue;
    const rest = f.slice(i + 'node_modules/'.length).split('/');
    const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    roots.add(path.join(ROOT, f.slice(0, i), 'node_modules', name));
  }
  return [...roots];
}

export async function thirdPartyNotices() {
  const r = await build({
    entryPoints: ENTRIES.map((e) => path.join(ROOT, e)), bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
    write: false, metafile: true, logLevel: 'silent', outdir: path.join(ROOT, '.notices-tmp'), external: ['fs', 'path', 'crypto'],
    define: { __ZO_CONFIG__: '{}', __ZO_BRAND__: '{}' },
  });
  const seen = new Map();
  for (const dir of packageRoots(Object.keys(r.metafile.inputs))) {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { continue; }
    const key = `${pkg.name}@${pkg.version}`;
    if (seen.has(key)) continue;
    const lic = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
    const text = lic ? fs.readFileSync(path.join(dir, lic), 'utf8').trim() : `License: ${pkg.license || '(package.json에 없음)'}`;
    seen.set(key, { name: pkg.name, version: pkg.version, license: pkg.license, text });
  }
  const list = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  return [
    '이 묶음에 들어간 외부 라이브러리와 그 라이선스 고지입니다.',
    'Third-party software bundled in this package and their license notices.',
    '',
    ...list.flatMap((p) => [`==== ${p.name} ${p.version} (${p.license || '?'}) ====`, p.text, '']),
  ].join('\n');
}
