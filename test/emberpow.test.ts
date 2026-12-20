import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { bitsToTarget, headerWork, lightHash, meetsTarget, parseHeader } from '../src/emberpow.ts';
import { MAINNET } from '../src/network.ts';
import vectors from './fixtures/emberpow_vectors.json' with { type: 'json' };
import mainnet from './fixtures/mainnet_headers.json' with { type: 'json' };

describe('EmberPow light hash', () => {
  it('has the 17 test vectors of the node', () => expect(vectors).toHaveLength(17));
  for (const v of vectors) {
    it(`node vector at block ${v.block_number}`, () => {
      const got = lightHash(hexToBytes(v.header_hash), hexToBytes(v.mix_hash), BigInt('0x' + v.nonce));
      expect(bytesToHex(got)).toBe(v.final_hash);
    });
  }

  it("reproduces Ravencoin's published KawPow vector with Ravencoin's words", () => {
    // Independent check of the Keccak-f[800] code: cpp-kawpow progpow_test_vectors.hpp.
    const rvn = [0x72, ...Array.from('AVENCOINKAWPOW', (c) => c.charCodeAt(0))];
    const got = lightHash(
      new Uint8Array(32),
      hexToBytes('6e97b47b134fda0c7888802988e1a373affeb28bcd813b6e9a0fc669c935d03a'),
      0n,
      rvn,
    );
    expect(bytesToHex(got)).toBe('e601a7257a70dc48fccc97a7330d704d776047623b92883d77111fb36870f3d1');
  });

  it('refuses bad input', () => {
    const z = new Uint8Array(32);
    expect(() => lightHash(new Uint8Array(31), z, 0n)).toThrow();
    expect(() => lightHash(z, new Uint8Array(33), 0n)).toThrow();
    expect(() => lightHash(z, z, -1n)).toThrow();
    expect(() => lightHash(z, z, 1n << 64n)).toThrow();
    expect(() => lightHash(z, z, (1n << 64n) - 1n)).not.toThrow();
  });
});

describe('main network headers', () => {
  const rows = mainnet.headers;
  for (const row of rows.filter((r) => r.height > 0)) {
    it(`block ${row.height}: hash, height field and proof of work`, () => {
      const h = parseHeader(hexToBytes(row.header), MAINNET.emberpowActivationTime);
      expect(h.hash).toBe(row.hash);
      expect(h.height).toBe(row.height);
      expect(h.version).toBe(0x20000000);
      expect(meetsTarget(h)).toBe(true);
      expect(headerWork(h.bits) > 0n).toBe(true);
    });
  }

  it('consecutive headers link by previous hash', () => {
    const byHeight = new Map(rows.map((r) => [r.height, r]));
    let linked = 0;
    for (const r of rows) {
      const prev = byHeight.get(r.height - 1);
      if (!prev) continue;
      expect(parseHeader(hexToBytes(r.header), MAINNET.emberpowActivationTime).prevHash).toBe(prev.hash);
      linked++;
    }
    expect(linked).toBeGreaterThanOrEqual(5);
  });

  it('genesis is an 80-byte header before EmberPow', () => {
    const g = rows.find((r) => r.height === 0)!;
    const h = parseHeader(hexToBytes(g.header), MAINNET.emberpowActivationTime);
    expect(h.raw).toHaveLength(80);
    expect(h.hash).toBe('');
    expect(meetsTarget(h)).toBe(false);
  });

  it('a changed header no longer has the same hash or enough work', () => {
    const row = rows.find((r) => r.height === 1000)!;
    for (const pos of [0, 10, 40, 70, 76, 80, 100]) {
      const raw = hexToBytes(row.header);
      raw[pos]! ^= 1;
      let h;
      try {
        h = parseHeader(raw, MAINNET.emberpowActivationTime);
      } catch {
        continue; // e.g. the time moved before EmberPow: refused outright
      }
      expect(h.hash).not.toBe(row.hash);
      expect(meetsTarget(h)).toBe(false);
    }
  });

  it('header lengths must fit the time', () => {
    const row = rows.find((r) => r.height === 1)!;
    expect(() => parseHeader(hexToBytes(row.header).subarray(0, 80), MAINNET.emberpowActivationTime)).toThrow();
    expect(() => parseHeader(new Uint8Array(100), MAINNET.emberpowActivationTime)).toThrow();
  });
});

describe('compact targets', () => {
  it('decodes the network limits', () => {
    // 0x1e0fffff is the node's powLimit 00000fffff00…00
    expect(bitsToTarget(0x1e0fffff)).toBe(BigInt('0x00000fffff' + '0'.repeat(54)));
    expect(bitsToTarget(0x1d00ffff)).toBe(0xffffn << 208n);
    expect(bitsToTarget(0x03123456)).toBe(0x123456n);
    expect(bitsToTarget(0x02123456)).toBe(0x1234n);
  });
  it('refuses negative, zero and overflowing targets', () => {
    expect(() => bitsToTarget(0x04923456)).toThrow();
    expect(() => bitsToTarget(0x1e000000)).toThrow();
    expect(() => bitsToTarget(0xff123456)).toThrow();
  });
});
