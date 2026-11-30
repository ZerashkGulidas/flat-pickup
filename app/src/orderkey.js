// 주문 처리 키(작업기록 3.62): 가게 기기 안에서 만든 꺼낼 수 없는 P-256 키(WebCrypto). 이 미러 주소의 IndexedDB에 둔다.
// 계정에 등록해 두면 접수·준비 완료·코드 확인을 지문·얼굴 인증 없이 서명한다. 다른 일(취소, 노쇼, 메뉴, 보안 칸, 키 바꾸기)은 패스키만 한다.
// 키를 꺼낼 수는 없지만 이 주소의 스크립트는 쓸 수 있다. 그래서 계정이 이 키로 할 수 있는 일을 주문 처리 세 가지로 막아 두었다.
// 휴대폰을 잃으면 다른 기기의 패스키로 키를 지운다(관리 화면). 저장 공간이 지워지면 패스키로 새 키를 등록한다.
import { orderKeyXY, webCryptoOrderSigner } from '../../core/account.mjs';

const DB = 'zo-order-key';
const STORE = 'keys';

function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}

/** 이 기기에 있는 이 계정의 주문 처리 키. 없으면 null. { privateKey, x, y } */
export async function loadOrderKey(account) {
  try { return (await tx('readonly', (s) => s.get(account.toLowerCase()))) || null; } catch { return null; }
}

/** 새 키를 만들어 이 기기에 둔다(꺼낼 수 없는 개인키). 계정 등록(setOrderKey)은 부르는 쪽이 패스키로 한다. */
export async function createOrderKey(account) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const [x, y] = await orderKeyXY(pair.publicKey);
  const rec = { privateKey: pair.privateKey, x, y };
  await tx('readwrite', (s) => s.put(rec, account.toLowerCase()));
  return rec;
}

export async function forgetOrderKey(account) {
  try { await tx('readwrite', (s) => s.delete(account.toLowerCase())); } catch {}
}

/** 체인에 등록된 키와 이 기기의 키가 같으면 서명자, 아니면 null. */
export async function orderSignerFor(account, reader) {
  const [local, onchain] = await Promise.all([loadOrderKey(account), reader.orderKeyOf(account)]);
  if (!local || !onchain) return null;
  if (local.x.toLowerCase() !== onchain.x.toLowerCase() || local.y.toLowerCase() !== onchain.y.toLowerCase()) return null;
  return webCryptoOrderSigner(local.privateKey);
}

export { webCryptoOrderSigner };
