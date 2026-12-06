// 계정 옮기기(명세 5.4, 작업기록 3.71). 손님·가게 공용.
// 패스키는 주문 페이지 주소(도메인)에 묶여, 가게가 주문 페이지 주소를 바꾸면 새 주소에서는 옛 패스키를 쓸 수 없다.
// 그래서 계정(주소, 주문 기록, 가게 소유, 단골 관계)은 그대로 두고 서명하는 패스키만 바꾼다(ZeroAccount.setSigner).
//
// 순서(같은 휴대폰에서 두 주소를 오가며 복사·붙여 넣기 두 번):
//   ① 새 주소 "옮겨 오기": 이 주소용 새 패스키를 만들고 "옮기기 코드 1"(새 공개키)을 보인다.
//   ② 옛 주소 "다른 주소로 옮기기": 코드 1을 붙여 넣고 지금 패스키로 서명(setSigner). "옮기기 코드 2"(계정 주소와 씨앗)를 보인다.
//   ③ 새 주소 "옮겨 오기": 코드 2를 붙여 넣으면 이 기기의 지갑이 옮겨 온 계정을 쓴다.
// 씨앗(root)은 배달 코드(손님)와 주문 내용 복호화 키(가게)의 바탕이라 함께 옮긴다. 새 패스키의 PRF로는 다시 만들 수 없어 이 기기에 저장한다.
import { encodeFunctionData } from 'viem';
import { $, esc, busy, showErr } from './ui.js';
import { splitPublicKey } from '../../core/account.mjs';
import { factoryAbi } from '../../core/abi.mjs';
import { b64urlEncode, b64urlDecode } from '../../core/order.mjs';

const SET_SIGNER = [{ type: 'function', name: 'setSigner', inputs: [{ type: 'bytes32' }, { type: 'bytes32' }], outputs: [], stateMutability: 'nonpayable' }];
const CODE1 = 'MOVE1.';
const CODE2 = 'MOVE2.';

function copyBox(id, text, note) {
  return `<p class="muted small">${note}</p><textarea id="${id}" readonly rows="3">${esc(text)}</textarea>
    <p><button class="ghost" id="${id}-copy">복사</button> <span id="${id}-state" class="muted small"></span></p>`;
}
function wireCopy(id, text) {
  $(`#${id}-copy`).onclick = async () => {
    try { await navigator.clipboard.writeText(text); $(`#${id}-state`).textContent = '복사했습니다'; }
    catch { $(`#${id}`).select(); $(`#${id}-state`).textContent = '글을 길게 눌러 복사하세요'; }
  };
}
function parseCode(prefix, text) {
  const t = String(text || '').trim();
  if (!t.startsWith(prefix)) return null;
  try { return b64urlDecode(t.slice(prefix.length)); } catch { return null; }
}

/**
 * ① ③ 새 주소에서 옮겨 오기.
 * label: 패스키 이름. onDone(): 옮기기를 마친 뒤 부른다(화면 다시 그리기).
 */
export function moveInPage(app, { wallets, label, reader, config, onDone }) {
  const w = wallets.load();
  if (w && !w.pendingMove) {
    app.innerHTML = '<div class="card"><h1>계정 옮겨 오기</h1><p>이 휴대폰에는 이 주소의 계정이 이미 있습니다. 옮겨 오려면 먼저 이 주소에서 쓰던 계정이 없어야 합니다.</p></div>';
    return;
  }
  const code1 = w ? `${CODE1}${b64urlEncode({ k: w.publicKey, o: location.origin })}` : '';
  app.innerHTML = `<div class="card"><h1>다른 주소에서 쓰던 계정 옮겨 오기</h1>
    <p class="muted small">가게가 주문 페이지 주소를 바꿨을 때 씁니다. 주문 기록, 가게, 단골 관계가 그대로 이어집니다. 같은 휴대폰에서 옛 주소와 이 주소를 오가며 두 번 복사·붙여 넣기 합니다.</p>
    <h2><span class="stepno">1</span>이 주소용 패스키 만들기</h2>
    ${w ? copyBox('code1', code1, '아래 "옮기기 코드 1"을 복사해, 옛 주소의 "다른 주소로 옮기기" 화면에 붙여 넣으세요.') : '<button class="wide" id="mk">이 주소용 패스키 만들기(지문·얼굴 인증)</button>'}
    <h2><span class="stepno">2</span>옛 주소에서 받은 코드 붙여 넣기</h2>
    <p class="muted small">옛 주소에서 서명한 뒤 나오는 "옮기기 코드 2"를 붙여 넣으세요.</p>
    <textarea id="code2" rows="3" placeholder="MOVE2.…"></textarea>
    <button class="wide" id="finish" ${w ? '' : 'disabled'}>옮기기 마치기</button>
    <div id="err" class="bad"></div></div>`;
  if (w) wireCopy('code1', code1);
  if ($('#mk')) $('#mk').onclick = async () => {
    const done = busy($('#mk'), '패스키 만드는 중…');
    try { await wallets.create(label); wallets.update({ pendingMove: true }); moveInPage(app, { wallets, label, reader, config, onDone }); }
    catch (e) { done(); showErr(e); }
  };
  $('#finish').onclick = async () => {
    $('#err').textContent = '';
    const c = parseCode(CODE2, $('#code2').value);
    if (!c?.a || !c?.r) { $('#err').textContent = '옮기기 코드 2 형식이 아닙니다. 옛 주소 화면의 코드를 그대로 붙여 넣으세요.'; return; }
    const done = busy($('#finish'), '확인 중…');
    try {
      // 체인에서 확인: 이 기기의 새 패스키가 그 계정의 서명자로 적혔는가
      const [qx, qy] = splitPublicKey(wallets.load().publicKey);
      const mapped = await reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'accountOf', args: [qx, qy] });
      if (mapped.toLowerCase() !== String(c.a).toLowerCase()) throw new Error('옛 주소에서 아직 서명하지 않았거나 다른 패스키의 코드입니다. 옛 주소에서 코드 1을 다시 붙여 넣고 서명하세요.');
      wallets.update({ address: c.a, root: c.r, rootSource: 'moved', pendingMove: undefined });
      onDone();
    } catch (e) { done(); showErr(e); }
  };
}

/**
 * ② 옛 주소에서 다른 주소로 옮기기. acct: 지금 계정(connect 결과, send에 가게번호를 준다). storeId: 가스를 낼 가게 금고.
 * reader·config: 이미 옮겼는지(팩토리 accountOf) 확인한다. 서명은 됐는데 코드 2를 받기 전에 화면이 끊겼으면 다시 서명하지 않고 코드 2를 다시 보인다.
 */
export function moveOutPage(app, { wallets, acct, storeId, who, reader, config }) {
  app.innerHTML = `<div class="card"><h1>다른 주소로 옮기기</h1>
    <p class="muted small">새 주소의 "옮겨 오기" 화면에 나온 "옮기기 코드 1"을 붙여 넣고 서명하세요. 서명하면 이 계정은 새 주소의 패스키로만 쓸 수 있고, 이 주소에서는 더 쓸 수 없습니다.${who === 'store' ? ' 주문 처리 키(인증 없이 접수)는 지워지니 새 주소에서 다시 설정하세요.' : ''}</p>
    <textarea id="code1" rows="3" placeholder="MOVE1.…"></textarea>
    <div id="target" class="note" hidden></div>
    <button class="wide" id="sign">옮기기 서명(지문·얼굴 인증)</button>
    <div id="out"></div>
    <div id="err" class="bad"></div></div>`;
  const show = () => {
    const c = parseCode(CODE1, $('#code1').value);
    const t = $('#target');
    t.hidden = !c;
    if (c) t.innerHTML = `옮겨 갈 주소: <b>${esc(c.o || '(알 수 없음)')}</b>. 가게가 알려 준 새 주소가 맞는지 확인하세요.`;
  };
  $('#code1').addEventListener('input', show);
  $('#sign').onclick = async () => {
    $('#err').textContent = '';
    const c = parseCode(CODE1, $('#code1').value);
    if (!c?.k) { $('#err').textContent = '옮기기 코드 1 형식이 아닙니다.'; return; }
    if (c.o === location.origin) { $('#err').textContent = '같은 주소로는 옮길 수 없습니다.'; return; }
    let key;
    try { key = splitPublicKey(c.k); } catch { $('#err').textContent = '옮기기 코드 1 형식이 아닙니다.'; return; }
    // 이 계정이 이미 그 패스키로 옮겨졌나(작업기록 3.98). 옮긴 뒤에는 이 주소의 패스키로 서명할 수 없어 다시 누르면 실패만 한다.
    let already = false;
    if (reader?.pub && config?.factory) {
      try { already = String(await reader.pub.readContract({ address: config.factory, abi: factoryAbi, functionName: 'accountOf', args: key })).toLowerCase() === String(acct.address).toLowerCase(); } catch {}
    }
    if (!already && !confirm(`이 계정을 ${c.o}로 옮길까요? 이 주소에서는 더 쓸 수 없습니다.`)) return;
    const done = busy($('#sign'), '서명하는 중…');
    try {
      if (!already) await acct.send([{ to: acct.address, data: encodeFunctionData({ abi: SET_SIGNER, functionName: 'setSigner', args: key }) }], { storeId });
      const w = wallets.load();
      const code2 = `${CODE2}${b64urlEncode({ a: acct.address, r: w.root })}`;
      $('#sign').remove();
      $('#out').innerHTML = `${already ? '<p class="note">이미 이 패스키로 옮긴 계정입니다. 다시 서명하지 않고 옮기기 코드 2를 다시 보여 드립니다.</p>' : ''}${copyBox('code2', code2, '옮겼습니다. 아래 "옮기기 코드 2"를 복사해 새 주소 화면에 붙여 넣으세요. <b>이 코드는 비밀입니다</b>(주문 코드와 주문 내용을 푸는 씨앗이 들어 있습니다). 다른 사람에게 보내지 말고 같은 휴대폰 안에서만 붙여 넣으세요.')}
        <button class="ghost" id="forget">다 옮겼습니다(이 주소의 기록 지우기)</button>`;
      wireCopy('code2', code2);
      $('#forget').onclick = () => { wallets.forget(); location.href = '/'; };
    } catch (e) {
      done();
      showErr(e);
    }
  };
}
