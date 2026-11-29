// 시험용 가짜 패스키(인증기). 브라우저의 navigator.credentials.get과 같은 모양의 응답을 만든다.
// 실제 제품에서는 쓰지 않는다. Node 시험과 헤드리스 확인에만 쓴다.
import { p256 } from '@noble/curves/p256';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from 'viem';
import { toWebAuthnAccount } from 'viem/account-abstraction';

const b64url = (u8) => Buffer.from(u8).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function fakePasskey({ privateKey = p256.utils.randomPrivateKey(), rpId = 'order.example' } = {}) {
  const pub = p256.getPublicKey(privateKey, false); // 0x04||x||y
  const id = b64url(sha256(pub)).slice(0, 22);
  const getFn = async (options) => {
    const challenge = new Uint8Array(options.publicKey.challenge);
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({
      type: 'webauthn.get', challenge: b64url(challenge), origin: `https://${rpId}`, crossOrigin: false,
    }));
    const authenticatorData = new Uint8Array([...sha256(new TextEncoder().encode(rpId)), 0x05, 0, 0, 0, 0]);
    const msg = sha256(new Uint8Array([...authenticatorData, ...sha256(clientDataJSON)]));
    const sig = p256.sign(msg, privateKey).toDERRawBytes();
    return {
      id,
      type: 'public-key',
      response: { clientDataJSON: clientDataJSON.buffer, authenticatorData: authenticatorData.buffer, signature: sig.buffer },
    };
  };
  return toWebAuthnAccount({ credential: { id, publicKey: bytesToHex(pub) }, getFn, rpId });
}
