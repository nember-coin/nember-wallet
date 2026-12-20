// Add the answers a newer wallet asks for to test/fixtures/wallet_replay.json,
// from a live mainnet ElectrumX: headers from 180 blocks before the checkpoint
// (difficulty check) and merkle proofs of old headers to the checkpoint.
// Usage: node extend-fixture.mjs ws://127.0.0.1:50003
import { readFileSync, writeFileSync } from 'node:fs';
import { ElectrumClient } from '../src/electrum.ts';
import { MAINNET } from '../src/network.ts';

const path = 'test/fixtures/wallet_replay.json';
const fx = JSON.parse(readFileSync(path, 'utf8'));
const c = new ElectrumClient(process.argv[2]!);
await c.connect(MAINNET.genesisHash);
const cp = MAINNET.checkpoint.height;
const tip = fx.expected.tip as number;
const add = async (method: string, params: unknown[]) => {
  fx.answers[JSON.stringify([method, params])] = await c.request(method, params);
  console.log('added', method, JSON.stringify(params));
};
await add('blockchain.block.headers', [cp - 180, tip - (cp - 180) + 1]);
const heights = new Set<number>();
for (const k of Object.keys(fx.answers)) {
  const [m, p] = JSON.parse(k);
  if (m === 'blockchain.transaction.get_merkle' && p[1] < cp) heights.add(p[1]);
}
for (const h of [...heights].sort((a, b) => a - b)) await add('blockchain.block.header', [h, cp]);
fx.source += '; header proofs added by scripts/extend-fixture.ts';
writeFileSync(path, JSON.stringify(fx, null, 1).replace(/^ +/gm, '') + String.fromCharCode(10)); // same layout as the Python recorder
c.close();
