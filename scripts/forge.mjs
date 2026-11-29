// forge 실행기. Windows는 forge가 정식 solc 0.8.30을 받아 쓰고,
// 그 밖(이 저장소의 개발 환경처럼 solc 다운로드가 막힌 곳)은 npm solc 래퍼(scripts/solc.mjs)를 쓴다.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
if (process.platform !== 'win32' && !env.FOUNDRY_SOLC) {
  env.FOUNDRY_SOLC = path.join(root, 'scripts', 'solc.mjs');
  env.FOUNDRY_OFFLINE = 'true';
}
const r = spawnSync(process.execPath, [path.join(root, 'node_modules', '@foundry-rs', 'forge', 'bin.mjs'), ...process.argv.slice(2)], {
  cwd: path.join(root, 'contracts'), env, stdio: 'inherit',
});
process.exit(r.status ?? 1);
