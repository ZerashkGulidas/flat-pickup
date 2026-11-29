// 노출 시험 사이트를 만든다(명세 7.8). 결과: site/dist/(올릴 폴더), site/out/(손님 지침 파일).
// 사용: node site/build.mjs [--base https://이름.pages.dev] [--record] [--guide-only]
//   --record: 손님 지침이 바뀌었으면 그 지문을 이름 묶음의 guide-fingerprints.json에 한 줄 더한다(작업기록 3.47, 지침 지문).
//   --guide-only: 손님 지침(out/)만 만든다. 시험 가게가 없는 이름 묶음(리허설판)에 쓴다.
// 이름 묶음은 lib/brand.mjs가 고른다(기본 site/, ZO_BRAND_DIR=brands/flat-pickup이면 리허설판, 작업기록 3.50).
// Cloudflare Pages에서는 _worker.js(미러 함수)가 요청 주소를 기준으로 가게 페이지를 그리므로 --base가 없어도 된다.
// --base(또는 site.config.json의 baseUrl)는 함수를 못 쓰는 호스팅용 정적 판과 IndexNow 제출에만 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderStorePage, renderJsShell, renderIndex, storeSitemap, storePath, robotsTxt } from './render.mjs';
import { guideFiles, sha256Sums, isRecorded, recordFingerprint, knownFingerprints, fingerprintsFile } from './guide.mjs';
import { brandPath, brandDir } from '../lib/brand.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const readJson = (f) => JSON.parse(fs.readFileSync(brandPath(f), 'utf8'));

export function loadSite(baseOverride, { needStore = true } = {}) {
  const brand = readJson('brand.json');
  const config = readJson('site.config.json');
  if (baseOverride) config.baseUrl = baseOverride;
  config.baseUrl = config.baseUrl.replace(/\/$/, '');
  const store = needStore ? readJson('test-store.json') : null;
  return { brand, config, store };
}

// IndexNow로 알릴 주소: 그 가게 페이지만(명세 7.3). 대조판은 색인에서 뺀다.
export function storeUrls(config, store) {
  return [config.baseUrl + storePath(store)];
}

function robots(config) {
  return robotsTxt({ allowTrainingBots: config.allowTrainingBots, intro: '노출 시험 사이트. 검색봇과 사용자 요청 봇을 허용한다(명세 7.2).', setting: 'site.config.json의 allowTrainingBots' });
}

// Cloudflare Pages의 _worker.js: render.mjs와 mirror.mjs를 한 파일로 묶는다(끌어다 놓기 배포는 파일 하나만 받는다).
function workerSource(brand, store) {
  const render = fs.readFileSync(path.join(HERE, 'render.mjs'), 'utf8');
  const mirror = fs.readFileSync(path.join(HERE, 'mirror.mjs'), 'utf8').replace(/^import .*;\r?\n/gm, '');
  return `// 자동 생성 파일(node site/build.mjs). 고치려면 site/render.mjs, site/mirror.mjs를 고친다.
${render}
${mirror}
const BRAND = ${JSON.stringify(brand)};
// 시험판 데이터 원천: 스냅숏. 실제 미러는 여기서 체인(StoreRegistry)을 읽는다(명세 2.7).
const STORES = ${JSON.stringify({ [store.storeId]: store })};
export default createMirror({ brand: BRAND, loadStore: async (id) => STORES[id] || null });
`;
}

// 손님 지침에 박아 둘 정품 레지스트리(작업기록 3.36 제안 1·3.38). 지침은 페이지가 알려 주는 레지스트리를 믿지 않는다.
// site.config.json의 registryDeployment가 가리키는 배포 기록(code/deployments)에서 체인 ID와 주소를 가져온다.
export function skillVars(brand, config) {
  const dep = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'deployments', `${config.registryDeployment}.json`), 'utf8'));
  return { ...brand, chainId: dep.chainId, registry: dep.registry, network: dep.network };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** 손님 지침(명세 7.4)과 지문. 이름은 brand.json에서, 정품 레지스트리는 배포 기록에서 가져온다. */
export function buildGuide({ brand, config, outSkill = path.join(HERE, 'out'), record = false }) {
  fs.rmSync(outSkill, { recursive: true, force: true });
  const vars = skillVars(brand, config);
  const guide = guideFiles(vars);
  for (const [p, t] of Object.entries(guide)) write(path.join(outSkill, p), t);
  write(path.join(outSkill, 'SHA256SUMS'), sha256Sums(guide));
  if (record) recordFingerprint(guide, { date: new Date().toISOString().slice(0, 10), chainId: vars.chainId, registry: vars.registry });
  return { guide, vars, recorded: isRecorded(guide, knownFingerprints()) };
}

// 지침 출력: 기본 이름 묶음은 site/out/, 다른 묶음(리허설판)은 그 폴더의 out/(본 지침을 덮어쓰지 않게).
const defaultOutSkill = () => (brandDir() === path.join(HERE) ? path.join(HERE, 'out') : path.join(brandDir(), 'out'));
export function build({ base, out = path.join(HERE, 'dist'), outSkill = defaultOutSkill(), quiet = false, record = false, guideOnly = false } = {}) {
  const { brand, config, store } = loadSite(base, { needStore: !guideOnly });
  if (guideOnly) {
    const { guide, recorded } = buildGuide({ brand, config, outSkill, record });
    if (!quiet) {
      console.log(`손님 지침(${brand.name}, 이름 묶음 ${path.relative(process.cwd(), brandDir()) || '.'}): ${path.relative(process.cwd(), outSkill)}/skill/${brand.skillName}/SKILL.md, instructions.txt, SHA256SUMS`);
      console.log(recorded ? `  지침 지문: ${path.relative(process.cwd(), fingerprintsFile())}에 기록돼 있다` : '  지침 지문: 기록되지 않은 새 지침이다. 공개할 지침이면 --record로 기록한다');
    }
    return { brand, config, out: null, guide, recorded };
  }
  fs.rmSync(out, { recursive: true, force: true });
  const w = (p, t) => write(path.join(out, p), t);

  w('_worker.js', workerSource(brand, store));
  w('index.html', renderIndex(brand));
  // 정적 판: 함수를 못 쓰는 호스팅(GitHub Pages 등)용. Cloudflare에서는 _worker.js가 먼저 받아 그린다.
  w(path.join(storePath(store), 'index.html'), renderStorePage(brand, config, store));
  w(path.join(storePath(store), 'sitemap.xml'), storeSitemap(config, store));
  w(`js/${store.storeId}/index.html`, renderJsShell(brand, store));
  w('assets/render.mjs', fs.readFileSync(path.join(HERE, 'render.mjs'), 'utf8'));
  w('data/brand.json', JSON.stringify(brand));
  w(`data/${store.storeId}.json`, JSON.stringify(store));
  w('robots.txt', robots(config));
  if (config.indexNowKey) w(`${config.indexNowKey}.txt`, config.indexNowKey);
  w('404.html', `<!doctype html><html lang="ko"><meta charset="utf-8"><title>없는 주소</title><p>없는 주소입니다. 이 사이트에는 가게 목록이 없습니다.</p></html>`);

  // 손님 쪽 지침(명세 7.4). 이름은 brand.json에서 가져온다(명세 7.6). 결정적으로 만들고 지문(SHA256SUMS)을 함께 낸다(guide.mjs).
  const { guide, recorded } = buildGuide({ brand, config, outSkill, record });

  if (!quiet) {
    console.log(`만들었습니다: ${path.relative(process.cwd(), out)}/`);
    console.log(`  _worker.js(미러 함수): 가게 페이지 /s/${store.storeId}/와 가게별 sitemap /s/${store.storeId}/sitemap.xml을 요청 때 그린다`);
    console.log(`  대조판 /js/${store.storeId}/(색인 제외), robots.txt(전체 sitemap 없음), IndexNow 키 파일(${config.indexNowKey}.txt)`);
    console.log(`  정적 판 주소 기준(함수를 못 쓰는 호스팅용): ${config.baseUrl}`);
    const seo = store.menu.seo || {};
    console.log(`  구글 소유 확인 값(test-store.json의 menu.seo.google): ${seo.google ? '있음' : '없음'}`);
    console.log(`손님 지침: ${path.relative(process.cwd(), outSkill)}/skill/${brand.skillName}/SKILL.md, ${path.relative(process.cwd(), outSkill)}/instructions.txt, 지문 SHA256SUMS`);
    console.log(recorded ? '  지침 지문: site/guide-fingerprints.json에 기록돼 있다' : '  지침 지문: 기록되지 않은 새 지침이다. 공개할 지침이면 --record로 기록한다(가게 미러가 이 목록을 낸다)');
    console.log('다음: dist 폴더를 Cloudflare Pages에 올립니다(노출_시험.md 2장).');
  }
  return { brand, config, store, out, guide, recorded };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--base');
  build({ base: i > 0 ? process.argv[i + 1] : undefined, record: process.argv.includes('--record'), guideOnly: process.argv.includes('--guide-only') });
}
