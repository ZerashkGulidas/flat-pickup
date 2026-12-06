// 복구 코드 보기·넣기 화면(작업기록 3.96). 손님(/me/backup)과 가게(/store/backup)가 같이 쓴다.
// 지갑 씨앗(root)은 손님의 주문 QR(배달 코드)과 가게의 주문 내용 복호화 키의 바탕이다. 패스키 PRF로 다시 만들 수 없는 씨앗
// (PRF를 못 받은 기기의 무작위 씨앗, 다른 주소에서 옮겨 온 씨앗)은 그 브라우저에만 있어, 사람이 보관할 복구 코드로 내보낸다.
// 넣을 때는 체인에서 맞는 열쇠인지 먼저 확인하고(check) 바꾼다. 복구 코드만으로는 돈을 옮기거나 서명할 수 없다(패스키가 따로 필요).
import { encodeBackup, decodeBackup, backupFileText } from '../../core/backup-code.mjs';
import { esc, busy } from './ui.js';

/** 씨앗을 같은 패스키로 다시 만들 수 있는가(PRF) */
export const seedFromPasskey = (w) => w?.rootSource === 'prf';
/** 복구 코드를 저장하라고 알려야 하는가 */
export const needsBackup = (w) => Boolean(w) && !seedFromPasskey(w) && !w.backedUp;

const sourceText = (w) => ({
  prf: '이 열쇠는 패스키에서 만들어집니다. 같은 패스키(구글 비밀번호 관리자·iCloud 키체인 등으로 동기화된 것)가 있는 기기에서는 다시 만들어지므로, 복구 코드는 예비입니다.',
  moved: '다른 주소에서 옮겨 온 열쇠라 이 브라우저에만 있습니다. 브라우저 데이터를 지우거나 기기를 잃으면 사라지니 복구 코드를 저장해 두세요.',
  backup: '복구 코드로 넣은 열쇠라 이 브라우저에만 있습니다. 그 복구 코드를 계속 보관하세요.',
}[w.rootSource] || '이 기기는 패스키에서 열쇠를 받지 못해(기기·브라우저가 PRF를 지원하지 않음) 열쇠가 이 브라우저에만 있습니다. 브라우저 데이터를 지우거나 기기를 잃으면 사라지니 복구 코드를 저장해 두세요.');

const STATE_CLASS = { ok: 'good', pending: '', bad: 'bad', none: 'muted' };

/**
 * el 안에 복구 코드 화면을 그린다.
 * wallets: walletStore. role: 'customer' | 'store'. name: 화면 이름(brand.json). address: 계정 주소(파일에 적는다).
 * check(rootHex) → Promise<{ state: 'ok'|'pending'|'bad'|'none', text }>: 그 열쇠가 체인 기록과 맞는지.
 * onRestored(): 복구 코드를 넣어 열쇠를 바꾼 뒤. onState(결과): 이 기기 열쇠의 확인 결과(가게 화면이 "새 열쇠로 바꾸기"를 붙인다).
 */
export async function mountBackup(el, { wallets, role, name, address, check, onRestored, onState }) {
  const w = wallets.load();
  const who = role === 'store' ? { what: '들어온 주문 내용을 푸는 열쇠', where: '가게 웹앱', lose: '주문 내용(메뉴·요청 사항)을 볼 수 없습니다' }
    : { what: '주문 QR(음식 받을 때 보여 주는 코드)의 열쇠', where: '내 주문', lose: '다른 휴대폰에서 주문 QR을 볼 수 없습니다' };
  el.innerHTML = `
    <h2>이 기기의 열쇠</h2>
    <p id="bk-state" class="small">확인 중…</p>
    <p class="muted small">${esc(sourceText(w))}</p>
    <h2>복구 코드 저장</h2>
    <p class="note small" id="bk-wrong" hidden></p>
    <p class="muted small">복구 코드는 ${who.what}를 글로 옮긴 것입니다. 없으면 이 브라우저의 기록이 지워졌을 때 ${who.lose}. 비밀번호 관리자의 메모나 종이에 적어 두고, 다른 사람에게 보내거나 인터넷에 올리지 마세요. 이 코드만으로는 돈을 옮기거나 주문·서명할 수 없습니다.</p>
    <button class="ghost" id="bk-show">복구 코드 보기</button>
    <div id="bk-out" hidden>
      <textarea id="bk-code" readonly rows="3" class="mono"></textarea>
      <p><button class="ghost" id="bk-copy">복사</button> <a class="button ghost" id="bk-file">파일로 저장</a> <span id="bk-copied" class="muted small"></span></p>
      <button class="wide" id="bk-saved">${w.backedUp ? '저장해 둔 코드와 같은지 확인했습니다' : '안전한 곳에 저장했습니다'}</button>
    </div>
    <h2>복구 코드 넣기</h2>
    <p class="muted small">다른 기기나 예전 브라우저에서 저장한 복구 코드를 넣으면, 이 기기의 열쇠를 그 코드의 열쇠로 바꿉니다. ${role === 'store' ? '가게에 등록된 주문 열쇠와 같은지 체인에서 확인한 뒤에만 바꿉니다.' : '최근 주문의 코드와 맞는지 체인에서 확인한 뒤에 바꿉니다.'}</p>
    <textarea id="bk-in" rows="3" placeholder="0000-0000-0000-…(56글자)"></textarea>
    <button class="wide" id="bk-restore">복구 코드 넣기</button>
    <div id="bk-err" class="bad"></div>`;
  const q = (s) => el.querySelector(s);
  const code = encodeBackup(w.root, role);
  let current = null; // 지금 이 기기 열쇠의 확인 결과
  const showState = async () => {
    let r;
    try { r = await check(wallets.load().root); } catch { r = { state: 'none', text: '체인에서 확인하지 못했습니다(잠시 뒤 다시 열어 보세요).' }; }
    current = r;
    q('#bk-state').className = `small ${STATE_CLASS[r.state] || ''}`;
    q('#bk-state').textContent = r.text;
    // 맞지 않는 열쇠의 코드를 "진짜"로 알고 저장하지 않게 한다
    const wrong = q('#bk-wrong');
    wrong.hidden = r.state !== 'bad';
    wrong.textContent = role === 'store'
      ? '지금 이 기기의 열쇠는 가게 열쇠와 다릅니다. 이 기기의 코드는 아래 "새 열쇠로 바꾸기"를 할 때만 저장하세요. 예전에 저장한 맞는 코드가 있으면 "복구 코드 넣기"에 넣으세요.'
      : '지금 이 기기의 열쇠로는 최근 주문의 QR을 만들 수 없습니다. 주문한 기기에서 저장한 복구 코드가 있으면 "복구 코드 넣기"에 넣으세요.';
    onState?.(r);
    return r;
  };
  q('#bk-show').onclick = () => {
    q('#bk-out').hidden = false;
    q('#bk-show').hidden = true;
    q('#bk-code').value = code;
    const text = backupFileText({ code, role, name, origin: location.origin, address, date: new Date().toISOString().slice(0, 10) });
    const a = q('#bk-file');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    a.download = `${role === 'store' ? '가게' : '손님'}-복구코드-${location.hostname}.txt`;
  };
  q('#bk-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(code); q('#bk-copied').textContent = '복사했습니다'; }
    catch { q('#bk-code').select(); q('#bk-copied').textContent = '글을 길게 눌러 복사하세요'; }
  };
  q('#bk-saved').onclick = () => {
    wallets.update({ backedUp: true });
    q('#bk-out').innerHTML = '<p class="good small">저장했다고 기록했습니다. 이 기기의 기록이 지워지면 이 코드를 "복구 코드 넣기"에 넣으세요.</p>';
    el.dispatchEvent(new CustomEvent('backed-up'));
  };
  q('#bk-restore').onclick = async () => {
    q('#bk-err').textContent = '';
    let root;
    try { root = decodeBackup(q('#bk-in').value, role); } catch (e) { q('#bk-err').textContent = e.message; return; }
    const done = busy(q('#bk-restore'), '체인에서 확인하는 중…');
    try {
      const r = await check(root);
      if (r.state === 'bad') throw new Error(`이 복구 코드의 열쇠는 ${role === 'store' ? '가게에 등록된 주문 열쇠' : '최근 주문의 코드'}와 맞지 않습니다. 다른 코드인지 보세요.`);
      // 지금 열쇠가 맞는 열쇠인데 다른 코드로 바꾸려 하면 한 번 묻는다(작업기록 3.98). 맞는 열쇠를 잘못 덮으면 지금 주문을 쓸 수 없다.
      if (current?.state === 'ok' && String(root).toLowerCase() !== String(wallets.load().root).toLowerCase()) {
        const msg = role === 'store'
          ? '지금 이 기기의 열쇠는 가게에 등록된 주문 열쇠와 맞습니다. 다른 복구 코드로 바꾸면 이 기기에서 들어온 주문 내용을 풀지 못할 수 있습니다. 그래도 바꿀까요?'
          : '지금 이 기기의 열쇠로 최근 주문의 QR을 만들 수 있습니다. 다른 복구 코드로 바꾸면 이 기기에서 지금 주문의 QR이 바뀌어 매장에서 쓸 수 없게 될 수 있습니다. 그래도 바꿀까요?';
        if (!confirm(msg)) { done(); return; }
      }
      wallets.update({ root, rootSource: 'backup', backedUp: true });
      onRestored?.();
    } catch (e) { done(); q('#bk-err').textContent = e.message; }
  };
  return showState();
}
