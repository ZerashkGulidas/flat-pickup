// 가게 감시 Worker(mirror/watch-worker.js, 작업기록 3.45)를 Cloudflare API로 올리고 매일 한국 09:00 예약 실행을 건다.
// 실제 가게는 등록 스킬이 `npx wrangler deploy`(mirror/dist-watch/wrangler.toml)로 올린다. 이 클라우드 환경에서는 wrangler 대신 이 스크립트를 쓴다.
//
//   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… NODE_USE_ENV_PROXY=1 node scripts/deploy-watch-cf.mjs [mirror/dist-watch] [--dry-run]
//
// 토큰에 Account 권한 "Workers Scripts: Edit"가 있어야 한다. 묶음(dist-watch)은 build-mirror.mjs가 미러와 같은 설정·이름으로 만든다.
// 경로 없는 예약 실행 전용이라 workers.dev 주소를 끈다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../lib/common.mjs';
import { cf } from './deploy-mirror-cf.mjs';

/** wrangler.toml에서 이름·호환 날짜·예약 실행을 읽는다(build-mirror.mjs가 쓴 단순한 형식만). */
export function readWatchBundle(dir = path.join(ROOT, 'mirror', 'dist-watch')) {
  const toml = fs.readFileSync(path.join(dir, 'wrangler.toml'), 'utf8');
  const name = /^name = "([^"]+)"/m.exec(toml)?.[1];
  const compat = /^compatibility_date = "([^"]+)"/m.exec(toml)?.[1];
  const crons = JSON.parse(/^crons = (\[.*\])/m.exec(toml)?.[1] || '[]');
  const mirrorUrl = /^MIRROR_URL = "([^"]+)"/m.exec(toml)?.[1];
  if (!name || !compat || !crons.length) throw new Error('wrangler.toml에서 name·compatibility_date·crons를 읽지 못했습니다');
  return { name, compat, crons, mirrorUrl, code: fs.readFileSync(path.join(dir, 'worker.js'), 'utf8') };
}

export async function deployWatch(dir, { dryRun = false, mirrorUrl, name } = {}) {
  const w = readWatchBundle(dir);
  if (name) w.name = name;
  if (mirrorUrl) w.mirrorUrl = mirrorUrl;
  if (w.mirrorUrl && !/^https:\/\/[^(]+$/.test(w.mirrorUrl)) throw new Error('MIRROR_URL에 가게 미러 주소(https://…)를 넣으세요');
  console.log(`가게 감시 Worker ${w.name}: ${(w.code.length / 1e3).toFixed(0)}KB, 예약 실행 ${w.crons.join(', ')}(UTC)`);
  if (dryRun) return w;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID || (await cf('/accounts?per_page=2'))[0]?.id;
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ main_module: 'worker.js', compatibility_date: w.compat, bindings: w.mirrorUrl ? [{ type: 'plain_text', name: 'MIRROR_URL', text: w.mirrorUrl }] : [] })], { type: 'application/json' }));
  form.append('worker.js', new Blob([w.code], { type: 'application/javascript+module' }), 'worker.js');
  await cf(`/accounts/${account}/workers/scripts/${w.name}`, { method: 'PUT', body: form });
  await cf(`/accounts/${account}/workers/scripts/${w.name}/schedules`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(w.crons.map((cron) => ({ cron }))) });
  try {
    await cf(`/accounts/${account}/workers/scripts/${w.name}/subdomain`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  } catch (e) { console.log(`  workers.dev 주소 끄기: ${e.message.slice(0, 120)} (계정에 workers.dev 하위 도메인이 없으면 원래 꺼져 있다)`); }
  const sched = await cf(`/accounts/${account}/workers/scripts/${w.name}/schedules`);
  console.log(`올렸습니다. 예약 실행: ${JSON.stringify(sched.schedules?.map((s) => s.cron) || sched)}`);
  return w;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
  const mirrorUrl = opt('--mirror-url');
  const name = opt('--name');
  const args = argv.filter((a) => a !== '--dry-run');
  await deployWatch(args[0] ? path.resolve(args[0]) : undefined, { dryRun: process.argv.includes('--dry-run'), mirrorUrl, name });
}
