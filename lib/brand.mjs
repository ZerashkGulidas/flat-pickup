// 이름 묶음 고르기(명세 7.6, 작업기록 3.50·3.52). 이름(brand.json), 시험 사이트·지침 설정(site.config.json),
// 지침 지문 기록(guide-fingerprints.json)은 한 폴더에 둔다. 기본 묶음은 code/site/이고,
// ZO_BRAND_DIR=brands/flat-pickup 처럼 다른 폴더를 주면 같은 코드를 그 이름으로 빌드한다(리허설판).
// 코드(app, core, mirror, site/render.mjs)에는 이름을 적지 않는다. 빌드와 미러가 이 폴더의 brand.json만 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BRAND_DIR = path.join(CODE_ROOT, 'site');

/** 지금 고른 이름 묶음 폴더. 인수가 없으면 ZO_BRAND_DIR(저장소 code/ 기준 또는 절대 경로), 그것도 없으면 code/site/. */
export function brandDir(dir = process.env.ZO_BRAND_DIR) {
  return dir ? path.resolve(CODE_ROOT, dir) : DEFAULT_BRAND_DIR;
}
export const brandPath = (file, dir) => path.join(brandDir(dir), file);
export function readBrandJson(file, dir) {
  return JSON.parse(fs.readFileSync(brandPath(file, dir), 'utf8'));
}
export const loadBrand = (dir) => readBrandJson('brand.json', dir);

/** {{키}}를 brand.json 값으로 채운다(정적 HTML·매니페스트용). 이름에 HTML 특수문자가 있으면 거부한다. */
export function fillBrand(text, brand) {
  return text.replace(/\{\{(name|nameEn|keyword|tagline|skillName)\}\}/g, (_, k) => {
    const v = String(brand[k] ?? '');
    if (/[<>&"']/.test(v)) throw new Error(`brand.json의 ${k}에 쓸 수 없는 글자가 있습니다`);
    return v;
  });
}
