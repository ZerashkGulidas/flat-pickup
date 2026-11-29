// 가게 미러 묶음(mirror/dist): 주문 페이지·가게 웹앱 정적 파일 + _worker.js + mirror.json + brand.json + robots.txt + 404.html + photos/
// + guide-fingerprints.json(손님 지침 지문 목록).
// 이름 묶음(brand.json, 지침 지문 기록)은 lib/brand.mjs가 고른다. 기본 묶음은 site/이고, ZO_BRAND_DIR로 다른 폴더를 고른다.
// 이 폴더 하나를 Cloudflare Pages에 올리면 된다(mirror/README.md). 다른 정적 호스팅에도 옮길 수 있다(함수만 빠짐).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url'; // Windows 경로(드라이브 문자·한글 폴더)도 맞게 바꾼다
import crypto from 'node:crypto';
import { build } from 'esbuild';
import { buildApp } from './build-app.mjs';
import { ROOT } from '../lib/common.mjs';
import { robotsTxt } from '../site/render.mjs';
import { mirrorStores } from '../core/order.mjs';
import { guideManifest, GUIDE_PATH, knownFingerprints } from '../site/guide.mjs';
import { brandDir, loadBrand } from '../lib/brand.mjs';
import { thirdPartyNotices } from './third-party-notices.mjs';

// 검색 노출(명세 7.2·7.3): 검색봇 허용, 학습봇은 mirror.json의 allowTrainingBots(없으면 허용, 가게가 끌 수 있다).
// IndexNow 키(선택)는 mirror.json의 indexNowKey. 등록 스킬이 가게 주소를 제출할 때 이 키 파일로 소유를 확인한다.
function searchFiles(out, config = {}) {
  fs.writeFileSync(path.join(out, 'robots.txt'), robotsTxt({
    allowTrainingBots: config.allowTrainingBots !== false,
    intro: '가게 미러. 검색봇과 사용자 요청 봇을 허용한다(명세 7.2). 주문 확인·주문 상태·내 주문·가게 웹앱 화면은 noindex다.',
    setting: 'mirror.json의 allowTrainingBots',
  }));
  // 최상위 404.html이 없으면 Cloudflare Pages가 모든 주소에 index.html을 200으로 낸다(한 페이지 앱으로 봄, 2차).
  fs.writeFileSync(path.join(out, '404.html'), '<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="robots" content="noindex"><title>없는 주소</title><p>없는 주소입니다. 이 미러에는 가게 목록이 없습니다. 가게의 QR이나 링크로 들어오세요.</p></html>');
  if (config.indexNowKey) {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(config.indexNowKey)) throw new Error('indexNowKey는 영문·숫자·하이픈 8~128자여야 합니다(IndexNow 규격)');
    fs.writeFileSync(path.join(out, `${config.indexNowKey}.txt`), config.indexNowKey);
  }
}

/** @param config  mirror.json 내용  @param photosDir  메뉴 사진 폴더(파일 이름 무관, 해시로 다시 이름 붙임)  @param brand  이름 묶음 폴더(lib/brand.mjs) */
export async function buildMirror({ config, photosDir, out = path.join(ROOT, 'mirror', 'dist'), quiet = false, brand: dir } = {}) {
  const bdir = brandDir(dir);
  const brand = loadBrand(bdir);
  const app = await buildApp({ quiet: true, brand });
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(app, out, { recursive: true });
  fs.rmSync(path.join(out, '_redirects'), { force: true }); // _worker.js가 경로를 처리한다
  await build({ entryPoints: [path.join(ROOT, 'mirror', 'worker.js')], outfile: path.join(out, '_worker.js'), bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, logLevel: 'error', external: ['fs', 'path', 'crypto'] });
  if (config) fs.writeFileSync(path.join(out, 'mirror.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(out, 'brand.json'), JSON.stringify(brand)); // 이름 설정(명세 7.6)은 이름 묶음 폴더 한 곳에만 둔다
  searchFiles(out, config);
  // 외부 라이브러리 라이선스 고지(MIT·ISC는 복제본에 고지를 함께 두라고 한다)
  const notices = await thirdPartyNotices();
  fs.writeFileSync(path.join(out, 'third-party-notices.txt'), notices);
  // 손님 지침 지문 목록(작업기록 3.47): 이 미러를 만들 때 알려진 지문을 낸다. 미러는 가게 명의 계정에 따로 올라가므로
  // 지침 배포 페이지와 다른 곳에 둔 지문이 된다. 대조는 site/verify-guide.mjs가 한다.
  fs.writeFileSync(path.join(out, GUIDE_PATH.slice(1)), JSON.stringify(guideManifest(knownFingerprints(bdir), brand), null, 2));
  const photos = {};
  if (photosDir && fs.existsSync(photosDir)) {
    fs.mkdirSync(path.join(out, 'photos'), { recursive: true });
    for (const f of fs.readdirSync(photosDir)) {
      const buf = fs.readFileSync(path.join(photosDir, f));
      const h = crypto.createHash('sha256').update(buf).digest('hex');
      fs.writeFileSync(path.join(out, 'photos', h), buf);
      photos[f] = `sha256-${h}`;
    }
  }
  // 가게 감시 ②(작업기록 3.45): 예약 실행 Worker 묶음. 미러와 같은 설정을 넣어 만들고, 등록 스킬이 같은 로그인으로 올린다.
  // 매일 00:00 UTC(한국 09:00)에 한 번 돈다. 경로가 없는 예약 실행 전용이라 workers.dev 주소를 쓰지 않는다.
  let watch = null;
  if (config) watch = await buildWatch({ config, brand, out: path.join(path.dirname(out), 'dist-watch'), notices });
  if (!quiet) {
    console.log(`미러 묶음: ${out}`);
    if (watch) console.log(`가게 감시 Worker 묶음: ${watch} (매일 한국 09:00, npx wrangler deploy)`);
    for (const [f, h] of Object.entries(photos)) console.log(`  사진 ${f} → 메뉴 본문의 img 값 "${h}"`);
  }
  const pageHash = JSON.parse(fs.readFileSync(path.join(out, 'page-build.json'), 'utf8')).hash;
  if (!quiet) console.log(`주문 페이지 빌드 해시(pageHash): ${pageHash}`);
  return { out, photos, watch, brand, pageHash };
}

/** 가게 감시 Worker 이름(계정 안에서 겹치지 않게 이름 묶음과 가게번호를 붙인다). */
/** 가게 감시 Worker 묶음. 설정에 가게번호가 있으면 묶어 넣고, 없으면(미리 빌드해 나눠 주는 판) Worker 변수 MIRROR_URL에서 읽는다. */
export async function buildWatch({ config = {}, brand, out, notices }) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const baked = mirrorStores(config).length ? config : {};
  await build({ entryPoints: [path.join(ROOT, 'mirror', 'watch-worker.js')], outfile: path.join(out, 'worker.js'), bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, logLevel: 'error', define: { __ZO_CONFIG__: JSON.stringify(baked), __ZO_BRAND__: JSON.stringify(baked === config ? brand : {}) } });
  if (notices) fs.writeFileSync(path.join(out, 'third-party-notices.txt'), notices);
  const generic = baked !== config;
  fs.writeFileSync(path.join(out, 'wrangler.toml'), [
    '# 가게 감시 Worker(작업기록 3.45). 이 폴더에서 npx wrangler deploy 로 올린다(미러와 같은 Cloudflare 계정).',
    '# 예약 실행을 쓰려면 계정에 workers.dev 하위 도메인이 있어야 한다(대시보드에서 Workers 메뉴를 한 번 열면 생긴다).',
    `name = "${generic ? 'store-watch' : watchWorkerName(config, brand)}"`,
    'main = "worker.js"',
    'compatibility_date = "2026-11-01"',
    'workers_dev = false',
    ...(generic ? ['[vars]', '# 가게 미러 주소(https://…pages.dev). 감시 Worker가 여기서 mirror.json을 읽는다.', 'MIRROR_URL = "https://(가게 미러 주소)"'] : []),
    '[triggers]',
    'crons = ["0 0 * * *"]',
    '',
  ].join('\n'));
  return out;
}

export function watchWorkerName(config, brand) {
  return `${brand.skillName || 'store'}-watch-${mirrorStores(config).join('-')}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const cfgPath = process.argv[2];
  const config = cfgPath ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : undefined;
  await buildMirror({ config, photosDir: process.argv[3] });
}
