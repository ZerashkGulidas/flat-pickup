// 가게 금고 채우기(작업기록 3.69·3.102). 가게 웹앱과 주문 페이지가 함께 쓴다.
// - 가게: 가게 계정 주소로 ETH를 보내 두면 가게 앱이 서명 한 번에 금고로 넣는다(fundBox, 관리 화면).
// - 남이 대신 채우기: 가게가 "금고 채우기 링크"(/s/번호/fund)를 보내면 지인·상인회·지자체가 지갑 앱으로 한 번에 금고에 넣는다
//   (StoreVault.deposit(가게번호), 누구나 넣을 수 있고 꺼내기는 가게 계정만). 거래소 출금은 함수를 부를 수 없어 가게 계정 주소로 보내고
//   가게가 앱에서 한 번 눌러 넣는다. 받는 곳(금고 주소)은 이 미러의 설정에서, 가게번호는 이 미러가 다루는 가게에서만 온다.
//   링크에 받는 곳을 싣지 않으므로 남이 보낸 링크로 다른 곳에 보내게 할 수 없다(작업기록 3.101).
import { encodeFunctionData, formatEther, parseEther, toHex } from 'viem';
import QRCode from 'qrcode';
import { vaultAbi } from '../../core/abi.mjs';
import { $, esc, busy, showErr } from './ui.js';

// 금액은 예시값이다. 주문 1건(손님 주문 + 가게 세 동작)이 약 0.00001 ETH(작업기록 3.32 시험넷 실측, 추정).
export const VAULT_MIN_WEI = 200_000_000_000_000n; // 0.0002 ETH: 등록 가스 + 주문 십여 건
export const VAULT_SUGGEST_ETH = '0.003'; // 주문 약 300건
export const ordersLeft = (wei) => Number(wei / 10_000_000_000_000n);
export const ethText = (wei) => `${Number(formatEther(wei)).toLocaleString('ko-KR', { maximumFractionDigits: 6 })} ETH`;
export const vaultDepositCall = (config, storeId, value) => ({ to: config.gasFund, value, data: encodeFunctionData({ abi: vaultAbi, functionName: 'deposit', args: [BigInt(storeId)] }) });
/** 금고 채우기 링크: 이 미러의 가게 페이지 아래 /fund. */
export const fundUrl = (origin, storeId) => `${origin}/s/${storeId}/fund`;

/** 가게 계정 주소 칸: 주소, 복사 버튼, QR, 잔액(5초마다 새로 읽음). onBalance(잔액)를 부른다. 멈추는 함수를 돌려준다. */
export function fundBox(box, reader, address, onBalance = () => {}, { helper = false } = {}) {
  box.innerHTML = `<div class="note"><b>이 주소로 ${esc(reader.chain?.name || 'Base')} 네트워크 ETH를 보내 주세요</b>
    <p class="small"><code id="acct-addr">${esc(address)}</code></p>
    <p><button class="ghost small" id="copy-addr">주소 복사</button> <span id="copy-state" class="muted small"></span></p>
    <img id="addr-qr" alt="가게 계정 주소 QR" width="180" height="180">
    <ul class="small">
      <li>거래소 출금 화면에서 <b>네트워크는 Base</b>를 고르세요. 다른 네트워크로 보내면 받지 못합니다. ETH의 네트워크 목록에 Base가 없는 거래소가 많으니, 없으면 ${helper ? '가게에 물어보세요' : '등록 도우미(AI)에게 물어보세요'}.</li>
      ${helper ? '<li>이 주소는 가게 계정입니다. 가게가 가게 앱에서 한 번 눌러 금고로 옮깁니다.</li>'
        : `<li>최소 ${ethText(VAULT_MIN_WEI)}, 권장 ${VAULT_SUGGEST_ETH} ETH(주문 약 ${ordersLeft(parseEther(VAULT_SUGGEST_ETH))}건분, 추정). 손님 주문 기록 비용(가스)으로만 쓰이고, 수수료가 아닙니다.</li>
      <li>가족·단골이 대신 보내도 됩니다. 관리 화면의 "금고 채우기 링크 보내기"로 보내면 지갑 앱이 있는 사람은 금고에 바로 넣습니다.</li>`}</ul>
    <p>지금 이 주소의 잔액: <b id="bal">확인 중…</b></p></div>`;
  QRCode.toDataURL(address, { margin: 1, width: 180 }).then((u) => { const i = box.querySelector('#addr-qr'); if (i) i.src = u; }).catch(() => {});
  box.querySelector('#copy-addr').onclick = async () => {
    try { await navigator.clipboard.writeText(address); box.querySelector('#copy-state').textContent = '복사했습니다'; }
    catch { box.querySelector('#copy-state').textContent = '주소를 길게 눌러 복사하세요'; }
  };
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try { const b = await reader.pub.getBalance({ address }); const el = box.querySelector('#bal'); if (el) el.textContent = ethText(b); onBalance(b); } catch {}
    if (!stopped) setTimeout(tick, 5000);
  };
  tick();
  return () => { stopped = true; };
}

/** 지갑 앱(EIP-1193, window.ethereum)을 이 체인으로 맞춘다. 지갑이 모르는 체인(시험넷)이면 더한다. */
async function useChain(eth, reader, config) {
  const want = toHex(config.chainId);
  if ((await eth.request({ method: 'eth_chainId' })) === want) return;
  try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] }); }
  catch (e) {
    if (e?.code !== 4902) throw e;
    const c = reader.chain;
    await eth.request({ method: 'wallet_addEthereumChain', params: [{
      chainId: want, chainName: c?.name || `chain ${config.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: config.rpcs, blockExplorerUrls: c?.blockExplorers?.default?.url ? [c.blockExplorers.default.url] : undefined,
    }] });
  }
}

/** S6 금고 채우기(남이 대신): 가게 이름, 금고 잔액, 지갑 앱으로 넣기, 거래소에서 보내기(가게 계정 주소). */
export async function fundPage(app, { config, reader, storeId }) {
  const store = await reader.readStore(storeId);
  document.getElementById('store-page')?.remove(); // 서버가 그린 가게 페이지 본문(있으면)
  const name = store.menu.seller?.name || `가게 ${storeId}`;
  const eth = window.ethereum;
  const here = location.href.replace(/#.*$/, '');
  app.innerHTML = `<div class="card"><h1>${esc(name)} 금고 채우기</h1>
    <p class="muted small">가게 번호 ${storeId}. 이 가게의 금고는 손님 주문과 가게 처리를 체인에 기록하는 비용(가스)을 냅니다. 비면 손님이 주문할 수 없습니다. 누구나 채울 수 있고 꺼내기는 이 가게 계정만 합니다. 넣은 돈은 돌려받을 수 없는 가게 지원입니다.</p>
    <p>금고 잔액: <b id="fund-bal">확인 중…</b></p>
    <h2>지갑 앱으로 넣기</h2>
    ${eth ? `<div class="form"><label class="text">금액(ETH) <input id="fund-amt" inputmode="decimal" value="${VAULT_SUGGEST_ETH}"></label></div>
      <button class="wide" id="fund-go">지갑으로 금고에 넣기</button>
      <p class="muted small">지갑 앱이 ${esc(reader.chain?.name || 'Base')} 네트워크로 바꾸고, 받는 곳(가게 금고 ${esc(config.gasFund)})과 금액을 보여 줍니다. 확인하고 승인하세요.</p>`
      : `<p class="muted small">이 브라우저에는 지갑이 없습니다. 지갑 앱의 브라우저로 이 화면을 여세요.</p>
      <p><a class="button" href="https://link.metamask.io/dapp/${esc(here.replace(/^https?:\/\//, ''))}">메타마스크 앱에서 열기</a></p>
      <p class="muted small">다른 지갑 앱(코인베이스 지갑 등)은 앱 안 브라우저에 이 주소를 넣으세요: <code>${esc(here)}</code></p>`}
    <div id="fund-out"></div>
    <div id="err" class="bad"></div>
    <h2>거래소에서 보내기</h2>
    <p class="muted small">거래소 출금으로는 금고에 바로 넣을 수 없습니다. 가게 계정 주소로 보내면 가게가 앱에서 한 번 눌러 금고에 넣습니다.</p>
    <details><summary>가게 계정 주소 보기</summary><div id="fund-acct"></div></details></div>`;
  const showBal = async () => { try { const v = await reader.vaultOf(storeId); $('#fund-bal').textContent = v == null ? '이 배포에는 가게 금고가 없습니다' : `${ethText(v)} (주문 약 ${ordersLeft(v)}건분, 추정)`; } catch {} };
  showBal();
  let stop = null;
  $('#fund-acct').closest('details').addEventListener('toggle', (e) => { if (e.target.open && !stop) stop = fundBox($('#fund-acct'), reader, store.owner, undefined, { helper: true }); });
  if (!eth) return;
  $('#fund-go').onclick = async () => {
    $('#err').textContent = '';
    let value;
    try { value = parseEther(String($('#fund-amt').value).trim()); } catch { value = 0n; }
    if (value <= 0n) { $('#err').textContent = '넣을 금액을 ETH로 적으세요(예: 0.003).'; return; }
    const done = busy($('#fund-go'), '지갑에서 승인하는 중…');
    try {
      const [from] = await eth.request({ method: 'eth_requestAccounts' });
      await useChain(eth, reader, config);
      const call = vaultDepositCall(config, storeId, value);
      const hash = await eth.request({ method: 'eth_sendTransaction', params: [{ from, to: call.to, data: call.data, value: toHex(call.value) }] });
      $('#fund-go').textContent = '체인에 기록되는 중…';
      const r = await reader.pub.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error('체인에서 실행이 실패했습니다');
      done('더 넣기');
      $('#fund-out').innerHTML = `<p class="note good">금고에 ${esc(ethText(value))}를 넣었습니다. 고맙습니다.</p>`;
      showBal();
    } catch (e) {
      done();
      if (e?.code === 4001) { $('#err').textContent = '지갑에서 취소했습니다.'; return; }
      showErr(e);
    }
  };
}
