// 씨앗(root) 복구 코드(작업기록 3.96). 손님의 배달 코드와 가게의 주문 내용 복호화 키는 지갑 씨앗에서 나온다.
// 패스키 PRF를 주는 기기는 같은 패스키로 씨앗을 다시 만들지만, PRF를 못 받은 기기(무작위 씨앗)와 계정을 옮겨 온 기기(옛 씨앗)는
// 그 브라우저 저장소에만 씨앗이 있다. 그래서 씨앗을 사람이 보관할 수 있는 글로 내보내고 다시 넣는다.
//
// 형식: [판 1바이트 = 1] + 씨앗 32바이트 + 검사값 2바이트(역할별) = 35바이트 → Crockford base32 56글자 → 4글자씩 하이픈.
// 손으로 옮겨 적을 수 있게 헷갈리는 글자(I, L, O, U)를 쓰지 않고, 넣을 때 I·L은 1로, O는 0으로 읽는다.
// 검사값은 역할(손님·가게)마다 달라, 가게 코드를 손님 화면에 넣는 실수를 알아챈다. 비밀번호로 잠그지 않는다(잊으면 되살릴 수 없어서).
// 순수 함수라 브라우저와 Node 시험이 같이 쓴다.
import { keccak256, concat, toHex, hexToBytes, bytesToHex } from 'viem';

const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const VERSION = 1;
const ROLES = ['customer', 'store'];

const checksum = (role, seed) => hexToBytes(keccak256(concat([toHex(`seed-backup/${role}/v${VERSION}`), bytesToHex(seed)]))).slice(0, 2);

function toBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += ALPHA[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  if (bits) out += ALPHA[(value << (5 - bits)) & 31];
  return out;
}

function fromBase32(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    value &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

/** 씨앗(0x… 32바이트)을 복구 코드로. role: 'customer' | 'store' */
export function encodeBackup(rootHex, role) {
  if (!ROLES.includes(role)) throw new Error(`역할을 모릅니다: ${role}`);
  const seed = hexToBytes(rootHex);
  if (seed.length !== 32) throw new Error('씨앗은 32바이트입니다');
  const text = toBase32(Uint8Array.from([VERSION, ...seed, ...checksum(role, seed)]));
  return text.match(/.{1,4}/g).join('-');
}

/** 넣은 글에서 공백·하이픈을 빼고, 소문자와 헷갈리는 글자를 바로잡는다. */
export function normalizeBackup(text) {
  return String(text ?? '').toUpperCase().replace(/[\s\-–—_.]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

/**
 * 복구 코드를 씨앗(0x…)으로. 형식이 틀리거나 검사값이 맞지 않으면 사람이 읽을 오류를 던진다.
 * 다른 역할의 코드면 그렇다고 알린다(가게 코드를 손님 화면에 넣은 경우 등).
 */
export function decodeBackup(text, role) {
  if (!ROLES.includes(role)) throw new Error(`역할을 모릅니다: ${role}`);
  const t = normalizeBackup(text);
  if (!t) throw new Error('복구 코드를 넣으세요.');
  if (/[^0-9A-Z]/.test(t) || /U/.test(t)) throw new Error('복구 코드에 쓰지 않는 글자가 있습니다. 숫자와 영문 대문자(U 제외)만 씁니다.');
  if (t.length !== 56) throw new Error(`복구 코드는 56글자입니다(지금 ${t.length}글자). 빠지거나 더 들어간 글자가 없는지 보세요.`);
  const bytes = fromBase32(t);
  if (!bytes || bytes.length !== 35 || bytes[0] !== VERSION) throw new Error('이 화면에서 읽을 수 없는 판의 복구 코드입니다.');
  const seed = bytes.slice(1, 33);
  const got = bytes.slice(33, 35);
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  if (same(got, checksum(role, seed))) return bytesToHex(seed);
  const other = ROLES.find((r) => r !== role);
  if (same(got, checksum(other, seed))) throw new Error(other === 'store' ? '가게 계정의 복구 코드입니다. 가게 웹앱(/store)에서 넣으세요.' : '손님 계정의 복구 코드입니다. 손님 화면(내 주문)에서 넣으세요.');
  throw new Error('복구 코드가 맞지 않습니다. 잘못 옮겨 적은 글자가 있는지 보세요.');
}

/** 저장할 글 파일 내용(사람이 읽는 설명 + 코드). name: 가게·서비스 이름(화면이 brand.json에서 넣는다). */
export function backupFileText({ code, role, name, origin, address, date }) {
  return [
    `${name || origin} ${role === 'store' ? '가게' : '손님'} 계정 복구 코드`,
    '',
    code,
    '',
    `주소: ${origin}${role === 'store' ? '/store' : '/me'}`,
    `계정: ${address || '(아직 없음)'}`,
    `만든 날: ${date}`,
    '',
    role === 'store'
      ? '이 코드는 들어온 주문 내용을 푸는 열쇠의 바탕입니다. 기기를 바꾸거나 브라우저 데이터를 지웠는데 주문 내용이 안 보이면 가게 웹앱의 "복구 코드 넣기"에 넣으세요.'
      : '이 코드는 주문 QR(음식 받을 때 보여 주는 코드)의 바탕입니다. 다른 휴대폰에서 주문 QR이 안 보이면 "내 주문"의 "복구 코드 넣기"에 넣으세요.',
    '비밀입니다. 다른 사람에게 보내거나 인터넷에 올리지 마세요. 이 코드만으로는 돈을 옮기거나 주문할 수 없습니다(지문·얼굴 인증 패스키가 따로 필요합니다).',
    '',
  ].join('\n');
}
