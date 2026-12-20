// Block header checks against a server.
//
// What this proves:
//  - Every header from a trusted block (the checkpoint in the code, or one this
//    wallet checked before) to the server's tip forms an unbroken chain: each
//    points to the one before, carries the right height, meets its target,
//    has exactly the difficulty the node's DarkGravityWave rule gives, and
//    keeps the median-time rule.
//  - Older headers are proven with a merkle branch to the header tree root of
//    the trusted block (blockchain.block.header [h, cp_height]).
//  - Every confirmed transaction is in a block of that chain (wallet.ts).
// What it does not prove: the EmberPow light hash does not check the DAG, so a
// server that wants to lie can still build fake headers for new blocks more
// cheaply than real mining. The wallet therefore talks only to its own two
// servers, compares them, and counts a payment as confirmed only in blocks
// both servers have (wallet.ts).
// Copyright (c) 2026 Nember developers. MIT license.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { Transaction } from '@scure/btc-signer';
import { type Header, bitsToTarget, meetsTarget, parseHeader } from './emberpow.ts';
import { type Merkle, ServerError, asHex, asTip, isObject } from './electrum.ts';
import type { Checkpoint, NemberNetwork } from './network.ts';

/** What the wallet needs from a server: ElectrumClient, or a fake in tests. */
export interface Server {
  request(method: string, params: unknown[]): Promise<unknown>;
}

/** The next trusted block is kept this far below the tip (the node's reorg protection is 60 blocks). */
export const ANCHOR_DEPTH = 200;
/** DarkGravityWave looks at this many past blocks. */
export const DGW_PAST = 180;
const SPACING = 60; // seconds per block
/** The node refuses blocks more than two hours ahead of its clock (MAX_FUTURE_BLOCK_TIME). */
export const MAX_FUTURE = 2 * 60 * 60;
const CHUNK = 2016; // most headers ElectrumX sends in one answer

export class ChainError extends Error {}
/** The server's chain does not contain the trusted block: try an older one. */
export class AnchorError extends ChainError {}

const sha256d = (b: Uint8Array) => sha256(sha256(b));
const reverse = (b: Uint8Array) => Uint8Array.from(b).reverse();
const leaf = (displayHex: string) => reverse(hexToBytes(displayHex));
const HEX64 = /^[0-9a-f]{64}$/;

const headerSize = (height: number) => (height === 0 ? 80 : 120);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const o = new Uint8Array(a.length + b.length);
  o.set(a, 0);
  o.set(b, a.length);
  return o;
}

// ---- header merkle tree (Electrum's: a lone last node is paired with itself) ----

/** Root of the tree whose frontier is given (see Checkpoint). */
export function frontierRoot(frontier: Checkpoint['frontier']): string {
  let cur: Uint8Array | null = null;
  let curSize = 0;
  for (let i = frontier.length - 1; i >= 0; i--) {
    const { size, root } = frontier[i]!;
    if (!cur) {
      cur = leaf(root);
      curSize = size;
      continue;
    }
    for (; curSize < size; curSize *= 2) cur = sha256d(concat(cur, cur));
    cur = sha256d(concat(leaf(root), cur));
    curSize *= 2;
  }
  if (!cur) throw new ChainError('empty header tree');
  return bytesToHex(reverse(cur));
}

/** The frontier after appending more block hashes (display order). */
export function extendFrontier(frontier: Checkpoint['frontier'], hashes: string[]): Array<{ size: number; root: string }> {
  const f = frontier.map((x) => ({ size: x.size, root: x.root }));
  for (const h of hashes) {
    f.push({ size: 1, root: h });
    while (f.length >= 2 && f[f.length - 1]!.size === f[f.length - 2]!.size) {
      const r = f.pop()!;
      const l = f.pop()!;
      f.push({ size: l.size * 2, root: bytesToHex(reverse(sha256d(concat(leaf(l.root), leaf(r.root))))) });
    }
  }
  return f;
}

/** A well-formed checkpoint: sizes are falling powers of two adding up to height + 1. */
export function isCheckpoint(v: unknown): v is Checkpoint {
  if (!isObject(v) || typeof v.height !== 'number' || !Number.isSafeInteger(v.height) || v.height < 0) return false;
  if (typeof v.hash !== 'string' || !HEX64.test(v.hash)) return false;
  if (!Array.isArray(v.frontier) || v.frontier.length === 0 || v.frontier.length > 53) return false;
  let total = 0;
  let last = Infinity;
  for (const x of v.frontier as unknown[]) {
    if (!isObject(x) || typeof x.root !== 'string' || !HEX64.test(x.root)) return false;
    const s = x.size;
    if (typeof s !== 'number' || !Number.isSafeInteger(s) || s < 1 || s >= last || 2 ** Math.round(Math.log2(s)) !== s) return false;
    last = s;
    total += s;
  }
  return total === v.height + 1;
}

/** Electrum's branch length for a tree of n leaves: (n - 1).bit_length(). */
const branchLength = (n: number) => (n <= 1 ? 0 : (n - 1).toString(2).length);

// ---- difficulty (node: src/pow.cpp, DarkGravityWave) ----

/** arith_uint256::GetCompact. */
export function targetToBits(t: bigint): number {
  let size = t === 0n ? 0 : Math.ceil(t.toString(2).length / 8);
  let compact = size <= 3 ? Number(t << BigInt(8 * (3 - size))) : Number(t >> BigInt(8 * (size - 3)));
  if (compact & 0x00800000) {
    compact >>>= 8;
    size++;
  }
  return (compact | (size << 24)) >>> 0;
}

/**
 * The nBits a block must have, from the headers before it.
 * `past` ends with the previous block (at `lastHeight`) and holds at least
 * 180 headers when lastHeight >= 180. Nember mainnet and testnet use DGW
 * from block 1, without the minimum-difficulty rule (it needs
 * fPowNoRetargeting too, which only regtest sets), and kawpowLimit = powLimit.
 */
export function nextBits(net: NemberNetwork, past: Header[], lastHeight: number, newTime: number): number {
  const limit = targetToBits(net.powLimit);
  if (lastHeight < DGW_PAST) return limit;
  if (past.length < DGW_PAST) throw new ChainError('not enough headers for the difficulty check');
  let avg = 0n;
  let emberpow = 0;
  for (let n = 1; n <= DGW_PAST; n++) {
    const h = past[past.length - n]!;
    const t = bitsToTarget(h.bits);
    avg = n === 1 ? t : (avg * BigInt(n) + t) / BigInt(n + 1); // as the node: not a true average
    if (h.time >= net.emberpowActivationTime) emberpow++;
  }
  if (newTime >= net.emberpowActivationTime && emberpow !== DGW_PAST) return limit; // kawpowLimit
  const span = DGW_PAST * SPACING;
  const last = past[past.length - 1]!;
  const first = past[past.length - DGW_PAST]!;
  const actual = Math.min(Math.max(last.time - first.time, span / 3), span * 3);
  let t = (avg * BigInt(actual)) / BigInt(span);
  if (t > net.powLimit) t = net.powLimit;
  return targetToBits(t);
}

// ---- fetching ----

/** Fetch `count` headers (one chunk at most) starting at `start`, and parse them. */
export async function fetchHeaders(net: NemberNetwork, server: Server, start: number, count: number): Promise<Header[]> {
  if (count < 1 || count > CHUNK) throw new ChainError('bad header range');
  const r = await server.request('blockchain.block.headers', [start, count]);
  if (!isObject(r) || r.count !== count) throw new ChainError('the server sent the wrong number of headers');
  // Protocol 1.6 sends a list of headers. ElectrumX 2.0.1 cuts that list at the
  // wrong places when header sizes differ (80-byte genesis, 120 after), so
  // the pieces are joined and split again here by the known sizes.
  let joined: string;
  if (Array.isArray(r.headers) && r.headers.length <= count + 1) {
    joined = r.headers.map((x) => (typeof x === 'string' ? x : '!')).join('');
  } else if (typeof r.hex === 'string') {
    joined = r.hex;
  } else {
    throw new ChainError('the server sent no headers');
  }
  const raw = hexToBytes(asHex(joined, count * 120));
  const out: Header[] = [];
  let off = 0;
  for (let h = start; h < start + count; h++) {
    const size = headerSize(h);
    if (off + size > raw.length) throw new ChainError('headers cut short');
    out.push(checkedHeader(net, raw.subarray(off, off + size), h));
    off += size;
  }
  if (off !== raw.length) throw new ChainError('extra bytes after the headers');
  return out;
}

/** Parse one header and check what can be checked on its own. */
export function checkedHeader(net: NemberNetwork, raw: Uint8Array, height: number): Header {
  let h: Header;
  try {
    h = parseHeader(Uint8Array.from(raw), net.emberpowActivationTime);
  } catch {
    throw new ChainError(`header ${height} is malformed`);
  }
  if (height === 0) {
    // Genesis is X16R, which the wallet does not compute: block 1 must point to it instead.
    return { ...h, hash: net.genesisHash };
  }
  if (h.height !== height) throw new ChainError(`header ${height} has the wrong height`);
  if (!meetsTarget(h)) throw new ChainError(`header ${height} does not meet its target`);
  return h;
}

export interface ChainView {
  tip: number;
  tipHash: string;
  /** Checked headers by height: the newest ones (from `next.height - 180` on). */
  headers: Map<number, Header>;
  /** The trusted block this check started from. */
  base: Checkpoint;
  /** The newest block deep enough to trust next time; older headers are proven against it. */
  next: Checkpoint;
}

/**
 * Read the server's tip and check its chain from `base` (default: the
 * checkpoint in the code). Throws AnchorError if the chain does not contain
 * `base`, so the caller can retry from an older trusted block.
 */
export async function verifyChain(
  net: NemberNetwork,
  server: Server,
  base: Checkpoint = net.checkpoint,
  onProgress?: (done: number, total: number) => void,
  now: number = Math.floor(Date.now() / 1000),
): Promise<ChainView> {
  if (!isCheckpoint(base)) throw new ChainError('bad checkpoint');
  const tipInfo = asTip(await server.request('blockchain.headers.subscribe', []));
  const tip = tipInfo.height;
  if (tip < base.height) throw new AnchorError('the server is behind the trusted block');

  const nextHeight = Math.max(base.height, tip - ANCHOR_DEPTH);
  const start = Math.max(0, base.height - DGW_PAST);
  const keepFrom = Math.max(0, nextHeight - DGW_PAST);
  const headers = new Map<number, Header>();
  let past: Header[] = []; // the newest headers so far, oldest first
  let newHashes: string[] = []; // blocks base.height+1 .. nextHeight, for the header tree
  let frontier = base.frontier.map((x) => ({ ...x }));

  // First the headers up to the trusted block (its time bounds the tip), then the rest.
  for (let from = start, first = true; from <= tip; first = false) {
    const count = first ? base.height - start + 1 : Math.min(CHUNK, tip - from + 1);
    const chunk = await fetchHeaders(net, server, from, count);
    for (const [i, h] of chunk.entries()) {
      const height = from + i;
      const prev = past[past.length - 1];
      if (prev && h.prevHash !== prev.hash) throw new ChainError('the headers do not form a chain');
      if (height === base.height) {
        if (h.hash !== base.hash) throw new AnchorError('the server is not on our chain (trusted block)');
        // Even at three times the normal speed the chain cannot be longer than this.
        if (tip - base.height > Math.max(0, now - h.time) / (SPACING / 3) + 1000) throw new ChainError('the claimed tip is impossibly high');
      }
      if (h.time > now + MAX_FUTURE) throw new ChainError(`header ${height} is from the future`);
      if (height > base.height) {
        if (past.length >= 11) {
          const times = past.slice(-11).map((x) => x.time).sort((a, b) => a - b);
          if (h.time <= times[5]!) throw new ChainError('a header breaks the median-time rule');
        }
        if (h.bits !== nextBits(net, past, height - 1, h.time)) throw new ChainError(`header ${height} has the wrong difficulty`);
        if (height <= nextHeight) newHashes.push(h.hash);
      }
      if (height >= keepFrom) headers.set(height, h);
      past.push(h);
    }
    if (past.length > 4 * DGW_PAST) past = past.slice(-DGW_PAST - 1);
    if (newHashes.length >= 65536) {
      frontier = extendFrontier(frontier, newHashes);
      newHashes = [];
    }
    from += count;
    onProgress?.(from - start, tip + 1 - start);
  }
  frontier = extendFrontier(frontier, newHashes);

  const last = past[past.length - 1]!;
  if (bytesToHex(last.raw) !== tipInfo.hex) throw new ChainError('the tip header does not match');
  return {
    tip,
    tipHash: last.hash,
    headers,
    base,
    next: { height: nextHeight, hash: headers.get(nextHeight)!.hash, frontier },
  };
}

/** The checked header at `height`: from the view, or fetched with a merkle proof to view.next. */
export async function headerAt(net: NemberNetwork, server: Server, view: ChainView, height: number): Promise<Header> {
  if (!Number.isSafeInteger(height) || height < 1 || height > view.tip) throw new ChainError('block height outside the chain');
  const known = view.headers.get(height);
  if (known) return known;
  const cp = view.next;
  if (height > cp.height) throw new ChainError('missing header');
  const r = await server.request('blockchain.block.header', [height, cp.height]);
  if (!isObject(r) || !Array.isArray(r.branch) || r.branch.length !== branchLength(cp.height + 1)) {
    throw new ChainError('bad header proof');
  }
  const h = checkedHeader(net, hexToBytes(asHex(r.header, 120)), height);
  let node = leaf(h.hash);
  let pos = height;
  for (const b of r.branch) {
    if (typeof b !== 'string' || !HEX64.test(b)) throw new ChainError('bad header proof');
    node = pos & 1 ? sha256d(concat(leaf(b), node)) : sha256d(concat(node, leaf(b)));
    pos = Math.floor(pos / 2);
  }
  if (pos !== 0 || bytesToHex(reverse(node)) !== frontierRoot(cp.frontier)) {
    throw new ChainError(`header ${height} is not in our chain`);
  }
  view.headers.set(height, h);
  return h;
}

/** Electrum merkle proof: the transaction is in the block with this merkle root. */
export function merkleRootFromProof(txid: string, proof: Merkle): string {
  let h = reverse(hexToBytes(txid));
  let pos = proof.pos;
  for (const b of proof.branch) {
    const sib = reverse(hexToBytes(b));
    h = pos & 1 ? sha256d(concat(sib, h)) : sha256d(concat(h, sib));
    pos >>>= 1;
  }
  if (pos !== 0) throw new ServerError('merkle position does not fit the proof');
  return bytesToHex(reverse(h));
}

/**
 * The id of a raw transaction. Segwit is active on Nember (inherited from
 * Ravencoin) and coinbase transactions carry a witness, so the id is the hash
 * of the transaction without its witness data.
 */
export function txidOf(raw: Uint8Array): string {
  const tx = Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  if (tx.toBytes(true, true).length !== raw.length) throw new ServerError('transaction has extra bytes');
  return tx.id;
}

/** Size without witness: what the merkle tree hashes. */
export function strippedSize(raw: Uint8Array): number {
  return Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true }).toBytes(true, false).length;
}
