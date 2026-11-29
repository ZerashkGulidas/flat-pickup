#!/usr/bin/env node
// forge가 부르는 solc 대신 쓰는 래퍼. 이 환경은 네이티브 solc 다운로드(binaries.soliditylang.org)가
// 막혀 있어 npm의 solc(soljson, wasm)로 --version과 --standard-json만 처리한다.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const solc = require('solc');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  const v = solc.version().replace('Emscripten.clang', 'Linux.g++');
  process.stdout.write(`solc, the solidity compiler commandline interface\nVersion: ${v}\n`);
  process.exit(0);
}
if (!args.includes('--standard-json')) {
  process.stderr.write('solc wrapper: only --version and --standard-json are supported\n');
  process.exit(1);
}
const bi = args.indexOf('--base-path');
const base = bi >= 0 ? args[bi + 1] : process.cwd();
const includes = [];
args.forEach((a, i) => { if (a === '--include-path') includes.push(args[i + 1]); });
const input = fs.readFileSync(0, 'utf8');
function findImports(p) {
  for (const root of [base, ...includes, process.cwd()]) {
    const f = path.resolve(root, p);
    if (fs.existsSync(f)) return { contents: fs.readFileSync(f, 'utf8') };
  }
  return { error: 'File not found: ' + p };
}
process.stdout.write(solc.compile(input, { import: findImports }));
