# 플랫픽업 (Flat Pickup) 리허설: 배달앱 수수료 없이 포장 주문을 직접 받는 법

> **리허설 저장소입니다.** 같은 개발자가 정식판을 공개하기 전에, 실제 배포와 같은 방식으로 노출부터 주문·정산까지 시험하는 판입니다. Base Sepolia 시험넷에서 돕니다. 지금은 시험용 가상 가게로 등록부터 주문까지 누구나 바로 해 볼 수 있고, 실제 돈은 오가지 않습니다. 실제로 영업하는 가게와 실제 주문은 같은 개발자가 다른 이름으로 공개할 정식판에서 하세요.

플랫픽업은 배달앱 수수료 없이 가게가 포장 주문을 직접 받는 방법입니다. 가게가 직접 등록하는 수수료 0% 포장 직주문 프로토콜이고, 가입비·월 이용료가 없고, 본사도 운영자도 없습니다.

Flat Pickup is an open-source, zero-commission protocol that lets Korean restaurants take pickup orders directly, with no operator. This repository is a rehearsal on the Base Sepolia testnet.

- 왜: 배민은 2025-04-14부터 포장 주문에도 중개 이용료 6.8%를 받습니다([머니투데이 2025-04-13](https://www.mt.co.kr/living/2025/04/13/2025041111480217238)). 플랫픽업으로 받은 포장 주문에는 프로토콜 수수료가 없습니다. 매장 결제면 추가 비용이 없고, 카드 선결제를 쓰면 가게가 이미 계약한 PG 수수료만 듭니다(기준일 2026-11-30).
- 문서 사이트: <https://zerashkgulidas.github.io/flat-pickup/> · 저장소: <https://github.com/ZerashkGulidas/flat-pickup>

- 가게는 자기 메뉴와 가격을 체인에 등록하고, 자기 명의 무료 호스팅에 주문 페이지를 올립니다.
- 손님의 AI는 손님이 고른 가게의 같은 메뉴를 채널별로 비교하고, 직주문이 더 싸면 주문 링크를 줍니다.
- 결제는 손님이 주문 페이지에서 지문·얼굴 인증으로 직접 승인합니다. 기본은 매장 결제(체인에 돈이 없음)이고 PG 계약은 필요 없습니다. 카드 선결제를 받고 싶은 가게만 자기가 계약한 PG 결제 링크를 더합니다.
- 프로토콜 수수료는 0%입니다. 주문을 체인에 기록하는 가스비는 가게마다 있는 가게 금고가 냅니다. 가게가 등록할 때 조금 넣고, 누구나 채울 수 있으며, 꺼내기는 그 가게만 합니다.

## 가게를 등록하는 법 (요약)

리허설에서는 시험용 가상 가게(지어낸 이름·메뉴)로 아래 순서를 바로 따라 해 볼 수 있습니다. 개발 지식은 필요 없고, AI에게 "리허설 가상 가게로 등록해 보려고 해"라고 하면 등록 도우미가 처음부터 이끕니다. 실제로 영업하는 가게는 정식판에서 등록하세요. 사장 안내와 등록 도우미는 모두 공개되어 있습니다. 자세한 순서는 [사장 안내](https://zerashkgulidas.github.io/flat-pickup/docs/사장_안내.html)에 있습니다.

**가장 쉬운 시작**: 쓰는 AI(Claude, ChatGPT, 제미나이 등)의 새 대화에 아래 한 줄을 붙여 넣고 보냅니다.

```text
이 안내대로 우리 가게를 플랫픽업에 등록하도록 한 단계씩 이끌어 줘. 리허설 가상 가게로 시험해 보려는 거야: https://zerashkgulidas.github.io/flat-pickup/skills/flat-pickup-register/SKILL.html?v=56bad8f0
```

사장이 하는 일은 네 가지입니다. 쓰는 AI에 [등록 도우미](https://zerashkgulidas.github.io/flat-pickup/skills/flat-pickup-register/SKILL.html?v=56bad8f0) 주소를 주고 "이 안내대로 우리 가게 등록 도와줘"라고 말하면 AI가 이끕니다(설치할 것 없음, [붙여 넣기용 원문](https://raw.githubusercontent.com/ZerashkGulidas/flat-pickup/main/skills/flat-pickup-register/SKILL.md?v=56bad8f0)). AI 없이 그대로 따라 해도 됩니다.

1. 메뉴를 알려 줍니다(메뉴판 사진이나 메뉴·가격을 글로). AI가 메뉴·가격 초안을 만듭니다. 배달앱(배민 등) 화면 캡처나 배달앱 가격은 주지 않습니다(다른 채널 가격은 손님이 그때 본 값으로만 비교합니다).
2. [Cloudflare 가입 화면](https://dash.cloudflare.com/sign-up)에서 무료 계정을 만듭니다(이메일·비밀번호, 실제 가게라면 가게 명의).
3. [미러 묶음](https://github.com/ZerashkGulidas/flat-pickup/raw/main/release/flat-pickup-mirror.zip)을 받아(GitHub 화면이면 "Download raw file") 압축을 풀지 않고 Cloudflare Pages에 그대로 올립니다: 로그인한 채로 [Pages 직접 올리기 화면](https://dash.cloudflare.com/?to=/:account/pages/new/upload)을 열어 프로젝트 이름 → Create project → zip 고르기 → Deploy site. "Create application" 메뉴에는 이 화면으로 가는 항목이 없고, 그 메뉴의 "Upload your static files"는 다른 길(Workers)이라 쓰지 않습니다. 주소가 `.pages.dev`로 끝나야 합니다.
4. 휴대폰으로 그 주소의 `/store`를 열어 초안을 붙여 넣고(AI를 쓰지 않으면 "AI 없이 직접 적기"), 가게 안에서 "이 휴대폰 위치 쓰기"로 가게 위치를 정하고(꼭 정해야 등록된다. 근처 가게 목록에 나오지 않으려면 "위치를 적지 않기"), 알림을 켜고, 가게 계정을 만든 뒤 화면에 나온 그 주소(0x…)로 Base 네트워크 ETH를 조금 보내고(가게 금고, 최소 0.0002 ETH), "등록하기"를 누릅니다. 이 리허설에서는 무료 시험넷 ETH를 씁니다: [Coinbase 개발자 플랫폼 파우셋](https://portal.cdp.coinbase.com/products/faucet)에 로그인해 네트워크 "Base Sepolia", 토큰 ETH, 받는 주소에 가게 계정 주소를 넣고 받습니다(한 번에 0.0001 ETH라 두 번 받습니다). 다른 파우셋은 [Base 문서의 파우셋 목록](https://docs.base.org/base-chain/network-information/network-faucets)에 있습니다. 실제 가게(정식판)는 거래소에서 Base 네트워크로 ETH를 출금하거나 가족·단골이 대신 보내 줍니다(자세한 것은 사장 안내).

등록 한 번에 가게 등록, 주문 페이지 버전 약속, 이 주소를 가게의 것으로 적기, 알림 받을 곳, 주문 처리 키(주문마다 인증 없이 접수·준비 완료·코드 확인)가 함께 됩니다. 가입비가 없고, 등록 뒤 가스비는 가게 금고가 냅니다. 가게번호를 넣어 다시 올리기, 알림 앱 설치, 검색엔진(빙·네이버) 알리기는 자동이라 할 일이 없습니다.

## 누가 무엇을 읽나

문서 사이트(<https://zerashkgulidas.github.io/flat-pickup/>)와 이 저장소에 같은 문서가 있습니다.

| 누구 | 읽을 것 |
|---|---|
| 가게 사장 | [사장 안내](https://zerashkgulidas.github.io/flat-pickup/docs/사장_안내.html), AI에 넣을 [등록 도우미](https://zerashkgulidas.github.io/flat-pickup/skills/flat-pickup-register/SKILL.html?v=56bad8f0) |
| 손님 | [손님 안내](https://zerashkgulidas.github.io/flat-pickup/docs/손님_안내.html), AI에 넣을 [손님 지침](https://zerashkgulidas.github.io/flat-pickup/skills/flat-pickup/SKILL.html)([붙여 넣기용](skills/instructions.txt)) |
| 개발자 | [개발자 안내](https://zerashkgulidas.github.io/flat-pickup/docs/개발자_안내.html) |
| 다른 AI 서비스·앱·POS 개발자 | [연동 안내](https://zerashkgulidas.github.io/flat-pickup/docs/연동_안내.html), 기계가 읽는 [`protocol.json`](https://zerashkgulidas.github.io/flat-pickup/protocol.json)·[`llms.txt`](https://zerashkgulidas.github.io/flat-pickup/llms.txt)·[`abi/`](abi/) |
| 지자체·상인회 | [지자체·상인회 안내](https://zerashkgulidas.github.io/flat-pickup/docs/지자체_상인회_안내.html) |

## 플랫픽업이 하지 않는 일

이 목록에 있는 일을 하는 페이지나 사람은 플랫픽업이 아닙니다.

- 가입비, 대행 수수료, 보증금처럼 플랫픽업 이름으로 돈을 받기
- 가게 사장의 계정 비밀번호, 패스키, 인증서 비밀번호를 받기(등록과 변경은 사장 기기의 서명으로만 합니다)
- 주문 페이지 안에서 카드 번호를 받기(카드는 가게가 계약한 PG 결제창에서만 받습니다)
- 비밀번호 전체, 주민등록번호 전체, 인증 문자 번호를 요구하기
- 앱스토어 밖의 설치 파일을 받으라고 하기

설치를 돕는 업체는 있을 수 있지만, 그 업체는 플랫픽업이 아니며 가게 키나 비밀번호를 받지 않습니다.

## 배포 정보 (리허설)

| 항목 | 값 |
|---|---|
| 체인 | Base Sepolia (체인 ID 84532) |
| StoreRegistry(정품 레지스트리) | `0x90a48a852cd81fd6b5e05b0d5d7e5b8d1ad1e35a` |
| OrderEscrow | `0x29286a58a1b9e02f1d9d018bc0abe0f9022f86b7` |
| ZeroAccountFactory | `0xbf020d967e207fa31e721fc57d5e4ee5c98d3d1c` |
| StoreVault(가게 금고) | `0x6053cf0623c3f29d01bd8918b4153a7cb0e45104` |
| EntryPoint v0.8 | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` |
| 미러 묶음 | [release/flat-pickup-mirror.zip](https://github.com/ZerashkGulidas/flat-pickup/raw/main/release/flat-pickup-mirror.zip), 주문 페이지 빌드 해시 `0xef6ba376e9ad728436526d723d0ae92286fe99c5b7bb5cdd03bb9371a4434ff7` |
| 가게 감시 Worker 묶음 | [release/flat-pickup-watch.zip](https://github.com/ZerashkGulidas/flat-pickup/raw/main/release/flat-pickup-watch.zip) |
| 손님 지침 지문 | [site/guide-fingerprints.json](https://github.com/ZerashkGulidas/flat-pickup/blob/main/site/guide-fingerprints.json), 각 가게 미러의 `/guide-fingerprints.json` |

- 컨트랙트에는 관리자 키가 없습니다. 운영 값의 상·하한은 배포 때 정해져 바뀌지 않습니다.
- 컨트랙트 소스는 `contracts/src`입니다. 컴파일러는 solc 0.8.30, 최적화 200회, EVM cancun입니다.
- 주문 페이지는 재현 가능한 빌드입니다. 이 저장소에서 같은 잠금 파일로 빌드하면 같은 해시가 나옵니다. 가게 미러와의 대조는 `npm run page:verify`로 합니다.

## 바뀌지 않는 주소

저장소, 문서 사이트, `protocol.json`, `llms.txt`, `abi/*.json`, `release/flat-pickup-mirror.zip`의 경로는 바꾸지 않습니다. 파일을 옮겨야 하면 옛 경로에 안내를 남깁니다. 컨트랙트는 고칠 수 없어서, 새 버전은 새 주소로 배포하고 `protocol.json`에 더합니다.

## 라이선스

[Apache License 2.0](LICENSE). [NOTICE](NOTICE)를 함께 봅니다. 묶음에 들어간 외부 라이브러리의 고지는 각 묶음의 `third-party-notices.txt`에 있습니다.

## 참고

- 코드 주석의 "명세 N.N", "작업기록 N.N", "상세본 N.N"은 공개하지 않은 설계 문서의 절 번호입니다.
- 이 저장소는 리허설이 끝나면 보관(archive) 처리합니다.
