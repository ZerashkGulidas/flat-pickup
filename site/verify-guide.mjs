// 손님 지침 지문 대조 도구(명세 7.4·8.2, 작업기록 3.47). 지침 밖에서 돈다.
// 받은 지침 파일의 SHA-256이 가게 미러들이 낸 지문 목록(/guide-fingerprints.json)에 있는지 본다.
// 사용: node site/verify-guide.mjs (지침 파일...) --mirror https://가게1.pages.dev --mirror https://가게2.pages.dev [--min 2]
//   이 환경처럼 프록시를 쓰는 곳에서는 NODE_USE_ENV_PROXY=1 을 붙인다.
// 결과: 미러마다 "안다(기록 날짜)" / "모른다" / "읽지 못함". 종료 코드 0 = 모든 파일을 min곳 이상이 안다,
//       1 = 어느 미러도 모르는 파일이 있다(변형 지침일 수 있다), 2 = 아는 곳이 min보다 적다(새 지침이면 며칠 뒤 다시 본다).
// 한계(작업기록 3.46): 저장소 원본 자체가 오염되면 정직한 미러도 그 지문을 낸다. 새로 나온 지침은 그 뒤에 만든 미러만 안다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, GUIDE_PATH } from './guide.mjs';

/** files: { 이름: 내용(문자열·Buffer) }, mirrors: 주소 목록. 돌려주는 값: { code, rows: [{ file, hash, known: [{ mirror, date }], unknown: [...], failed: [...] }] } */
export async function verifyGuide({ files, mirrors, min = 1, fetchFn = fetch }) {
  const lists = await Promise.all(mirrors.map(async (m) => {
    const base = m.replace(/\/$/, '');
    try {
      const r = await fetchFn(`${base}${GUIDE_PATH}`, { headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!Array.isArray(j.versions)) throw new Error('형식이 다르다');
      return { mirror: base, versions: j.versions };
    } catch (e) { return { mirror: base, error: e.message }; }
  }));
  const rows = Object.entries(files).map(([file, text]) => {
    const hash = sha256(text);
    const row = { file, hash, known: [], unknown: [], failed: [] };
    for (const l of lists) {
      if (l.error) { row.failed.push({ mirror: l.mirror, error: l.error }); continue; }
      const v = l.versions.find((x) => Object.values(x.files || {}).includes(hash));
      if (v) row.known.push({ mirror: l.mirror, date: v.date }); else row.unknown.push(l.mirror);
    }
    return row;
  });
  const code = rows.some((r) => r.known.length === 0 && r.unknown.length > 0) ? 1 : rows.some((r) => r.known.length < min) ? 2 : 0;
  return { code, rows };
}

export function report({ code, rows }, min) {
  const out = [];
  for (const r of rows) {
    out.push(`${r.file}\n  SHA-256 ${r.hash}`);
    for (const k of r.known) out.push(`  안다: ${k.mirror} (기록 ${k.date})`);
    for (const u of r.unknown) out.push(`  모른다: ${u}`);
    for (const f of r.failed) out.push(`  읽지 못함: ${f.mirror} (${f.error})`);
  }
  out.push(code === 0 ? `판정: 모든 파일을 ${min}곳 이상의 미러가 안다.`
    : code === 1 ? '판정: 어느 미러도 모르는 지침 파일이 있다. 누가 고친 변형 지침일 수 있다. 다른 경로에서 지침을 다시 받아 대조하고, 같으면 공개 이슈로 알린다.'
    : `판정: 아는 미러가 ${min}곳보다 적다. 막 나온 지침이면 그 뒤에 만든 미러가 생길 때 다시 대조한다.`);
  return out.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const mirrors = [], paths = [];
  let min = 1;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mirror') mirrors.push(args[++i]);
    else if (args[i] === '--min') min = Number(args[++i]);
    else paths.push(args[i]);
  }
  if (!paths.length || !mirrors.length) {
    console.error('사용: node site/verify-guide.mjs (지침 파일...) --mirror https://가게1 [--mirror https://가게2] [--min 2]');
    process.exit(64);
  }
  const files = Object.fromEntries(paths.map((p) => [p, fs.readFileSync(p)]));
  const res = await verifyGuide({ files, mirrors, min });
  console.log(report(res, min));
  process.exit(res.code);
}
