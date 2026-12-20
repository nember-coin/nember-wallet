// EmberPow light hash and block header checks.
//
// The light hash is progpow::hash_no_verify() of the Nember node: two
// Keccak-f[800] permutations whose free state words hold the 15-character
// constant "NEMBER-EMBERPOW". It does NOT touch the 2.5 GB DAG, so the
// mix_hash inside a header is taken on trust: a server that wants to lie can
// find a mix_hash that meets the target cheaply. These checks catch broken or
// careless servers. Protection against a lying server comes from comparing
// two servers and from the checkpoint (see chain.ts).
// Copyright (c) 2026 Nember developers. MIT license.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const NEMBER_EMBERPOW: readonly number[] = Array.from('NEMBER-EMBERPOW', (c) => c.charCodeAt(0));

const RC = [
  0x00000001, 0x00008082, 0x0000808a, 0x80008000, 0x0000808b, 0x80000001, 0x80008081, 0x00008009,
  0x0000008a, 0x00000088, 0x80008009, 0x8000000a, 0x8000808b, 0x0000008b, 0x00008089, 0x00008003,
  0x00008002, 0x00000080, 0x0000800a, 0x8000000a, 0x80008081, 0x00008080,
];
// Keccak rotation offsets for lane x + 5*y, reduced to 32-bit lanes.
const RHO = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14].map(
  (r) => r % 32,
);

const rol = (x: number, s: number): number => (s === 0 ? x >>> 0 : ((x << s) | (x >>> (32 - s))) >>> 0);

/** Keccak-f[800], 22 rounds, on 25 uint32 lanes. */
export function keccakF800(state: readonly number[]): number[] {
  let a = state.map((v) => v >>> 0);
  const b = new Array<number>(25).fill(0);
  for (const rc of RC) {
    const c = [0, 1, 2, 3, 4].map((x) => (a[x]! ^ a[x + 5]! ^ a[x + 10]! ^ a[x + 15]! ^ a[x + 20]!) >>> 0);
    const d = [0, 1, 2, 3, 4].map((x) => (c[(x + 4) % 5]! ^ rol(c[(x + 1) % 5]!, 1)) >>> 0);
    a = a.map((v, i) => (v ^ d[i % 5]!) >>> 0);
    for (let x = 0; x < 5; x++)
      for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rol(a[x + 5 * y]!, RHO[x + 5 * y]!);
    a = b.map((_, i) => {
      const row = 5 * Math.floor(i / 5);
      return (b[i]! ^ (~b[row + ((i + 1) % 5)]! & b[row + ((i + 2) % 5)]!)) >>> 0;
    });
    a[0] = (a[0]! ^ rc) >>> 0;
  }
  return a;
}

function words(bytes: Uint8Array): number[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.length / 4 }, (_, i) => v.getUint32(4 * i, true));
}

/** Final hash of hash_no_verify(), 32 bytes, same as emberpow.light_verify() in Python. */
export function lightHash(
  headerHash: Uint8Array,
  mixHash: Uint8Array,
  nonce: bigint,
  constant: readonly number[] = NEMBER_EMBERPOW,
): Uint8Array {
  if (headerHash.length !== 32 || mixHash.length !== 32) throw new Error('hashes must be 32 bytes');
  if (constant.length !== 15) throw new Error('constant must have 15 words');
  if (nonce < 0n || nonce >= 1n << 64n) throw new Error('nonce must be a 64-bit unsigned integer');
  const lo = Number(nonce & 0xffffffffn);
  const hi = Number(nonce >> 32n);
  const seed = keccakF800([...words(headerHash), lo, hi, ...constant]).slice(0, 8);
  const out = keccakF800([...seed, ...words(mixHash), ...constant.slice(0, 9)]).slice(0, 8);
  const res = new Uint8Array(32);
  const v = new DataView(res.buffer);
  out.forEach((w, i) => v.setUint32(4 * i, w, true));
  return res;
}

const reverse = (b: Uint8Array): Uint8Array => Uint8Array.from(b).reverse();
const sha256d = (b: Uint8Array): Uint8Array => sha256(sha256(b));

export interface Header {
  raw: Uint8Array;
  version: number;
  prevHash: string; // display order
  merkleRoot: string; // display order
  time: number;
  bits: number;
  height: number | null; // nHeight field of 120-byte headers
  hash: string; // block hash, display order
}

/** Decode one header and compute its block hash. */
export function parseHeader(raw: Uint8Array, activationTime: number): Header {
  if (raw.length !== 80 && raw.length !== 120) throw new Error('bad header length');
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const time = v.getUint32(68, true);
  let hash: string;
  let height: number | null = null;
  if (time >= activationTime) {
    if (raw.length !== 120) throw new Error('EmberPow header must be 120 bytes');
    height = v.getUint32(76, true);
    const nonce = v.getBigUint64(80, true);
    hash = bytesToHex(lightHash(reverse(sha256d(raw.subarray(0, 80))), reverse(raw.subarray(88, 120)), nonce));
  } else {
    if (raw.length !== 80) throw new Error('pre-EmberPow header must be 80 bytes');
    // Only the genesis block is older than EmberPow; its X16R hash is not
    // computed here, the caller compares the whole header with the known one.
    hash = '';
  }
  return {
    raw,
    version: v.getUint32(0, true),
    prevHash: bytesToHex(reverse(raw.subarray(4, 36))),
    merkleRoot: bytesToHex(reverse(raw.subarray(36, 68))),
    time,
    bits: v.getUint32(72, true),
    height,
    hash,
  };
}

/** Target from compact nBits. Negative or overflowing encodings are refused. */
export function bitsToTarget(bits: number): bigint {
  const exp = bits >>> 24;
  const mant = bits & 0x007fffff;
  if (bits & 0x00800000) throw new Error('negative target');
  if (mant === 0) throw new Error('zero target');
  const t = exp <= 3 ? BigInt(mant >>> (8 * (3 - exp))) : BigInt(mant) << BigInt(8 * (exp - 3));
  if (t >= 1n << 256n) throw new Error('target overflow');
  return t;
}

/** Amount of work a header proves, as Bitcoin Core's GetBlockProof(). */
export function headerWork(bits: number): bigint {
  const t = bitsToTarget(bits);
  return (1n << 256n) / (t + 1n);
}

export function meetsTarget(h: Header): boolean {
  return h.hash !== '' && BigInt('0x' + h.hash) <= bitsToTarget(h.bits);
}
