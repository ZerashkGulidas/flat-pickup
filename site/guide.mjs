// 손님 지침 파일과 지문(명세 7.4·8.2, 작업기록 3.46·3.47 "지침 지문 최소형").
// - 지침 파일은 결정적으로 만든다: 같은 커밋·같은 배포 기록이면 누가 만들어도 바이트가 같다(줄바꿈 LF, UTF-8, BOM 없음, 날짜 없음).
// - 지문은 배포 경로와 다른 곳에 둔다: 가게 미러가 빌드 때 아는 지문 목록을 /guide-fingerprints.json으로 낸다(scripts/build-mirror.mjs).
//   미러는 가게 명의 계정에 따로 올라가므로, 나중에 저장소나 지침 배포 페이지가 바뀌어도 이미 올라간 미러의 목록은 그대로다.
// - 대조는 지침 밖의 도구가 한다(site/verify-guide.mjs). 지침이 스스로를 검사하게 하지 않는다. 고친 지침은 그 검사 문장부터 지운다.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { brandPath } from '../lib/brand.mjs';
import { josa } from './render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 지문 기록은 이름 묶음마다 따로 둔다(lib/brand.mjs). 한 이름의 지문이 다른 이름의 기록에 섞이지 않게 한다(작업기록 3.50).
export const fingerprintsFile = (dir) => brandPath('guide-fingerprints.json', dir);
export const FINGERPRINTS = fingerprintsFile();
export const GUIDE_PATH = '/guide-fingerprints.json'; // 미러가 지문 목록을 내는 주소

const norm = (t) => t.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n*$/, '\n');

/** {{키}}를 값으로, {{키:조사}}를 값 + 받침에 맞는 조사로 채운다(예: {{keyword:가}} → 플랫픽업이, 플랫픽업이). */
export function fill(template, vars) {
  return template.replace(/\{\{(\w+)(?::([가-힣]+))?\}\}/g, (m, k, p) => (k in vars ? `${vars[k]}${p ? josa(vars[k], p) : ''}` : m));
}

/** 지침 파일 두 개(Claude 스킬, 붙여 넣기용 글). 키는 out/ 아래 경로다. */
export function guideFiles(vars) {
  const t = (f) => fs.readFileSync(path.join(HERE, 'skill', f), 'utf8');
  return {
    [`skill/${vars.skillName}/SKILL.md`]: norm(fill(t('SKILL.template.md'), vars)),
    'instructions.txt': norm(fill(t('instructions.template.txt'), vars)),
  };
}

export const sha256 = (text) => crypto.createHash('sha256').update(typeof text === 'string' ? Buffer.from(text, 'utf8') : text).digest('hex');

/** sha256sum -c 형식("해시  경로"), 경로 순. */
export function sha256Sums(files) {
  return Object.keys(files).sort().map((p) => `${sha256(files[p])}  ${p}\n`).join('');
}

/** 저장소에 기록된 지문 목록. 지침이 바뀌면 node site/build.mjs --record 로 한 줄 더한다(지우지 않는다). */
export function knownFingerprints(dir) {
  try { return JSON.parse(fs.readFileSync(fingerprintsFile(dir), 'utf8')); } catch { return { versions: [] }; }
}

/** 이번 빌드의 지문이 목록에 있나. */
export function isRecorded(files, known = knownFingerprints()) {
  const want = Object.fromEntries(Object.entries(files).map(([p, t]) => [p, sha256(t)]));
  return known.versions.some((v) => Object.keys(want).every((p) => v.files?.[p] === want[p]));
}

export function recordFingerprint(files, { date, chainId, registry }, dir) {
  const known = knownFingerprints(dir);
  if (isRecorded(files, known)) return false;
  known.versions.push({ date, chainId, registry, files: Object.fromEntries(Object.keys(files).sort().map((p) => [p, sha256(files[p])])) });
  const note = known.note || '손님 지침 파일의 SHA-256 목록(명세 7.4). 지침이 바뀔 때마다 한 줄씩 더하고 지우지 않는다. 가게 미러가 빌드 때 이 목록을 /guide-fingerprints.json으로 낸다.';
  fs.writeFileSync(fingerprintsFile(dir), JSON.stringify({ note, versions: known.versions }, null, 2) + '\n');
  return true;
}

/** 미러가 낼 지문 목록(/guide-fingerprints.json). 날짜를 넣지 않아 같은 목록이면 같은 파일이다. */
export function guideManifest(known = knownFingerprints(), brand = {}) {
  return {
    what: `이 미러를 만들 때 알려진 ${brand.name ? `${brand.name} ` : ''}손님 지침 지문(SHA-256). 받은 지침 파일의 SHA-256이 여기에 있는지 대조한다.`,
    howTo: 'node site/verify-guide.mjs (지침 파일) --mirror https://(가게 미러) --mirror https://(다른 가게 미러). 미러는 각 가게 명의 계정에 따로 올라가므로, 지침 배포 페이지가 바뀌어도 이미 올라간 목록은 바뀌지 않는다. 새로 나온 지침은 그 뒤에 만든 미러만 안다.',
    versions: known.versions,
  };
}
