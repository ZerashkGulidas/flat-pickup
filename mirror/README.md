# 가게 미러 안내 (MVP 초안)

가게가 자기 명의로 한 번 올려 두는 파일 묶음이다. 주문 페이지(손님), 가게 웹앱(사장님), 에이전트용 글 페이지와 MCP 주소가 들어 있다. 플랫픽업이 운영하는 서버는 없다(작업기록 3.25·6.5). 이 안내는 MVP 초안이다. Cloudflare Pages 실제 배포는 시험넷(Base Sepolia)에서 해 봤다: 시험 미러(작업기록 3.32)와, 사장 역할이 휴대폰으로 zip을 대시보드에 올린 리허설 가게 1(작업기록 3.64). 메인넷 배포는 아직 없다.

## 1. 묶음 만들기

```
cd code
npm install
node scripts/build-mirror.mjs mirror.json 사진폴더
```

- 결과는 `mirror/dist` 한 폴더다(약 2.4MB).
- `사진폴더`의 파일은 내용 해시(sha256)로 이름이 바뀌어 `photos/`에 들어간다. 출력에 나오는 `sha256-…` 값을 메뉴 본문의 `img`에 넣는다. 주문 페이지는 해시가 맞는 사진만 보여준다.

`mirror.json` 예시(주소는 `deployments/(네트워크).json`에서 가져온다):

```json
{
  "chainId": 8453,
  "rpcs": ["https://mainnet.base.org", "(공개 RPC 2)", "(공개 RPC 3)"],
  "bundlers": ["(번들러 1)", "(번들러 2)"],
  "entryPoint": "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
  "registry": "0x…", "escrow": "0x…", "factory": "0x…", "gasFund": "0x…",
  "storeId": 0,
  "hostingOperator": "OO치킨(가게 명의)",
  "allowTrainingBots": true,
  "indexNowKey": "(선택, 영문·숫자 8~128자)"
}
```

- `storeId`(선택): 넣지 않아도 된다. 없으면 미러는 체인의 "이 미러 주소를 처음 적은 가게"(`StoreRegistry.storeByMirror`)를 다룬다. 가게 웹앱이 등록 서명에 이 주소 적기를 함께 넣으므로 다시 올릴 일이 없다(작업기록 3.62). 남이 주소를 먼저 적었거나(선점) 한 미러로 여러 가게를 다룰 때만 `storeId`·`stores`를 적는다.
- 주문 페이지 주소(비상 미러 포함), 결제 링크, 전화, 공식 프로필은 `mirror.json`이 아니라 체인의 보안 칸(명세 2.7 links)에 둔다. 가게 웹앱 등록 화면이 메뉴 초안에서 이 칸을 떼어 `registerWithLinks`로 올리고, 관리 화면에서 바꾸면 7일 뒤 적용된다.
- 미러는 자기 가게번호만 다룬다(명세 7.2 가게별 미러, 작업기록 3.38). 기본은 `storeId` 하나다. 한 미러가 여러 가게를 다뤄야 하면 `"stores": [1, 2]`처럼 목록을 적는다. 목록에 없는 가게번호는 `/s/(번호)/…`와 `/mcp` 모두 404·오류다. 체인의 아무 등록이나 그리면, 같은 상호로 사칭 등록한 가게가 이 미러 도메인과 패스키를 빌린다.
- 번들러(`bundlers`): 공개 묶음은 키가 필요 없는 공개 번들러 두 곳(Pimlico `https://public.pimlico.io/v2/(체인 ID)/rpc` IP당 분당 20회, Candide `https://api.candide.dev/public/v3/(체인 ID)` 초당 10회)을 넣는다. 목록은 `core/bundlers.mjs` 한 곳에 있다. 손님·가게 화면은 앞에서부터 쓰고, 한 곳이 막히거나 거절하면 같은 서명을 다음 곳에 보낸다(인증이 다시 뜨지 않는다). 새 후보는 `npm run bundlers:check`(체인·EntryPoint 확인)와 `node scripts/bundler-check.mjs order|fallback …`(시험넷 실제 주문)로 확인하고 넣는다(작업기록 3.94).
- `allowTrainingBots`(없으면 허용): 학습봇(GPTBot, ClaudeBot, Google-Extended, CCBot)을 robots.txt에서 허용할지. 검색봇과 사용자 요청 봇은 늘 허용한다(명세 7.2).
- `indexNowKey`(선택): 넣으면 묶음 맨 위에 `(키).txt`가 생긴다. 등록 스킬이 가게 주소를 IndexNow로 낼 때 이 파일로 소유를 확인한다(명세 7.3).
- 묶음에는 `robots.txt`, `404.html`, `brand.json`(이름과 검색 고유어, 명세 7.6)도 들어간다. `404.html`이 없으면 Cloudflare Pages가 모든 주소에 `index.html`을 200으로 내므로 지우지 않는다.

## 2. 올리기 (Cloudflare Pages, 무료)

**사장님: 대시보드에 zip 그대로 올리기(휴대폰으로도 된다, 작업기록 3.64)**. 사장님은 빌드하지 않고 공개 저장소의 미러 묶음 zip(`release/` 폴더, 가게번호 없음)을 받아 압축을 풀지 않고 올린다. 직접 빌드했으면 `mirror/dist` 안의 파일을 zip 하나로 묶는다.

1. Cloudflare에 로그인한다(없으면 무료 가입).
2. 바로가기 `https://dash.cloudflare.com/?to=/:account/pages/new/upload`를 연다("Deploy a site by uploading your project"). "Workers & Pages"의 "Create application" 메뉴에는 이 화면으로 가는 항목이 없다(2026-12-07). 그 메뉴의 "Upload your static files"는 Workers로 가는 다른 길이라 주소가 `workers.dev`가 되고 주문 페이지가 돌지 않는다. 바로가기가 안 되면 `https://dash.cloudflare.com/?to=/:account/workers-and-pages/create/pages`의 "Drag and drop your files".
3. 프로젝트 이름(영문 소문자·숫자·하이픈, 주소가 된다) → "Create project". 다른 가게 미러가 있는 계정이면 그 프로젝트에 올리지 않고 새 프로젝트를 만든다.
4. zip을 고른다. Cloudflare가 zip을 풀어 파일 목록을 보여 주면 정상이다. "Deploy site".
5. 주소가 `https://(프로젝트 이름).pages.dev`로 끝나는지 보고 연다. "아직 이 미러에 연결된 가게가 없다"가 보이면 된다.

화면 이름은 2026-12-07 기준이다. 자세한 순서와 휴대폰에서 파일 고르는 법은 등록 도우미(공개 저장소 `skills/` 아래 `SKILL.md`) 2단계에 있다. Cloudflare가 직접 올리기를 없애면 Workers 정적 자산 → 함수 없는 정적 미러 순으로 대안을 고른다(작업기록 3.72).

**명령줄(개발자)**

```
npx wrangler pages deploy mirror/dist --project-name (가게 이름)
```

- 프록시를 거치는 환경에서 wrangler의 파일 올리기 단계가 막히면 `scripts/deploy-mirror-cf.mjs`(정적 파일을 함수 하나에 품어 배포 API 한 번으로 올림)를 쓴다.
- Cloudflare 무료 계정이 필요하다(이메일 가입). 주소는 `https://(가게 이름).pages.dev`가 된다. 자기 도메인은 선택이다.
- 함수(`_worker.js`)가 처리하는 경로:
  - `/s/(번호)/`: 가게 페이지. 체인에서 메뉴·가격·조건을 읽어 서버가 HTML로 그리고, 그 위에 주문 페이지 앱이 뜬다. 스크립트를 실행하지 않는 검색봇·AI도 메뉴와 가격을 읽는다(명세 7.2, 작업기록 3.30 E1). 없는 가게는 404, 체인을 못 읽으면 503이다.
  - `/s/(번호)/sitemap.xml`: 그 가게 한 곳의 sitemap. 미러 전체 sitemap은 가게 목록이 되므로 두지 않는다(명세 7.3).
  - `/s/(번호)/agent.txt`, `/mcp`: 에이전트용 글 판과 원격 MCP. MCP는 대화 안 카드(`/card.html`, MCP Apps)를 자원으로 내서, 지원하는 대화창에서는 메뉴·주문 카드가 뜬다(결제는 카드 밖 주문 페이지). 손님 AI가 비교 도구에 넘긴 다른 앱 가격(배민 등)은 이 함수를 지나가며, 그 응답 계산에만 쓰고 저장·기록하지 않고 버린다(작업기록 3.68). 가게는 이 함수가 그 값을 기록하도록 고치지 않는다(배민 약관과 부딪힐 수 있다).
  - 주문 확인·주문 상태·내 주문(`/s/(번호)/c`, `/s/(번호)/o/(주문번호)`, `/me`)과 가게 웹앱(`/store`)은 앱 화면이고 noindex다.
- 함수 요청은 Workers 무료 한도(하루 10만 회)를 쓰고, 정적 파일은 무제한이다. 무료 요금제는 요청 한 번에 외부 하위 요청이 50개로 제한돼서(2차), 함수는 체인 읽기를 JSON-RPC 묶음으로 보낸다. 쓰는 공개 RPC가 묶음 요청을 받는지 확인한다(미확인).
- 다른 정적 호스팅으로 옮겨도 주문 페이지와 가게 웹앱은 그대로 돈다. 그 경우 `/s/*`, `/me`는 `index.html`, `/store*`는 `store.html`로 보내는 설정이 필요하고, `/mcp`와 `agent.txt`는 빠진다. 가게 페이지는 스크립트로만 그려지므로 검색봇·AI가 읽게 하려면 같은 렌더러로 만든 정적 판(명세 7.2 "정적 판")을 함께 올린다.

## 3. 가게 등록 (사장님 휴대폰)

1. 휴대폰 브라우저로 `https://(미러)/store`를 열고 홈 화면에 추가한다(아이폰은 알림을 받으려면 필수).
2. ① **메뉴 넣기와 가게 위치**: 등록 도우미(AI)가 준 메뉴 초안을 "AI가 준 초안 붙여 넣기"로 넣고 표를 확인한다. AI를 쓰지 않으면 "AI 없이 직접 적기"에서 상호·주소·전화·음식 종류와 메뉴·가격·옵션을 적는다(작업기록 3.95). 같은 단계에서 **가게 위치**를 꼭 정한다: 가게 안에서 "이 휴대폰 위치 쓰기", 또는 "직접 넣기·위치 적지 않기"에서 지도 앱 좌표를 넣거나 "위치를 적지 않기"(근처 가게 목록에 나오지 않음)를 고른다. 셋 중 하나를 정하지 않으면 등록되지 않는다. 위치는 약 5km 격자 칸(지역 칸)으로 체인에 적혀 등록 뒤에는 옮길 수 없다(작업기록 3.73). ② "이 휴대폰에서 알림 켜기"(웹 푸시). ③ "가게 계정 만들기"(패스키) → 나온 주소로 Base 네트워크 ETH를 조금 보낸다(가게 금고, 작업기록 3.69). ④ "등록하기": 등록 서명 한 번에 계정이 자기 ETH로 가스를 내고 남은 돈을 이 가게 금고에 넣는다. 그 뒤의 가스는 금고가 낸다.
3. 다시 올릴 것은 없다. 등록 서명에 이 미러 주소 적기, 웹 푸시 받을 곳, 주문 처리 키가 함께 들어가고, 등록 뒤 가게 웹앱이 IndexNow로 가게 페이지를 알린다(작업기록 3.62).
4. 알림은 웹 푸시가 기본이다. ntfy 앱 알림은 선택이다(초안에 `notify.ntfy`를 넣은 경우). 어느 쪽이든 주문 번호만 알림으로 오고 내용은 체인에 암호화돼 있다.

## 4. 손님에게 알리기

- 주문 링크: `https://(미러)/s/(가게 번호)/` (QR로 인쇄. QR 옆에 가게 번호를 글자로 적는다)
- 검색 노출(선택): 구글 Search Console에 `https://(미러)/s/(가게 번호)/`를 URL 접두어 속성으로 등록하고, 소유 확인 값을 메뉴 본문 `seo.google`에 넣는다. sitemap은 `https://(미러)/s/(가게 번호)/sitemap.xml`이다(명세 7.3).
- Claude 연결(선택): `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=(가게 이름)&connectorUrl=(https://(미러)/mcp를 퍼센트 인코딩)`
- 에이전트용 글: `https://(미러)/s/(가게 번호)/agent.txt`

## 주문 한 건에서 사장님이 하는 일

알림 → "접수" 1회 → 조리 → "준비 완료" 1회 → 손님 QR 스캔 1회(매장 결제면 단말 결제). 품절이면 "거절", 손님이 안 오면 기한 뒤 "노쇼 처리".
