// 주문 내용 봉인(가게 X25519 공개키, libsodium sealed box, 명세 2.3). 브라우저·Node 공용.
import _sodium from 'libsodium-wrappers';
import { hexToBytes, bytesToHex } from 'viem';

export async function sodium() {
  await _sodium.ready;
  return _sodium;
}
export async function seal(bytesHex, storePubKeyHex) {
  const s = await sodium();
  return bytesToHex(s.crypto_box_seal(hexToBytes(bytesHex), hexToBytes(storePubKeyHex)));
}
export async function unseal(sealedHex, pubHex, secHex) {
  const s = await sodium();
  return bytesToHex(s.crypto_box_seal_open(hexToBytes(sealedHex), hexToBytes(pubHex), hexToBytes(secHex)));
}
/** 32바이트 씨앗(패스키 PRF 출력 등)에서 가게 암호화 키 쌍을 만든다. 같은 패스키면 어느 기기에서든 같은 키다. */
export async function keyPairFromSeed(seedHex) {
  const s = await sodium();
  const kp = s.crypto_box_seed_keypair(hexToBytes(seedHex));
  return { publicKey: bytesToHex(kp.publicKey), privateKey: bytesToHex(kp.privateKey) };
}
