// Cloudflare Pages가 정적 파일 주소를 고르는 규칙(2차, developers.cloudflare.com/pages/configuration/serving-pages).
// 파일이 있으면 그 파일, 없으면 "이름.html", "이름/index.html" 순이다. 그래서 /는 index.html, /store는 store.html이다.
// 못 찾으면 null(→ 404, 404.html이 있으면 그 내용). 로컬 흉내(pages-assets.mjs)와 파일을 품은 시험 미러(embedded-assets.mjs)가 같이 쓴다.
// fs를 쓰지 않는다(Workers에서도 돈다).
export function resolveAsset(p, has) {
  if (has(p)) return p;
  if (p.endsWith('/')) return has(p + 'index.html') ? p + 'index.html' : null;
  if (has(p + '.html')) return p + '.html';
  if (has(p + '/index.html')) return p + '/index.html';
  return null;
}
