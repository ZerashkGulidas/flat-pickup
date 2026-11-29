// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

/// 가게가 고르는 운영 값(명세 2.7, 상세본 5.2). 주문 때 스냅숏한다.
struct Params {
    uint32 acceptWindow; // 수락 제한 시간(초)
    uint32 prepTime; // 가게 게시 준비 시간(초)
    uint32 readyGrace; // 준비 기한 유예(초)
    uint32 pickupWindow; // 픽업 제한 시간(초)
    uint32 disputeWindow; // 이의 기간(초), 토큰만
    uint16 cookFeeBps; // 조리 중 취소 위약률(1만 분율). 수락 뒤 손님이 취소할 때 가게 몫. 계약을 푸는 위약금이라 상한을 낮게 둔다(작업기록 3.48)
    uint16 noShowFeeBps; // 첫 관계 노쇼 때 가게 몫(1만 분율). 준비 완료 뒤 손님이 오지 않은 경우(수령지체)라 취소와 따로 둔다
    uint16 bondBps; // 이의 보증금 비율(청구액 대비), 토큰만
    uint8 payments; // 허용 결제 방식 비트: 1=토큰, 2=PG, 4=매장 결제
    bool firstPrepaidOnly; // 처음 주문하는 손님(그 가게와 정산 주문 없음)은 선결제(PG·토큰)만. 기본 꺼짐. 켜고 끄기는 바로 적용(작업기록 3.45 3-3, 3.49)
    uint8 maxDaysAhead; // 예약 주문을 며칠 앞까지 받나
    address arbitrator; // 0이면 중재 없음(확장)
}

/// 배포 때 정하는 운영 값 상·하한. 배포 뒤 바꿀 수 없다.
struct Bounds {
    uint32 acceptWindowMin;
    uint32 acceptWindowMax;
    uint32 prepTimeMax;
    uint32 readyGraceMin;
    uint32 readyGraceMax;
    uint32 pickupWindowMin;
    uint32 pickupWindowMax;
    uint32 disputeWindowMin;
    uint32 disputeWindowMax;
    uint16 cookFeeBpsMax;
    uint16 noShowFeeBpsMax;
    uint16 bondBpsMin;
    uint16 bondBpsMax;
    uint8 maxDaysAheadMax;
    uint32 unfavorableDelay; // 손님에게 불리한 변경이 적용되기까지의 시간(초)
}

struct ItemPrice {
    uint32 id;
    uint128 price;
}

library PaymentBits {
    uint8 internal constant TOKEN = 1;
    uint8 internal constant PG = 2;
    uint8 internal constant IN_STORE = 4;
}
