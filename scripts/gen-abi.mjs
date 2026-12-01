// forge 빌드 결과에서 브라우저·Workers가 쓰는 ABI만 뽑아 core/abi.mjs로 쓴다(빌드 시 forge가 필요 없게 커밋해 둔다).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../lib/common.mjs';
spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'forge.mjs'), 'build'], { stdio: 'inherit' });
const pick = (file, name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'out', file, `${name}.json`), 'utf8')).abi;
const out = {
  registryAbi: pick('StoreRegistry.sol', 'StoreRegistry'),
  escrowAbi: pick('OrderEscrow.sol', 'OrderEscrow'),
  factoryAbi: pick('ZeroAccountFactory.sol', 'ZeroAccountFactory'),
  vaultAbi: pick('StoreVault.sol', 'StoreVault'),
};
const js = '// 자동 생성(scripts/gen-abi.mjs). 손으로 고치지 않는다.\n' +
  Object.entries(out).map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`).join('\n') + '\n';
fs.writeFileSync(path.join(ROOT, 'core', 'abi.mjs'), js);
console.log('core/abi.mjs 갱신');
