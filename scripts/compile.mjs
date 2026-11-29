// 컨트랙트를 npm의 solc(wasm)로 컴파일해 build/contracts.json에 ABI와 바이트코드를 쓴다.
// 시연 PC(Windows)에서 네이티브 solc나 forge 없이 돌게 하려는 것이다.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const solc = require('solc');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'contracts', 'src');

export function compile() {
  const sources = {};
  for (const f of fs.readdirSync(srcDir).filter((f) => f.endsWith('.sol'))) {
    sources[f] = { content: fs.readFileSync(path.join(srcDir, f), 'utf8') };
  }
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), {
    import: (p) => {
      const f = path.join(srcDir, path.basename(p));
      return fs.existsSync(f) ? { contents: fs.readFileSync(f, 'utf8') } : { error: 'not found ' + p };
    },
  }));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const result = {};
  for (const [file, cs] of Object.entries(out.contracts)) {
    for (const [name, c] of Object.entries(cs)) {
      if (['StoreRegistry', 'OrderEscrow', 'DemoToken'].includes(name)) {
        result[name] = { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
      }
    }
  }
  fs.mkdirSync(path.join(root, 'build'), { recursive: true });
  fs.writeFileSync(path.join(root, 'build', 'contracts.json'), JSON.stringify(result));
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const r = compile();
  console.log('컴파일 완료:', Object.keys(r).join(', '));
}
