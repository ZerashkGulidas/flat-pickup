// 웹 푸시 보내기(작업기록 3.62). 본문 암호화는 RFC 8291(aes128gcm), 보내는 쪽 확인은 RFC 8292(VAPID).
// 브라우저·Node·Workers 공용이고 WebCrypto만 쓴다(npm web-push는 Workers에서 돌지 않는다, 2차).
//
// 받을 곳(push target)은 가게 웹앱이 만든 JSON이고 체인(StoreRegistry.addPushTarget)에 공개로 있다:
//   { "e": 받는 주소(브라우저 푸시 서비스), "k": 받는 쪽 공개키(p256dh, base64url), "a": 인증 비밀(auth, base64url),
//     "v": { "x", "y", "d" } 이 구독을 만들 때 쓴 VAPID 키(JWK 값, base64url) }
// 값이 모두 공개라 누구나 이 구독으로 알림을 보낼 수 있다. 공개 ntfy 주제와 같은 수준이다(주문 내용은 봉인돼 있고 알림에는 번호만 간다).
// 그래서 알림 내용은 믿지 않는다. 보내는 쪽은 종류(kind: order·security)와 주문 번호만 넣고, 문구와 여는 주소는 서비스 워커(app/public/sw.js)가
// 정한다. 알림을 눌러 열리는 가게 웹앱이 체인에서 실제 상태를 다시 보여 준다(독립 검토, 작업기록 3.62).
// 가게마다 VAPID 키가 달라서, 한 가게의 구독이 푸시 서비스에서 막혀도 다른 가게에는 번지지 않는다.

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export const b64u = {
  enc(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = str.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  },
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

async function hmac(key, data) {
  const k = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', k, data));
}
/** HKDF-SHA-256(추출 + 한 블록 확장, 길이 32 이하). */
async function hkdf(salt, ikm, info, len) {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, len);
}

// 푸시 서비스 주소만 보낸다(가게 미러 함수가 아무 주소로나 요청을 보내지 않게). 주요 브라우저의 푸시 서비스 호스트.
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const B64U = /^[A-Za-z0-9_-]+$/;

/** 체인에서 읽은 받을 곳 JSON을 검사한다. 맞지 않으면 null. */
export function parsePushTarget(t) {
  if (!t || typeof t !== 'object') return null;
  let host;
  try { const u = new URL(t.e); if (u.protocol !== 'https:') return null; host = u.hostname; } catch { return null; }
  if (!PUSH_HOSTS.some((re) => re.test(host))) return null;
  if (!B64U.test(t.k || '') || !B64U.test(t.a || '')) return null;
  const v = t.v || {};
  if (![v.x, v.y, v.d].every((s) => typeof s === 'string' && B64U.test(s))) return null;
  return { e: t.e, k: t.k, a: t.a, v: { x: v.x, y: v.y, d: v.d } };
}

/**
 * RFC 8291 본문(레코드 하나). 시험에서만 asKeyPair(보내는 쪽 임시 ECDH 키)와 salt를 넘긴다.
 * @returns Uint8Array: salt(16) || rs(4) || idlen(1) || 보내는 쪽 공개키(65) || 암호문
 */
export async function encryptPayload(plaintext, { p256dh, auth }, { asKeyPair, salt } = {}) {
  const ua = b64u.dec(p256dh);
  const authSecret = b64u.dec(auth);
  const as = asKeyPair || await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await subtle().exportKey('raw', as.publicKey));
  const uaKey = await subtle().importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode('WebPush: info\0'), ua, asPub), 32);
  const s = salt || globalThis.crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(s, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(s, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await subtle().importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  return concat(s, new Uint8Array([0, 0, 0x10, 0]), new Uint8Array([asPub.length]), asPub, ct);
}

/** VAPID 헤더(RFC 8292). sub는 연락처(https 주소나 mailto). 가게 미러 주소를 쓴다. */
export async function vapidAuthorization(endpoint, { x, y, d }, { sub, now = Date.now() } = {}) {
  const header = b64u.enc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub })));
  const key = await subtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, d, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`)));
  const pub = b64u.enc(concat(new Uint8Array([4]), b64u.dec(x), b64u.dec(y)));
  return `vapid t=${header}.${claims}.${b64u.enc(sig)}, k=${pub}`;
}

/**
 * 받을 곳 하나에 알림을 보낸다. 실패해도 던지지 않는다(알림은 보조 수단이다).
 * payload: { title, body, url, tag } → 서비스 워커(app/public/sw.js)가 그대로 띄운다.
 * @returns HTTP 상태(201이면 성공, 404·410이면 끝난 구독), 연결 실패는 0
 */
export async function sendPush(target, payload, { sub, ttl = 3600, urgency = 'high', fetchFn = fetch } = {}) {
  const t = parsePushTarget(target);
  if (!t) return -1;
  try {
    const body = await encryptPayload(enc.encode(JSON.stringify(payload)), { p256dh: t.k, auth: t.a });
    const r = await fetchFn(t.e, {
      method: 'POST',
      headers: {
        Authorization: await vapidAuthorization(t.e, t.v, { sub }),
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: urgency,
      },
      body,
      redirect: 'manual',
    });
    return r.status;
  } catch { return 0; }
}

/** 여러 받을 곳에 같은 알림. 하나라도 받으면 true. */
export async function sendPushAll(targets, payload, opts) {
  const res = await Promise.all((targets || []).map((t) => sendPush(t, payload, opts)));
  return res.some((s) => s >= 200 && s < 300);
}

// ---------- 가게 웹앱(브라우저)에서 구독 만들기 ----------

/** 권한 창 없이, 이 기기에서 전에 켠 구독이 살아 있으면 그 받을 곳(없으면 null). 화면을 다시 불러온 뒤 이어 쓰려고. */
export async function existingDeviceTarget({ scope = '/store' } = {}) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const reg = await navigator.serviceWorker.getRegistration(scope);
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return null;
  let saved = null;
  try { saved = parsePushTarget(JSON.parse(localStorage.getItem('zo.push.target.v1'))); } catch {}
  return saved && saved.e === sub.endpoint ? { ...saved, reused: true } : null;
}

/**
 * 이 기기에서 웹 푸시 구독을 만들고 체인에 올릴 받을 곳 JSON을 돌려준다. 사용자가 누른 직후에 불러야 한다(아이폰은 홈 화면 앱에서만).
 * swUrl: 서비스 워커 주소, scope: 가게 웹앱 범위.
 */
export async function subscribeThisDevice({ swUrl = '/sw.js', scope = '/store' } = {}) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('이 브라우저는 웹 푸시를 지원하지 않습니다. 아이폰은 홈 화면에 추가한 뒤 그 아이콘으로 열어야 합니다.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('알림 권한을 허용하지 않았습니다');
  const reg = await navigator.serviceWorker.register(swUrl, { scope });
  await navigator.serviceWorker.ready;
  // 이 기기가 전에 만든 구독이 그대로 살아 있으면 다시 쓴다(체인의 받을 곳 칸을 아끼려고, 독립 검토 작업기록 3.62).
  const SAVED = 'zo.push.target.v1';
  const old = await reg.pushManager.getSubscription();
  let saved = null;
  try { saved = parsePushTarget(JSON.parse(localStorage.getItem(SAVED))); } catch {}
  if (old && saved && saved.e === old.endpoint) return { ...saved, reused: true };
  if (old) await old.unsubscribe(); // 앞선 구독은 다른 VAPID 키로 만들었을 수 있다
  const vapid = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await subtle().exportKey('jwk', vapid.privateKey);
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: concat(new Uint8Array([4]), b64u.dec(jwk.x), b64u.dec(jwk.y)) });
  const j = sub.toJSON();
  const target = { e: j.endpoint, k: j.keys.p256dh, a: j.keys.auth, v: { x: jwk.x, y: jwk.y, d: jwk.d } };
  if (!parsePushTarget(target)) throw new Error(`알 수 없는 푸시 서비스입니다(${new URL(j.endpoint).hostname})`);
  try { localStorage.setItem(SAVED, JSON.stringify(target)); } catch {}
  return target;
}
