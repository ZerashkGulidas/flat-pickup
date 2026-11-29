// 봇 점검(명세 7.3 1번, 노출 시험 E2). 검색·에이전트 봇 이름으로 페이지를 받아 막히는지 본다.
// 사용: node site/bot-check.mjs https://이름.pages.dev
// 주의: 봇 이름(user-agent)만 흉내 낸다. Cloudflare 같은 곳은 진짜 봇을 IP로도 가리므로,
// 여기서 통과해도 실제 봇이 막힐 수 있고 그 반대도 있다. 실제 확인은 E1(AI에게 주소를 주고 읽히기)이다.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOTS, won, storePath } from './render.mjs';
import { loadSite } from './build.mjs';

export function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

// 메뉴 이름과 가격이 모두 글로 들어 있어야 "메뉴 글 있음"이다.
export function menuMarkers(store) {
  return store.menu.items.flatMap((it) => [it.name, won(store.prices[it.id])]);
}

export function countMarkers(text, markers) {
  return markers.filter((m) => text.includes(m)).length;
}

// robots.txt 해석(RFC 9309의 기본 규칙): 이름이 맞는 그룹(없으면 *)에서 가장 긴 규칙이 이긴다. 같으면 Allow.
export function robotsAllows(robotsText, token, urlPath) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of robotsText.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if (key === 'allow' || key === 'disallow') {
      if (cur) cur.rules.push({ allow: key === 'allow', path: val });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  const t = token.toLowerCase();
  let picked = groups.filter((g) => g.agents.includes(t));
  if (!picked.length) picked = groups.filter((g) => g.agents.includes('*'));
  const rules = picked.flatMap((g) => g.rules).filter((r) => r.path !== '');
  // "*"는 아무 글자, 끝의 "$"는 경로 끝.
  const toRe = (p) => {
    const anchored = p.endsWith('$');
    const body = (anchored ? p.slice(0, -1) : p).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp('^' + body + (anchored ? '$' : ''));
  };
  let best = null;
  for (const r of rules) {
    if (toRe(r.path).test(urlPath)) {
      if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
    }
  }
  return best ? best.allow : true;
}

async function get(url, ua) {
  try {
    const res = await fetch(url, { headers: ua ? { 'user-agent': ua } : {}, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  } catch (e) {
    return { status: 0, headers: new Headers(), text: '', error: e.cause?.code || e.name || String(e) };
  }
}

// store: 메뉴 글을 셀 가게 데이터(없으면 시험 가게 test-store.json). control=false: 대조판(/js/) 없는 실제 미러(리허설판 등).
export async function runCheck(baseUrl, { quiet = false, store: given, control = true } = {}) {
  const base = baseUrl.replace(/\/$/, '');
  const { store } = given ? { store: given } : loadSite(base);
  const markers = menuMarkers(store);
  const htmlPath = storePath(store);
  const jsPath = `/js/${store.storeId}/`;
  const say = (...a) => { if (!quiet) console.log(...a); };

  const robots = await get(base + '/robots.txt');
  const foreign = robots.text && !robots.text.includes('# 노출 시험 사이트') && !robots.text.includes('# 가게 미러');
  const extra = /cloudflare|content-signal/i.test(robots.text);
  say(`robots.txt: 상태 ${robots.status}${robots.error ? ` (${robots.error})` : ''}${foreign ? ', 내용이 우리가 올린 파일과 다름' : ''}${extra ? ', Cloudflare가 덧붙인 문구가 보임' : ''}`);

  // 실제 방식 점검(명세 7.3): 미러 함수가 그렸나, 가게별 sitemap만 있나, 대조판은 색인 제외인가.
  const page = await get(base + htmlPath);
  const rendered = page.headers.get('x-mirror-render') || page.headers.get('x-flat-pickup-render'); // 옛 이름은 2026-11-28에 올린 1단계 시험 사이트
  const storeMap = await get(base + htmlPath + 'sitemap.xml');
  const rootMap = await get(base + '/sitemap.xml');
  const jsPage = control ? await get(base + jsPath) : { text: '' };
  const structure = {
    mirror: rendered === 'mirror',
    storeSitemap: storeMap.status === 200 && storeMap.text.includes(`<loc>${base}${htmlPath}</loc>`),
    noRootSitemap: rootMap.status === 404,
    noSitemapInRobots: !/^\s*sitemap\s*:/im.test(robots.text),
    ...(control ? { jsNoindex: /<meta name="robots" content="noindex">/.test(jsPage.text) } : {}),
  };
  say(`가게 페이지를 그린 곳: ${structure.mirror ? '미러 함수(_worker.js)' : `정적 파일(미러 함수가 돌지 않음${rendered ? `, 표시 ${rendered}` : ''})`}`);
  say(`가게별 sitemap ${htmlPath}sitemap.xml: ${structure.storeSitemap ? '있음, 가게 주소 1개' : `확인 필요(상태 ${storeMap.status})`}`);
  say(`전체 sitemap /sitemap.xml: ${structure.noRootSitemap ? '없음(정상)' : `있음 또는 확인 필요(상태 ${rootMap.status})`}, robots.txt의 Sitemap 줄: ${structure.noSitemapInRobots ? '없음(정상)' : '있음'}`);
  if (control) say(`대조판 색인 제외(noindex): ${structure.jsNoindex ? '있음' : '없음'}`);

  const rows = [];
  for (const bot of BOTS) {
    const allowed = robots.status === 200 ? robotsAllows(robots.text, bot.token, htmlPath) : null;
    if (bot.kind === 'training') { rows.push({ bot, allowed }); continue; }
    const a = await get(base + htmlPath, bot.ua);
    const b = control ? await get(base + jsPath, bot.ua) : { status: 0, error: '대조판 없음', text: '' };
    rows.push({
      bot, allowed,
      html: { status: a.status, error: a.error, found: countMarkers(visibleText(a.text), markers) },
      js: { status: b.status, error: b.error, found: countMarkers(visibleText(b.text), markers) },
    });
  }

  const kindName = { search: '검색', user: '사용자 요청', training: '학습' };
  const yn = (v) => (v === null ? '모름' : v ? '허용' : '차단');
  const st = (r) => (r.status ? String(r.status) : `실패(${r.error})`);
  say(`\n| 봇 | 종류 | robots | HTML판 ${htmlPath} | 메뉴 글 | 대조판 ${jsPath} | 메뉴 글 |`);
  say('|---|---|---|---|---|---|---|');
  for (const r of rows) {
    if (!r.html) { say(`| ${r.bot.token} | ${kindName[r.bot.kind]} | ${yn(r.allowed)} | - | - | - | - |`); continue; }
    say(`| ${r.bot.token} | ${kindName[r.bot.kind]} | ${yn(r.allowed)} | ${st(r.html)} | ${r.html.found}/${markers.length} | ${st(r.js)} | ${r.js.found}/${markers.length} |`);
  }

  const fetchRows = rows.filter((r) => r.html);
  const pass = robots.status === 200 && fetchRows.every((r) => r.allowed && r.html.status === 200 && r.html.found === markers.length);
  say(`\nE2 판정: ${pass ? '통과' : '확인 필요'} (모든 검색·사용자 요청 봇이 robots 허용, HTML판 200, 메뉴 글 ${markers.length}개 모두)`);
  const structureOk = Object.values(structure).every(Boolean);
  say(`실제 방식 구조: ${structureOk ? '맞음' : '확인 필요'} (미러 함수, 가게별 sitemap만, 대조판 색인 제외)`);
  say('대조판의 메뉴 글이 0이면 정상이다. 스크립트를 실행하지 않는 봇에게는 "불러오는 중…"만 보인다.');
  return { pass, structureOk, structure, rows, robots, markers };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.argv[2];
  if (!url) { console.error('사용: node site/bot-check.mjs https://이름.pages.dev'); process.exit(2); }
  runCheck(url).catch((e) => { console.error(e); process.exit(1); });
}
