// Check the wallet's header rules against a live ElectrumX: the whole chain from
// genesis (every DGW difficulty), the checkpoint's header tree root, and a few
// merkle proofs of old headers. Read-only.
// Usage: node scripts/live-chain-check.ts ws://127.0.0.1:50003 [mainnet|testnet]
import { ElectrumClient } from '../src/electrum.ts';
import { frontierRoot, headerAt, verifyChain } from '../src/chain.ts';
import { MAINNET, TESTNET } from '../src/network.ts';

const [url, which = 'mainnet'] = process.argv.slice(2);
const net = which === 'testnet' ? TESTNET : MAINNET;
const c = new ElectrumClient(url!);
await c.connect(net.genesisHash);
const genesisBase = { height: 0, hash: net.genesisHash, frontier: [{ size: 1, root: net.genesisHash }] };

const t0 = Date.now();
const full = await verifyChain(net, c, genesisBase);
console.log(`ok   whole chain 0..${full.tip}: links, heights, targets, DGW difficulty (${((Date.now() - t0) / 1000).toFixed(1)} s)`);

if (net === MAINNET) {
  const cp = net.checkpoint;
  const r = (await c.request('blockchain.block.header', [cp.height, cp.height])) as { root: string };
  const ok = r.root === frontierRoot(cp.frontier);
  console.log(`${ok ? 'ok  ' : 'FAIL'} checkpoint frontier root == server root at ${cp.height}`);
  const fromCp = await verifyChain(net, c);
  const g = (await c.request('blockchain.block.header', [full.next.height, full.next.height])) as { root: string };
  console.log(`${g.root === frontierRoot(full.next.frontier) ? 'ok  ' : 'FAIL'} tree built from genesis == server root at ${full.next.height}`);
  const s = await c.request('blockchain.block.header', [fromCp.next.height, fromCp.next.height]) as { root: string };
  console.log(`${s.root === frontierRoot(fromCp.next.frontier) ? 'ok  ' : 'FAIL'} extended tree root == server root at ${fromCp.next.height}`);
  for (const h of [1, 2, 179, 180, 181, 4095, 4096, 7500, 9600, fromCp.next.height]) {
    fromCp.headers.delete(h);
    const hd = await headerAt(net, c, fromCp, h);
    console.log(`ok   proven header ${h} ${hd.hash.slice(0, 16)}…`);
  }
}
c.close();
