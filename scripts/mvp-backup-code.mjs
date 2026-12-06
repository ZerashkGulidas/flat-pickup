// 씨앗 복구 코드(core/backup-code.mjs, 작업기록 3.96) 시험. 체인 없이 돈다.
//
//   node scripts/mvp-backup-code.mjs
import assert from 'node:assert/strict';
import { encodeBackup, decodeBackup, normalizeBackup, backupFileText } from '../core/backup-code.mjs';

const cases = [];
const it = (name, fn) => cases.push([name, fn]);
const seeds = ['0x' + '00'.repeat(32), '0x' + 'ff'.repeat(32), '0x' + Array.from({ length: 32 }, (_, i) => (i * 37 + 11).toString(16).padStart(2, '0').slice(-2)).join('')];

it('되돌리기: 씨앗 → 코드 → 씨앗(손님·가게)', () => {
  for (const s of seeds) for (const role of ['customer', 'store']) {
    const code = encodeBackup(s, role);
    assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/, '4글자씩 14묶음, 헷갈리는 글자 없음');
    assert.equal(decodeBackup(code, role), s);
  }
});

it('옮겨 적을 때의 흔한 차이(소문자, 공백, 하이픈 없음, O와 0, I·L과 1)는 받아 준다', () => {
  const s = seeds[2];
  const code = encodeBackup(s, 'store');
  assert.equal(decodeBackup(code.toLowerCase().replace(/-/g, ' '), 'store'), s);
  assert.equal(decodeBackup(code.replace(/-/g, ''), 'store'), s);
  assert.equal(decodeBackup(` ${code}\n`, 'store'), s);
  assert.equal(decodeBackup(code.replace(/0/g, 'O').replace(/1/g, 'l'), 'store'), s);
  assert.equal(normalizeBackup('ab-cd io l'), 'ABCD101');
});

it('틀린 글자·길이·역할은 알린다', () => {
  const code = encodeBackup(seeds[2], 'customer');
  // 한 글자를 바꾸면 검사값이 맞지 않는다(앞 글자 = 판이 바뀌는 경우는 판 오류)
  const flip = (c, i) => c.slice(0, i) + (c[i] === 'A' ? 'B' : 'A') + c.slice(i + 1);
  let caught = 0;
  for (let i = 5; i < code.length; i += 3) {
    if (code[i] === '-') continue;
    assert.throws(() => decodeBackup(flip(code, i), 'customer'), /맞지 않습니다|판의 복구 코드/);
    caught++;
  }
  assert.ok(caught > 10);
  assert.throws(() => decodeBackup(code.slice(0, -5), 'customer'), /56글자입니다\(지금 52글자\)/);
  assert.throws(() => decodeBackup(code.replace(/^./, 'U'), 'customer'), /쓰지 않는 글자/);
  assert.throws(() => decodeBackup('', 'customer'), /넣으세요/);
  assert.throws(() => decodeBackup(code, 'store'), /손님 계정의 복구 코드입니다/);
  assert.throws(() => decodeBackup(encodeBackup(seeds[2], 'store'), 'customer'), /가게 계정의 복구 코드입니다/);
  assert.throws(() => encodeBackup('0x1234', 'store'), /32바이트/);
});

it('저장 파일에 코드·주소·경고가 들어간다(서비스 이름은 넘겨받은 것만)', () => {
  const code = encodeBackup(seeds[1], 'store');
  const t = backupFileText({ code, role: 'store', name: '시험 이름', origin: 'https://a.pages.dev', address: '0xabc', date: '2026-12-06' });
  assert.ok(t.includes(code) && t.includes('https://a.pages.dev/store') && t.includes('시험 이름 가게 계정 복구 코드') && t.includes('비밀입니다'));
});

for (const [name, fn] of cases) {
  await fn();
  console.log(`통과: ${name}`);
}
console.log(`복구 코드 시험 ${cases.length}개 통과`);
