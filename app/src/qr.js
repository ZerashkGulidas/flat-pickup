// 손님 QR 읽기(가게 웹앱 코드 확인). 브라우저의 BarcodeDetector를 먼저 쓰고, 없으면(아이폰 사파리 등, 작업기록 3.61) jsQR로 카메라 화면을 읽는다.
import jsQR from 'jsqr';

/**
 * box 안에 카메라 화면을 띄우고, pattern에 맞는 QR 값을 읽으면 카메라를 끄고 onCode(값)를 부른다.
 * 카메라를 못 열면 던진다(부르는 쪽이 코드 붙여넣기를 안내한다).
 */
export async function scanQr(box, pattern, onCode) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('이 브라우저에서는 카메라를 쓸 수 없습니다.');
  const video = document.createElement('video');
  video.setAttribute('playsinline', '');
  video.muted = true;
  video.style.width = '100%';
  box.replaceChildren(video);
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  video.srcObject = stream;
  await video.play();
  const stop = () => { stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; box.replaceChildren(); };
  const native = 'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
  const canvas = native ? null : document.createElement('canvas');
  const g = canvas?.getContext('2d', { willReadFrequently: true });
  const read = async () => {
    if (native) return (await native.detect(video).catch(() => [])).map((c) => c.rawValue);
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return [];
    const scale = Math.min(1, 640 / Math.max(w, h)); // 큰 화면은 줄여서 읽는다(속도)
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    g.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = g.getImageData(0, 0, canvas.width, canvas.height);
    const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    return r ? [r.data] : [];
  };
  const tick = async () => {
    if (!video.srcObject) return;
    const v = (await read()).find((x) => pattern.test(x));
    if (v) { stop(); onCode(v); } else requestAnimationFrame(tick);
  };
  tick();
  return stop;
}
