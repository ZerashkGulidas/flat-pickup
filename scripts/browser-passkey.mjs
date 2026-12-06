// 브라우저 시험용 패스키: 크롬의 가상 인증기(PRF 지원)를 탭마다 붙인다.
// 가상 인증기는 탭(대상)마다 따로라, 새 창으로 연 탭에서 다른 탭의 패스키를 쓰려면 복사한다(실제 휴대폰에서는 같은 패스키 저장소).
const OPTIONS = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true };

/** page에 가상 인증기를 붙인다. 돌려주는 값: { cdp, authenticatorId } */
export async function addAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: OPTIONS });
  return { cdp, authenticatorId };
}

/** from 인증기의 rpId 패스키를 to 인증기에 넣는다. 넣은 개수를 돌려준다. */
export async function copyPasskeys(from, to, rpId) {
  const { credentials } = await from.cdp.send('WebAuthn.getCredentials', { authenticatorId: from.authenticatorId });
  const mine = credentials.filter((c) => c.rpId === rpId);
  for (const credential of mine) await to.cdp.send('WebAuthn.addCredential', { authenticatorId: to.authenticatorId, credential });
  return mine.length;
}
