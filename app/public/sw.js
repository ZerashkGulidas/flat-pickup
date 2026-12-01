// 가게 웹앱의 서비스 워커(작업기록 3.62). 웹 푸시로 온 새 주문·보안 알림을 띄우고, 누르면 가게 웹앱을 연다.
// 화면 파일을 저장하거나 요청을 가로채지 않는다(fetch 처리 없음).
// 웹 푸시 구독 값은 체인에 공개돼 있어 누구나 알림을 보낼 수 있다. 그래서 알림 내용을 믿지 않는다(독립 검토):
// 종류(order·security·vault)와 주문 번호만 읽고, 문구와 여는 주소는 여기서 정한다. 알림끼리 덮어쓰지 않게 tag를 쓰지 않는다.
// 눌러서 열리는 가게 웹앱이 체인에서 실제 주문·보안 칸 대기 상태를 다시 읽어 보여 준다.
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch {}
  const security = d.kind === 'security';
  const vault = d.kind === 'vault';
  const n = Number.isInteger(d.orderId) && d.orderId > 0 ? d.orderId : null;
  const title = security ? '보안 알림' : vault ? '가게 금고 잔액 부족' : '새 주문';
  const body = security
    ? '보안 칸 변경이 예정돼 있습니다. 눌러서 확인하고, 직접 바꾼 것이 아니면 취소하세요.'
    : vault ? '손님 주문 비용을 내는 가게 금고가 거의 비었습니다. 비면 손님이 주문할 수 없습니다. 눌러서 채우세요.'
    : n ? `주문 #${n}이 들어왔습니다. 눌러서 확인하세요.` : '새 알림이 있습니다. 눌러서 확인하세요.';
  const url = `${self.location.origin}/store${security ? '#pending' : vault ? '/manage#vault' : ''}`;
  event.waitUntil(self.registration.showNotification(title, { body, requireInteraction: security, data: { url } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // 여는 주소는 이 미러의 /store로만 정한다(알림 내용의 주소를 쓰지 않는다).
  const raw = event.notification.data?.url;
  let url = `${self.location.origin}/store`;
  try { const u = new URL(raw, self.location.origin); if (u.origin === self.location.origin && u.pathname.startsWith('/store')) url = u.href; } catch {}
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && new URL(w.url).pathname.startsWith('/store') && 'focus' in w) {
        try { await w.navigate(url); } catch {}
        return w.focus();
      }
    }
    return self.clients.openWindow(url);
  })());
});
