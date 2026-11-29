# 플랫픽업 (Flat Pickup)

> **리허설 저장소입니다.** 같은 개발자가 정식판을 공개하기 전에, 실제 배포와 같은 방식으로 노출부터 주문·정산까지 시험하는 판입니다. Base Sepolia 시험넷에서 돕니다. 실제로 영업하는 가게의 등록이나 실제 주문에 쓰지 마세요. 정식판은 같은 개발자가 다른 이름으로 공개할 예정입니다.

플랫픽업은 가게가 직접 등록하는 수수료 0% 포장 직주문 프로토콜입니다. 본사도 운영자도 없습니다.

- 가게는 자기 메뉴와 가격을 체인에 등록하고, 자기 명의 무료 호스팅에 주문 페이지를 올립니다.
- 손님의 AI는 손님이 고른 가게의 같은 메뉴를 채널별로 비교하고, 직주문이 더 싸면 주문 링크를 줍니다.
- 결제는 손님이 주문 페이지에서 지문·얼굴 인증으로 직접 승인합니다. 지금은 매장 결제(체인에 돈이 없음)와 가게가 계약한 PG 결제 링크만 씁니다.
- 프로토콜 수수료는 0%이고, 가스비는 누구나 채울 수 있는 가스 기금이 냅니다.

## 누가 무엇을 읽나

| 누구 | 읽을 것 |
|---|---|
| 가게 사장 | [사장 안내](docs/사장_안내.md), AI에 넣을 [등록 도우미](skills/flat-pickup-register/SKILL.md) |
| 손님 | [손님 안내](docs/손님_안내.md), AI에 넣을 [손님 지침](skills/flat-pickup/SKILL.md)([붙여 넣기용](skills/instructions.txt)) |
| 개발자 | [개발자 안내](docs/개발자_안내.md) |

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
| StoreRegistry(정품 레지스트리) | `0xc5c5b4d2b234901d0b3adbc5e32f1b81634d25c9` |
| OrderEscrow | `0x3dbfe3fc3becaf480d6f8bea4300d0abd8640235` |
| ZeroAccountFactory | `0xa17413a5e0446c96a3091b9e304cca0bd61d920a` |
| GasFund | `0xa020b58aac20040c359055117d92a7c4c7a90a25` |
| EntryPoint v0.8 | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` |
| 미러 묶음 | [release/flat-pickup-mirror.zip](release/flat-pickup-mirror.zip), 주문 페이지 빌드 해시 `0xed72c1e4a3587e96e1270d8fcbe3fa987bee12aa8124a864554e6f6af31e09ec` |
| 가게 감시 Worker 묶음 | [release/flat-pickup-watch.zip](release/flat-pickup-watch.zip) |
| 손님 지침 지문 | [site/guide-fingerprints.json](site/guide-fingerprints.json), 각 가게 미러의 `/guide-fingerprints.json` |

- 컨트랙트에는 관리자 키가 없습니다. 운영 값의 상·하한은 배포 때 정해져 바뀌지 않습니다.
- 컨트랙트 소스는 `contracts/src`입니다. 컴파일러는 solc 0.8.30, 최적화 200회, EVM cancun입니다.
- 주문 페이지는 재현 가능한 빌드입니다. 이 저장소에서 같은 잠금 파일로 빌드하면 같은 해시가 나옵니다. 가게 미러와의 대조는 `npm run page:verify`로 합니다.

## 라이선스

[Apache License 2.0](LICENSE). [NOTICE](NOTICE)를 함께 봅니다. 묶음에 들어간 외부 라이브러리의 고지는 각 묶음의 `third-party-notices.txt`에 있습니다.

## 참고

- 코드 주석의 "명세 N.N", "작업기록 N.N", "상세본 N.N"은 공개하지 않은 설계 문서의 절 번호입니다.
- 이 저장소는 리허설이 끝나면 보관(archive) 처리합니다.
