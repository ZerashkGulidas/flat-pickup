// 주문 페이지·가게 웹앱을 정적 파일로 묶는다(app/dist). 이 폴더가 가게 미러에 올라간다(명세 5.1, 상세본 11.4).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url'; // Windows 경로(드라이브 문자·한글 폴더)도 맞게 바꾼다
import { build } from 'esbuild';
import { ROOT } from '../lib/common.mjs';
import { loadBrand, fillBrand } from '../lib/brand.mjs';
import { PAGE_BUILD_PATH, sha256Hex, pageHashOfFiles } from '../core/page-build.mjs';

const src = path.join(ROOT, 'app');
const out = path.join(ROOT, 'app', 'dist');
// 이름(brand.json, 명세 7.6)은 정적 HTML·매니페스트의 {{name}} 자리에만 들어간다. 스크립트는 이름과 무관하게 같은 바이트다.
const BRANDED = /\.(html|webmanifest)$/;
export async function buildApp({ quiet = false, brand = loadBrand() } = {}) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(path.join(src, 'public'), out, { recursive: true });
  for (const f of fs.readdirSync(out)) {
    if (BRANDED.test(f)) fs.writeFileSync(path.join(out, f), fillBrand(fs.readFileSync(path.join(out, f), 'utf8'), brand));
  }
  const entries = ['order', 'store'].map((n) => path.join(src, 'src', `${n}.js`)).filter((f) => fs.existsSync(f));
  await build({
    entryPoints: entries, outdir: out, bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
    minify: true, sourcemap: false, logLevel: quiet ? 'error' : 'info', external: ['fs', 'path', 'crypto'],
  });
  await buildCard({ brand });
  writePageBuild(out);
  return out;
}

// 주문 페이지 빌드 목록과 해시(core/page-build.mjs, 명세 8.2). 가게가 setPageHash로 체인에 약속하는 값이다.
const NOT_PAGE = new Set(['_redirects', PAGE_BUILD_PATH.slice(1)]);
function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = path.join(dir, e.name);
    return e.isDirectory() ? walk(f, base) : [path.relative(base, f).split(path.sep).join('/')];
  });
}
export function writePageBuild(dir) {
  const files = {};
  for (const rel of walk(dir).sort()) if (!NOT_PAGE.has(rel)) files[`/${rel}`] = sha256Hex(fs.readFileSync(path.join(dir, rel)));
  const manifest = { v: 1, what: '주문 페이지 빌드 목록(SHA-256)과 그 해시. 가게가 체인에 약속한 pageHash와 대조한다(명세 8.2).', hash: pageHashOfFiles(files), files };
  fs.writeFileSync(path.join(dir, PAGE_BUILD_PATH.slice(1)), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** 대화 안 카드(MCP Apps): 스크립트까지 품은 HTML 한 파일(app/dist/card.html). 미러 함수가 MCP resources/read로 낸다. */
export async function buildCard({ brand = loadBrand() } = {}) {
  const r = await build({
    entryPoints: [path.join(src, 'src', 'card.js')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
    minify: true, write: false, logLevel: 'error', external: ['fs', 'path', 'crypto'],
  });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'); // 인라인 스크립트 안의 </script 끊김 방지
  const html = fillBrand(fs.readFileSync(path.join(src, 'card.template.html'), 'utf8'), brand).replace('/*CARD_JS*/', () => js);
  fs.writeFileSync(path.join(out, 'card.html'), html);
  return html;
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) await buildApp();
