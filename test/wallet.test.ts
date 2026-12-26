// Replays real mainnet ElectrumX answers (scripts/record-fixture.py) and
// compares the wallet's result with what the Nember node itself said.
import { describe, expect, it } from 'vitest';
import { ServerError } from '../src/electrum.ts';
import {
  AnchorError, ChainError, type Server, checkedHeader, extendFrontier, frontierRoot, headerAt, isCheckpoint,
  merkleRootFromProof, nextBits, targetToBits, txidOf, verifyChain,
} from '../src/chain.ts';
import { bitsToTarget } from '../src/emberpow.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { buildPayment } from '../src/tx.ts';
import { Keychain } from '../src/keys.ts';
import { MAINNET as LIVE, type NemberNetwork } from '../src/network.ts';
import { DEEP_GAP, type SeenTxs, broadcast, feeRate, scanWallet, scriptHash, spendable } from '../src/wallet.ts';
import { addressScript } from '../src/keys.ts';
import { Transaction } from '@scure/btc-signer';

import recorded from './fixtures/wallet_replay.json' with { type: 'json' };

// The recorder (Python) writes keys with spaces; use JavaScript's form.
const fx = {
  expected: recorded.expected,
  answers: Object.fromEntries(Object.entries(recorded.answers).map(([k, v]) => [JSON.stringify(JSON.parse(k)), v])) as Record<string, any>,
};
const expected = fx.expected as unknown as {
  tip: number; addresses: [string, string]; confirmed: string; immature: string; tx_count: number; utxo_count: number;
};
const [MINER, OTHER] = expected.addresses;
// The recorded answers start at block 9600, the checkpoint of wallet 0.1.0.
const MAINNET: NemberNetwork = {
  ...LIVE,
  checkpoint: {
    height: 9600,
    hash: '0000000004e60b22650f814b2b92be59b2561ab0f746a8523559557ebbb41332',
    frontier: [
      { size: 8192, root: 'ead52d00a9a27ea2a02428f3f979d4bf343f30f382a5f6f1829f88d65c3ba21c' },
      { size: 1024, root: '7af1939b9eaa9875bfb7ef831ae97cbe6148e1fdfe79c334c4bbee147c6e1d96' },
      { size: 256, root: '4ea33ca2f56e78631b3f0921bcaefae27442fcf30c59ca47174c68103f253eeb' },
      { size: 128, root: '33e11ddc62ed93f794246e9de448eb10b63536a223eec24b08a30f87db01c248' },
      { size: 1, root: '0000000004e60b22650f814b2b92be59b2561ab0f746a8523559557ebbb41332' },
    ],
  },
};

/** ElectrumX's blockchain.block.header [9600, 9600] root, equal to the one scripts/checkpoint-gen.py computes from the node. */
const CP_ROOT = '90ba6afc50cf7e4353799cc1d7146cebab3aee04c890f2849e4de3c64a5c4c10';

type Answers = Record<string, unknown>;

/** Answers recorded requests; single headers are cut from the recorded header chunks. */
class Replay implements Server {
  answers: Answers;
  headers = new Map<number, string>();
  calls: string[] = [];
  constructor(answers: Answers = fx.answers) {
    this.answers = structuredClone(answers);
    for (const [k, v] of Object.entries(this.answers)) {
      const [m, p] = JSON.parse(k) as [string, number[]];
      if (m !== 'blockchain.block.headers') continue;
      const hex = (v as { headers: string[] }).headers.join('');
      for (let i = 0; i < p[1]!; i++) this.headers.set(p[0]! + i, hex.slice(i * 240, (i + 1) * 240));
    }
  }
  async request(method: string, params: unknown[]): Promise<unknown> {
    const key = JSON.stringify([method, params]);
    this.calls.push(method);
    if (key in this.answers) return structuredClone(this.answers[key]);
    if (method === 'blockchain.block.headers') {
      // Cut the asked range from the widest recorded (or test-changed) answer that covers it.
      const [from, n] = params as [number, number];
      let best: [number, any] | undefined;
      for (const [k, v] of Object.entries(this.answers)) {
        const [m, p] = JSON.parse(k) as [string, number[]];
        if (m === method && p[0]! <= from && p[0]! + p[1]! >= from + n && (!best || p[0]! < best[0])) best = [p[0]!, v];
      }
      if (best) {
        const [start, v] = best;
        const hex = (v.headers as string[]).join('').slice((from - start) * 240, (from - start + n) * 240);
        return { ...v, count: v.count === undefined || v.count >= n ? n : v.count, headers: [hex] };
      }
    }
    if (method === 'blockchain.block.header' && params.length === 1 && this.headers.has(params[0] as number)) {
      return this.headers.get(params[0] as number);
    }
    if (method === 'blockchain.scripthash.get_history') return []; // unused address
    throw new ServerError('the server refused the request');
  }
  set(method: string, params: unknown[], value: unknown) {
    this.answers[JSON.stringify([method, params])] = value;
  }
  get(method: string, params: unknown[]): any {
    return this.answers[JSON.stringify([method, params])];
  }
}

/** Real keys for the empty addresses, the two recorded addresses at receive 0 and 5. */
const real = new Keychain(MAINNET, 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
const keys = {
  address: (chain: 0 | 1, i: number) => (chain === 0 && i === 0 ? MINER : chain === 0 && i === 5 ? OTHER : real.address(chain, i)),
  privateKey: (chain: 0 | 1, i: number) => real.privateKey(chain, i),
} as unknown as Keychain;

const flip = (hex: string, at: number) => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
const histories = (s: Replay) =>
  [MINER, OTHER].flatMap((a) => s.get('blockchain.scripthash.get_history', [scriptHash(addressScript(MAINNET, a))]) as Array<{ tx_hash: string; height: number }>);

describe('scanWallet against recorded mainnet data', () => {
  it('search deeper: finds a payment after 300 unused addresses, as a Nember Core wallet can have', async () => {
    // The recorded miner address sits at receive index 300 here; nothing before it.
    const far = {
      address: (chain: 0 | 1, i: number) => (chain === 0 && i === 300 ? MINER : real.address(chain, i)),
      privateKey: (chain: 0 | 1, i: number) => real.privateKey(chain, i),
    } as unknown as Keychain;
    const count = (r: Replay) => r.calls.filter((c) => c === 'blockchain.scripthash.get_history').length;

    const normal = new Replay();
    const n = await scanWallet(MAINNET, [normal], far);
    expect(n.nextReceive).toBe(0); // the normal search stops after 20 unused addresses
    expect(n.coins.length).toBe(0);
    expect(count(normal)).toBe(40);

    const deepServer = new Replay();
    let seen = 0;
    const d = await scanWallet(MAINNET, [deepServer], far, [], undefined, 1, { gap: DEEP_GAP, onAddresses: (x) => { seen = x; } });
    expect(d.nextReceive).toBe(301);
    expect(d.coins.length).toBeGreaterThan(0);
    expect(count(deepServer)).toBe(1320 + 1000); // 301 + 1000 rounded up to whole batches of 20, and the change chain
    expect(seen).toBe(2320);

    // Later normal scans remember how far the deeper search found coins.
    const later = await scanWallet(MAINNET, [new Replay()], far, [], undefined, 1, { known: { 0: d.nextReceive } });
    expect(later.nextReceive).toBe(301);
    expect(later.confirmed + later.immature).toBe(d.confirmed + d.immature);
  });

  it('search depth is capped', async () => {
    const r = new Replay();
    await scanWallet(MAINNET, [r], real, [], undefined, 1, { gap: 10 ** 9 });
    expect(r.calls.filter((c) => c === 'blockchain.scripthash.get_history').length).toBe(2 * DEEP_GAP);
  });

  it('finds the same coins and balance as the Nember node', async () => {
    const s = await scanWallet(MAINNET, [new Replay(), new Replay()], keys);
    expect(s.tip).toBe(expected.tip);
    expect(s.confirmed.toString()).toBe(expected.confirmed);
    expect(s.immature.toString()).toBe(expected.immature);
    expect(s.pending).toBe(0n);
    expect(s.coins.length).toBe(expected.utxo_count);
    expect(s.history.length).toBe(expected.tx_count);
    expect(s.nextReceive).toBe(6);
    expect(s.nextChange).toBe(0);
    expect(s.warnings).toEqual([]);
    expect(s.disagree).toBe(false);
    // History adds up to the balance.
    expect(s.history.reduce((t, h) => t + h.delta, 0n)).toBe(s.confirmed + s.immature);
    expect(s.history.map((h) => h.height)).toEqual([...s.history.map((h) => h.height)].sort((a, b) => b - a));
  });

  it('does not fetch or prove a checked transaction again, and gives the same result', async () => {
    const seen: SeenTxs = new Map();
    const count = (r: Replay, m: string) => r.calls.filter((c) => c === m).length;
    const one = new Replay();
    const a = await scanWallet(MAINNET, [one, new Replay()], keys, [], undefined, 2, { seen });
    expect(count(one, 'blockchain.transaction.get')).toBe(expected.tx_count);
    const two = new Replay();
    const b = await scanWallet(MAINNET, [two, new Replay()], keys, [], undefined, 2, { seen });
    expect(count(two, 'blockchain.transaction.get')).toBe(0);
    expect(count(two, 'blockchain.transaction.get_merkle')).toBe(0);
    expect([b.confirmed, b.immature, b.pending]).toEqual([a.confirmed, a.immature, a.pending]);
    expect(b.history).toEqual(a.history);
  });

  it('proves a checked transaction again when its block changed', async () => {
    const seen: SeenTxs = new Map();
    await scanWallet(MAINNET, [new Replay()], keys, [], undefined, 1, { seen });
    // The server now names another height for a transaction it had proved before.
    const s = new Replay();
    const e = histories(s).find((x) => x.height > 9601)!;
    const proof = s.get('blockchain.transaction.get_merkle', [e.tx_hash, e.height]);
    s.set('blockchain.transaction.get_merkle', [e.tx_hash, e.height - 1], { ...proof, block_height: e.height - 1 });
    e.height -= 1;
    await expect(scanWallet(MAINNET, [s], keys, [], undefined, 1, { seen })).rejects.toThrow(/not in the block/);
    // Another block at the same height (a reorganisation), or an anchor that is not in this chain: proved again too.
    for (const spoil of [
      (p: any) => { p.blockHash = 'ab'.repeat(32); p.anchor = null; },
      (p: any) => { if (p.anchor) p.anchor.hash = 'cd'.repeat(32); p.blockHash = 'ab'.repeat(32); },
    ]) {
      for (const x of seen.values()) if (x.proof) spoil(x.proof);
      const r = new Replay();
      const again = await scanWallet(MAINNET, [r], keys, [], undefined, 1, { seen });
      expect(r.calls.filter((c) => c === 'blockchain.transaction.get_merkle').length).toBe(expected.tx_count);
      expect(again.confirmed.toString()).toBe(expected.confirmed);
    }
  });

  it('the checkpoint in the release is well formed and has the root both servers gave', () => {
    expect(isCheckpoint(LIVE.checkpoint)).toBe(true);
    expect(LIVE.checkpoint.height).toBe(35000);
    expect(frontierRoot(LIVE.checkpoint.frontier)).toBe('f4022cf28058f5d09cdcc2a32f2e6fe7c0c10b81f467e29633d0a23050cd14e2');
  });

  it('offers only mature, confirmed coins for spending, with the previous transaction', async () => {
    const server = new Replay();
    const s = await scanWallet(MAINNET, [server], keys);
    const coins = await spendable(MAINNET, server, keys, s);
    expect(coins.reduce((t, c) => t + c.value, 0n).toString()).toBe(expected.confirmed);
    for (const c of coins) expect(c.prevTx.length).toBeGreaterThan(60);
  });

  it('a witness change does not change the txid (coinbase witness is not covered)', async () => {
    const s = new Replay();
    const tx = histories(s)[0]!.tx_hash;
    const raw = s.get('blockchain.transaction.get', [tx]) as string;
    expect(raw.slice(8, 12)).toBe('0001'); // segwit marker and flag
    expect(txidOf(hexToBytes(flip(raw, raw.length - 20)))).toBe(tx);
  });

  it('accepts witness-format previous transactions, and refuses to sign with a key that is not the owner key', async () => {
    const server = new Replay();
    const s = await scanWallet(MAINNET, [server], keys);
    const coins = await spendable(MAINNET, server, keys, s);
    // The test has no real keys for these strangers' addresses: signing must fail at the key check,
    // which comes after the previous transaction was read and matched to the coin.
    expect(() =>
      buildPayment(MAINNET, coins, { to: OTHER, amount: 100_000_000n, sendAll: false, feePerByte: 1000n, changeAddress: real.address(1, 0) }),
    ).toThrow(/pubKey/);
  });

  it('refuses a transaction that does not match its id', async () => {
    const s = new Replay();
    const tx = histories(s)[0]!.tx_hash;
    const raw = s.get('blockchain.transaction.get', [tx]) as string;
    // Byte 40 is inside the first input's outpoint, which the txid covers.
    s.set('blockchain.transaction.get', [tx], flip(raw, 40));
    await expect(scanWallet(MAINNET, [s], keys)).rejects.toThrow(/different transaction/);
  });

  it('refuses a transaction whose merkle proof does not lead to the block', async () => {
    const s = new Replay();
    const e = histories(s).find((h) => h.height > 0)!;
    const proof = s.get('blockchain.transaction.get_merkle', [e.tx_hash, e.height]);
    if (proof.merkle.length > 0) proof.merkle[0] = flip(proof.merkle[0], 5);
    else proof.pos = 1;
    await expect(scanWallet(MAINNET, [s], keys)).rejects.toThrow();
  });

  it('refuses a transaction placed in a different block', async () => {
    const s = new Replay();
    const minerHash = scriptHash(addressScript(MAINNET, MINER));
    const hist = s.get('blockchain.scripthash.get_history', [minerHash]) as Array<{ tx_hash: string; height: number }>;
    const e = hist.find((h) => h.height > 9601 && !histories(s).some((o) => o.tx_hash === h.tx_hash && o !== h))!;
    const proof = s.get('blockchain.transaction.get_merkle', [e.tx_hash, e.height]);
    s.set('blockchain.transaction.get_merkle', [e.tx_hash, e.height - 1], { ...proof, block_height: e.height - 1 });
    e.height -= 1;
    await expect(scanWallet(MAINNET, [s], keys)).rejects.toThrow(/not in the block/);
  });

  it('warns when the second server disagrees, and when it cannot be reached', async () => {
    const other = new Replay();
    other.headers.set(expected.tip, flip(other.headers.get(expected.tip)!, 150));
    const a = await scanWallet(MAINNET, [new Replay(), other], keys);
    expect(a.warnings.join()).toMatch(/disagree/);
    expect(a.disagree).toBe(true);

    const down: Server = { request: () => Promise.reject(new ServerError('could not connect')) };
    const b = await scanWallet(MAINNET, [new Replay(), down], keys);
    expect(b.warnings.join()).toMatch(/Could not reach the second server/);
    expect(b.disagree).toBe(false); // missing is not the same as disagreeing
    expect(b.compared).toBe(false); // but the wallet must not send
    expect(a.compared).toBe(true);
    expect(b.agreed).toBe(9600); // nothing above the starting block counts as confirmed
    expect(a.agreed).toBe(9600);
    expect(b.confirmed + b.immature).toBeLessThan(BigInt(expected.confirmed) + BigInt(expected.immature));
  });

  it('with only one server connected, nothing new is confirmed', async () => {
    const s = await scanWallet(MAINNET, [new Replay()], keys, [], undefined, 2);
    expect(s.agreed).toBe(9600);
    expect(s.warnings.join()).toMatch(/Only one server/);
    for (const c of await spendable(MAINNET, new Replay(), keys, s)) {
      expect(s.coins.find((x) => x.txid === c.txid && x.vout === c.vout)!.height).toBeLessThanOrEqual(9600);
    }
  });
});

describe('verifyChain', () => {
  const chunkKey = JSON.stringify(['blockchain.block.headers', [9420, 285]]);
  const first = 9420;

  it('checks every header from 180 blocks before the checkpoint to the tip', async () => {
    const v = await verifyChain(MAINNET, new Replay());
    expect(v.tip).toBe(expected.tip);
    expect(v.headers.get(9600)!.hash).toBe(MAINNET.checkpoint.hash);
    expect(v.next.height).toBe(9600); // the tip is less than 200 blocks above the checkpoint
    expect(frontierRoot(v.next.frontier)).toBe(CP_ROOT);
  });

  it('refuses a chain without our trusted block', async () => {
    const bad = { ...MAINNET.checkpoint, hash: '00'.repeat(32) };
    await expect(verifyChain(MAINNET, new Replay(), bad)).rejects.toThrow(AnchorError);
    await expect(verifyChain(MAINNET, new Replay(), { ...bad, frontier: [] })).rejects.toThrow(/bad checkpoint/);
  });

  it('refuses a broken chain: changed header, wrong height, wrong tip', async () => {
    const base = (fx.answers[chunkKey].headers as string[]).join('');
    const at = (h: number, byte: number) => (h - first) * 240 + byte * 2;
    const chunk = (hex: string) => (s: Replay) => s.set('blockchain.block.headers', [9420, 285], { count: 285, max: 2016, headers: [hex] });
    const cases: Array<[string, (s: Replay) => void, RegExp]> = [
      // merkle root of block 9650 changed: its hash changes, so 9651 no longer links (or the target fails)
      ['changed header', chunk(flip(base, at(9650, 50))), /chain|target/],
      // nHeight field (offset 76) of block 9610 changed
      ['wrong height', chunk(flip(base, at(9610, 76) + 1)), /height|target/],
      // a block before the checkpoint changed: it no longer links to the checkpoint
      ['changed old header', chunk(flip(base, at(9500, 50))), /chain|target/],
      ['wrong count', (s) => s.set('blockchain.block.headers', [9420, 285], { ...s.get('blockchain.block.headers', [9420, 285]), count: 5 }), /number of headers/],
      ['cut short', chunk(base.slice(0, -240)), /short/],
      ['tip differs', (s) => s.set('blockchain.headers.subscribe', [], { height: expected.tip, hex: '00'.repeat(120) }), /tip|target|height/],
      ['behind checkpoint', (s) => s.set('blockchain.headers.subscribe', [], { height: 100, hex: '00'.repeat(120) }), /behind/],
      ['impossible tip', (s) => s.set('blockchain.headers.subscribe', [], { height: 50_000_000, hex: '00'.repeat(120) }), /impossibly high/],
    ];
    for (const [name, change, msg] of cases) {
      const s = new Replay();
      change(s);
      await expect(verifyChain(MAINNET, s), name).rejects.toThrow(msg);
    }
  });

  it('refuses headers more than two hours in the future', async () => {
    const v = await verifyChain(MAINNET, new Replay());
    const tipTime = v.headers.get(expected.tip)!.time;
    await expect(verifyChain(MAINNET, new Replay(), undefined, undefined, tipTime - 7201)).rejects.toThrow(/future/);
    await expect(verifyChain(MAINNET, new Replay(), undefined, undefined, tipTime - 7200)).resolves.toBeTruthy();
  });
});

describe('difficulty (DarkGravityWave, as the node)', () => {
  const headers = (fx.answers[JSON.stringify(['blockchain.block.headers', [9420, 285]])].headers as string[]).join('');
  const all = Array.from({ length: 285 }, (_, i) => checkedHeader(MAINNET, hexToBytes(headers.slice(i * 240, (i + 1) * 240)), 9420 + i));

  it('gives the nBits of every recorded mainnet block 9600..9704', () => {
    for (let i = 180; i < all.length; i++) {
      expect(nextBits(MAINNET, all.slice(0, i), 9420 + i - 1, all[i]!.time), `block ${9420 + i}`).toBe(all[i]!.bits);
    }
  });

  it('starts at the limit, and a slower or faster chain moves the difficulty', () => {
    expect(targetToBits(MAINNET.powLimit)).toBe(0x1e0fffff);
    expect(nextBits(MAINNET, all.slice(0, 100), 179, all[100]!.time)).toBe(0x1e0fffff); // fewer than 180 blocks
    const past = all.slice(0, 180);
    const real = nextBits(MAINNET, past, 9599, all[180]!.time);
    const slow = past.map((h, i) => ({ ...h, time: h.time + i * 30 })); // blocks came slower: easier
    const fast = past.map((h, i) => ({ ...h, time: h.time - i * 20 })); // faster: harder
    expect(bitsToTarget(nextBits(MAINNET, slow, 9599, all[180]!.time))).toBeGreaterThan(bitsToTarget(real));
    expect(bitsToTarget(nextBits(MAINNET, fast, 9599, all[180]!.time))).toBeLessThan(bitsToTarget(real));
  });

  it('compact encoding matches the node (GetCompact)', () => {
    for (const bits of [0x1d00ffff, 0x1c0fffff, 0x1b04864c, 0x1e0fffff, 0x03123456, 0x04123456, 0x02008000]) {
      expect(targetToBits(bitsToTarget(bits)), bits.toString(16)).toBe(bits);
    }
    expect(targetToBits(0x80n)).toBe(0x02008000); // top bit set: one more byte
  });
});

describe('header tree proofs (old headers)', () => {
  it('the checkpoint frontier gives the root the node\'s block hashes give', () => {
    expect(frontierRoot(MAINNET.checkpoint.frontier)).toBe(CP_ROOT);
    // the same frontier built leaf by leaf: 9601 = 8192 + 1024 + 256 + 128 + 1
    const f = MAINNET.checkpoint.frontier;
    expect(extendFrontier(f.slice(0, 4), [MAINNET.checkpoint.hash])).toEqual(f);
    expect(isCheckpoint(MAINNET.checkpoint)).toBe(true);
    expect(isCheckpoint({ ...MAINNET.checkpoint, height: 9601 })).toBe(false);
    expect(isCheckpoint({ ...MAINNET.checkpoint, frontier: [...f].reverse() })).toBe(false);
  });

  it('extendFrontier gives the same root as the whole Electrum tree, for 1 to 70 leaves', () => {
    const d2 = (b: Uint8Array) => sha256(sha256(b));
    const leaves = Array.from({ length: 70 }, (_, i) => bytesToHex(d2(new Uint8Array([i]))));
    const naive = (hs: string[]) => {
      let level: Uint8Array[] = hs.map((h) => hexToBytes(h).reverse());
      while (level.length > 1) {
        if (level.length & 1) level.push(level[level.length - 1]!);
        const up: Uint8Array[] = [];
        for (let i = 0; i < level.length; i += 2) {
          const pair = new Uint8Array(64);
          pair.set(level[i]!, 0);
          pair.set(level[i + 1]!, 32);
          up.push(d2(pair));
        }
        level = up;
      }
      return bytesToHex(level[0]!.reverse());
    };
    for (let n = 1; n <= 70; n++) {
      const f = extendFrontier([{ size: 1, root: leaves[0]! }], leaves.slice(1, n));
      expect(frontierRoot(f), `n=${n}`).toBe(naive(leaves.slice(0, n)));
      expect(isCheckpoint({ height: n - 1, hash: leaves[n - 1], frontier: f })).toBe(true);
    }
  });

  it('proves a header older than the checkpoint, and refuses a changed proof', async () => {
    const view = await verifyChain(MAINNET, new Replay());
    expect((await headerAt(MAINNET, new Replay(), view, 9194)).height).toBe(9194);
    const key: [string, unknown[]] = ['blockchain.block.header', [9194, 9600]];
    const good = new Replay().get(...key);
    const cases: Array<[string, unknown]> = [
      ['changed header', { ...good, header: flip(good.header, 100) }],
      ['changed branch', { ...good, branch: [flip(good.branch[0], 5), ...good.branch.slice(1)] }],
      ['short branch', { ...good, branch: good.branch.slice(1) }],
      ['no proof', good.header],
    ];
    for (const [name, answer] of cases) {
      const s = new Replay();
      s.set(...key, answer);
      const v = await verifyChain(MAINNET, s);
      await expect(headerAt(MAINNET, s, v, 9194), name).rejects.toThrow(ChainError);
    }
  });
});

describe('trusted blocks and the second server', () => {
  it('falls back to the checkpoint in the code when a saved block is not on the chain', async () => {
    const saved = { height: 9650, hash: 'ab'.repeat(32), frontier: extendFrontier(MAINNET.checkpoint.frontier, Array(50).fill('cd'.repeat(32))) };
    const s = await scanWallet(MAINNET, [new Replay(), new Replay()], keys, [saved]);
    expect(s.view.base).toBe(MAINNET.checkpoint);
    expect(s.confirmed.toString()).toBe(expected.confirmed);
  });

  it('counts payments as confirmed only in blocks both servers have', async () => {
    const all = await scanWallet(MAINNET, [new Replay(), new Replay()], keys);
    expect(all.agreed).toBe(expected.tip);
    const behind = new Replay();
    const h = 9650;
    behind.set('blockchain.headers.subscribe', [], { height: h, hex: '00' });
    behind.set('blockchain.block.header', [h], (await headerAt(MAINNET, new Replay(), all.view, h)).raw.reduce((a, b) => a + b.toString(16).padStart(2, '0'), ''));
    const s = await scanWallet(MAINNET, [new Replay(), behind], keys);
    expect(s.agreed).toBe(h);
    expect(s.warnings.join()).toMatch(/behind/);
    expect(s.confirmed + s.pending + s.immature).toBe(all.confirmed + all.pending + all.immature);
    expect(s.pending).toBeGreaterThan(0n);
    for (const c of await spendable(MAINNET, new Replay(), keys, s)) {
      expect(s.coins.find((x) => x.txid === c.txid && x.vout === c.vout)!.height).toBeLessThanOrEqual(h);
    }
  });
});

describe('merkle proofs', () => {
  it('a single-transaction block has the txid as its root', () => {
    const txid = 'ab'.repeat(32);
    expect(merkleRootFromProof(txid, { blockHeight: 1, pos: 0, branch: [] })).toBe(txid);
    expect(() => merkleRootFromProof(txid, { blockHeight: 1, pos: 1, branch: [] })).toThrow();
  });
});

describe('fees and sending', () => {
  const srv = (info: unknown): Server => ({ request: async () => info });
  it('uses the minimum, follows a higher server rate, but at most 10 times', async () => {
    expect(await feeRate(MAINNET, srv({ mempoolminfee: 0.01, minrelaytxfee: 0.01 }))).toBe(1000n);
    expect(await feeRate(MAINNET, srv({ mempoolminfee: 0.03, minrelaytxfee: 0.01 }))).toBe(3000n);
    expect(await feeRate(MAINNET, srv({ mempoolminfee: 0.9, minrelaytxfee: 0.01 }))).toBe(10000n);
    expect(await feeRate(MAINNET, srv({ mempoolminfee: 0.0001, minrelaytxfee: 0.0001 }))).toBe(1000n);
    expect(await feeRate(MAINNET, srv('garbage'))).toBe(1000n);
  });

  it('checks that the server accepted the same transaction', async () => {
    const id = 'cd'.repeat(32);
    await expect(broadcast(srv(id), '00', id)).resolves.toBeUndefined();
    await expect(broadcast(srv('ef'.repeat(32)), '00', id)).rejects.toThrow(/different/);
    await expect(broadcast(srv('<script>'), '00', id)).rejects.toThrow(ServerError);
  });
});

// A server that lies. It can hide things or make the balance look
// smaller, but never larger and spendable, and none of its text reaches the page.
describe('a lying server', () => {
  const HTML = '<img src=x onerror=alert(1)>';
  const minerHash = scriptHash(addressScript(MAINNET, MINER));
  /** A made-up payment of 1 000 000 NEMB to our address, spending a coin that does not exist. */
  function madeUp(): { id: string; hex: string } {
    const t = new Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
    t.addInput({ txid: hexToBytes('aa'.repeat(32)), index: 0 });
    t.addOutput({ script: addressScript(MAINNET, MINER), amount: 100_000_000_000_000n });
    const raw = t.unsignedTx;
    return { id: txidOf(raw), hex: bytesToHex(raw) };
  }
  const total = (s: { confirmed: bigint; immature: bigint }) => s.confirmed + s.immature;

  it('balance: a made-up payment waiting for a block shows only as pending, and is never offered for sending', async () => {
    const s = new Replay();
    const fake = madeUp();
    s.set('blockchain.scripthash.get_history', [minerHash], [...s.get('blockchain.scripthash.get_history', [minerHash]), { tx_hash: fake.id, height: 0 }]);
    s.set('blockchain.transaction.get', [fake.id], fake.hex);
    const w = await scanWallet(MAINNET, [s, new Replay()], keys);
    expect(w.pending).toBe(100_000_000_000_000n);
    expect(w.confirmed.toString()).toBe(expected.confirmed);
    expect(w.immature.toString()).toBe(expected.immature);
    const coins = await spendable(MAINNET, s, keys, w);
    expect(coins.some((c) => c.txid === fake.id)).toBe(false);
    expect(coins.reduce((t, c) => t + c.value, 0n).toString()).toBe(expected.confirmed);
  });

  it('balance: the same made-up payment claimed to be in a block is refused (no merkle proof leads there)', async () => {
    const s = new Replay();
    const fake = madeUp();
    const real = histories(s).find((h) => h.height > 0)!;
    s.set('blockchain.scripthash.get_history', [minerHash], [...s.get('blockchain.scripthash.get_history', [minerHash]), { tx_hash: fake.id, height: real.height }]);
    s.set('blockchain.transaction.get', [fake.id], fake.hex);
    // Reuse the proof of a real transaction in that block: it leads to the root only from the real txid.
    s.set('blockchain.transaction.get_merkle', [fake.id, real.height], s.get('blockchain.transaction.get_merkle', [real.tx_hash, real.height]));
    await expect(scanWallet(MAINNET, [s], keys)).rejects.toThrow(ChainError);
    // ...and a proof for a block above the chain the server itself showed is refused too.
    s.set('blockchain.scripthash.get_history', [minerHash], [{ tx_hash: fake.id, height: expected.tip + 11 }]);
    await expect(scanWallet(MAINNET, [s], keys)).rejects.toThrow(/above the tip/);
    // Just above it a block may have been found during the scan: the payment only waits.
    s.set('blockchain.scripthash.get_history', [minerHash], [{ tx_hash: fake.id, height: expected.tip + 1 }]);
    const w = await scanWallet(MAINNET, [s], keys);
    expect(w.confirmed).toBe(0n);
    expect(w.pending).toBeGreaterThan(0n);
    expect(w.history.find((h) => h.txid === fake.id)?.height).toBe(0);
  });

  it('balance: hiding a block, or a whole payment, can only make the balance smaller', async () => {
    const s = new Replay();
    const hist = s.get('blockchain.scripthash.get_history', [minerHash]) as Array<{ tx_hash: string; height: number }>;
    hist[0]!.height = 0; // "not in a block yet"
    const a = await scanWallet(MAINNET, [s, new Replay()], keys);
    expect(total(a)).toBeLessThan(BigInt(expected.confirmed) + BigInt(expected.immature));
    expect(a.pending).toBeGreaterThan(0n);
    s.set('blockchain.scripthash.get_history', [minerHash], hist.slice(1)); // left out
    const b = await scanWallet(MAINNET, [s, new Replay()], keys);
    expect(total(b) + b.pending).toBeLessThan(BigInt(expected.confirmed) + BigInt(expected.immature));
  });

  it('amount: a changed previous transaction is refused before anything is signed', async () => {
    const good = new Replay();
    const w = await scanWallet(MAINNET, [good], keys);
    const coin = (await spendable(MAINNET, good, keys, w))[0]!;
    const liar = new Replay();
    const raw = liar.get('blockchain.transaction.get', [coin.txid]) as string;
    // Raise the amount of the coin's output: the 8 bytes before its script.
    const t = Transaction.fromRaw(hexToBytes(raw), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    t.updateOutput(coin.vout, { amount: coin.value * 1000n }, true);
    const changed = bytesToHex(t.toBytes(true, true));
    expect(changed).not.toBe(raw);
    liar.set('blockchain.transaction.get', [coin.txid], changed);
    await expect(spendable(MAINNET, liar, keys, w)).rejects.toThrow(/different transaction/);
  });

  it('fee: a lying fee rate never goes over 10 times the minimum, and odd values give the minimum', async () => {
    const srv = (info: unknown): Server => ({ request: async () => info });
    const lies = [
      { mempoolminfee: 1, minrelaytxfee: 1 }, // 100 times
      { mempoolminfee: 1e308, minrelaytxfee: 0.01 },
      { mempoolminfee: Number.NaN, minrelaytxfee: 0.01 },
      { mempoolminfee: -5, minrelaytxfee: -5 },
      { mempoolminfee: '0.5', minrelaytxfee: '0.5' },
      { mempoolminfee: true, minrelaytxfee: true },
      { mempoolminfee: [0.5], minrelaytxfee: 0.01 },
      { mempoolminfee: HTML, minrelaytxfee: HTML },
      HTML, null, [], 42,
    ];
    for (const info of lies) {
      const r = await feeRate(MAINNET, srv(info));
      expect(r).toBeGreaterThanOrEqual(MAINNET.minFeePerByte);
      expect(r).toBeLessThanOrEqual(MAINNET.minFeePerByte * 10n);
    }
    expect(await feeRate(MAINNET, srv({ mempoolminfee: '0.5', minrelaytxfee: '0.5' }))).toBe(MAINNET.minFeePerByte);
    expect(await feeRate(MAINNET, srv({ mempoolminfee: true, minrelaytxfee: true }))).toBe(MAINNET.minFeePerByte);
  });

  it('HTML: text in place of any answer stops the scan, and the error carries none of it', async () => {
    const hist0 = histories(new Replay()).find((h) => h.height > 0)!;
    const cases: Array<[string, (s: Replay) => void]> = [
      ['tip', (s) => s.set('blockchain.headers.subscribe', [], HTML)],
      ['tip height', (s) => s.set('blockchain.headers.subscribe', [], { height: HTML, hex: '00'.repeat(80) })],
      ['headers', (s) => {
        for (const k of Object.keys(s.answers)) if (k.startsWith('["blockchain.block.headers"')) s.answers[k] = { count: 1, max: 2016, headers: [HTML] };
      }],
      ['history', (s) => s.set('blockchain.scripthash.get_history', [minerHash], HTML)],
      ['history txid', (s) => s.set('blockchain.scripthash.get_history', [minerHash], [{ tx_hash: HTML, height: 1 }])],
      ['history height', (s) => s.set('blockchain.scripthash.get_history', [minerHash], [{ tx_hash: hist0.tx_hash, height: HTML }])],
      ['transaction', (s) => s.set('blockchain.transaction.get', [hist0.tx_hash], HTML)],
      ['merkle', (s) => s.set('blockchain.transaction.get_merkle', [hist0.tx_hash, hist0.height], { block_height: hist0.height, pos: 0, merkle: [HTML] })],
    ];
    for (const [name, lie] of cases) {
      const s = new Replay();
      lie(s);
      const err = await scanWallet(MAINNET, [s], keys).then(() => undefined, (e: unknown) => e as Error);
      expect(err, name).toBeInstanceOf(Error);
      expect(err!.message, name).not.toMatch(/[<>]/);
    }
    // The second server's text is only compared, never shown.
    const other = new Replay();
    other.set('blockchain.headers.subscribe', [], { height: HTML, hex: HTML });
    const w = await scanWallet(MAINNET, [new Replay(), other], keys);
    expect(w.warnings.join()).not.toMatch(/[<>]/);
    expect(w.agreed).toBe(9600);
  });
});
