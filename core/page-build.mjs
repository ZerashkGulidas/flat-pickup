// 주문 페이지 빌드 목록과 해시(명세 2.7·8.2 pageHash, 작업기록 3.29·3.52). 브라우저·Node·Workers 공용.
// - 목록: 미러가 정적 파일로 내는 주문 페이지·가게 웹앱 빌드 결과(HTML, 스크립트, 스타일, 매니페스트, 대화 안 카드)의 SHA-256.
//   미러마다 다른 파일(mirror.json, brand.json, 사진, robots.txt, 404.html, IndexNow 키, 지침 지문 목록)은 넣지 않는다.
//   미러 함수(_worker.js)는 밖에서 받아 볼 수 없어 넣지 않는다. 손님 서명을 만드는 코드는 정적 스크립트(order.js·store.js)에 있다.
// - 해시: "sha256  경로\n"을 경로 순으로 이은 글의 SHA-256. 같은 커밋·같은 잠금 파일·같은 이름 묶음이면 누가 빌드해도 같다.
// - 가게는 이 해시를 setPageHash로 체인에 약속한다(처음은 바로, 바꾸면 7일 뒤). 누구나 site/verify-page.mjs로 미러 파일과 대조한다.
import { sha256 } from '@noble/hashes/sha256';

export const PAGE_BUILD_PATH = '/page-build.json';
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = (bytes) => hex(sha256(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes)));

export function manifestText(files) {
  return Object.keys(files).sort().map((p) => `${files[p]}  ${p}\n`).join('');
}
/** 0x로 시작하는 bytes32 */
export function pageHashOfFiles(files) {
  return '0x' + sha256Hex(manifestText(files));
}

/** 미러에서 목록과 파일을 받아 다시 계산한다. fetchFile(path) → ArrayBuffer. 돌려주는 값: { hash, declared, bad[] } */
export async function recomputePageBuild(fetchJson, fetchFile) {
  const declared = await fetchJson(PAGE_BUILD_PATH);
  const files = {};
  const bad = [];
  for (const p of Object.keys(declared.files || {}).sort()) {
    try {
      files[p] = sha256Hex(await fetchFile(p));
      if (files[p] !== declared.files[p]) bad.push(p);
    } catch { bad.push(p); }
  }
  return { hash: pageHashOfFiles(files), declared, bad };
}

const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '');
/** 확인 항목 "페이지 버전"의 글(명세 7.5). chain: readStore().pageHash, computed: 이 미러 파일로 다시 계산한 해시(없으면 null). */
export function pageVersionText(chain, computed, nowSec, fmt = (t) => new Date(t * 1000).toISOString().slice(0, 10)) {
  if (!chain?.current) return { ok: null, text: '가게가 체인에 페이지 버전을 약속하지 않았다(확인 못 함)' };
  const parts = [];
  let ok = null;
  if (computed) {
    ok = computed.toLowerCase() === chain.current.toLowerCase();
    parts.push(ok ? `페이지 버전 일치(${short(chain.current)})` : `페이지 버전 불일치: 체인 ${short(chain.current)}, 이 미러 ${short(computed)}`);
  } else parts.push(`가게가 약속한 페이지 버전 ${short(chain.current)}(이 미러 파일과 대조 못 함)`);
  if (chain.since) {
    const days = Math.floor((nowSec - chain.since) / 86400);
    parts.push(days < 7 ? `최근 변경 ${days}일 전` : `${fmt(chain.since)}부터 그대로`);
  }
  if (chain.pendingAt) parts.push(`${fmt(chain.pendingAt)}에 바뀔 예정`);
  return { ok, text: parts.join(', ') };
}
