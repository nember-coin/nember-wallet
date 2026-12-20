import { describe, expect, it } from 'vitest';
import { encodeQR } from 'qr';
import decodeQR from 'qr/decode.js';
import { MAINNET } from '../src/network.ts';
import { makePaymentUri, parsePaymentUri } from '../src/uri.ts';

const A = 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF'; // public test words, receive 0

describe('nember: payment links', () => {
  it('makes links', () => {
    expect(makePaymentUri({ address: A })).toBe(`nember:${A}`);
    expect(makePaymentUri({ address: A, amount: 150_000_000n, label: 'Shop & Co' }))
      .toBe(`nember:${A}?amount=1.5&label=Shop%20%26%20Co`);
    expect(makePaymentUri({ address: A, amount: 0n })).toBe(`nember:${A}`);
  });

  it('reads back what it makes', () => {
    const r = { address: A, amount: 1n, label: 'Õun ✓', message: 'order 12' };
    expect(parsePaymentUri(MAINNET, makePaymentUri(r))).toEqual(r);
  });

  it('reads bare addresses, upper case scheme, // and + spaces', () => {
    expect(parsePaymentUri(MAINNET, `  ${A}\n`)).toEqual({ address: A });
    expect(parsePaymentUri(MAINNET, `NEMBER:${A}?amount=2`)).toEqual({ address: A, amount: 200_000_000n });
    expect(parsePaymentUri(MAINNET, `nember://${A}?label=a+b`)).toEqual({ address: A, label: 'a b' });
  });

  it('refuses other coins, bad addresses, bad amounts, req- and repeated keys', () => {
    expect(() => parsePaymentUri(MAINNET, `bitcoin:${A}`)).toThrow(/not a Nember payment link/);
    expect(() => parsePaymentUri(MAINNET, 'nember:Nxyz')).toThrow(/no valid/);
    expect(() => parsePaymentUri(MAINNET, 'TFGpQZB4EjXpVNT4gvPqzTFCwSAyjGe1MX')).toThrow(/not a Nember address/);
    expect(() => parsePaymentUri(MAINNET, `nember:${A}?amount=1,5`)).toThrow(/amount/);
    expect(() => parsePaymentUri(MAINNET, `nember:${A}?amount=-1`)).toThrow(/amount/);
    expect(() => parsePaymentUri(MAINNET, `nember:${A}?req-fee=1`)).toThrow(/does not support/);
    expect(() => parsePaymentUri(MAINNET, `nember:${A}?amount=1&amount=9`)).toThrow(/twice/);
    expect(() => parsePaymentUri(MAINNET, `nember:${A}?label=%E0%A4%A`)).toThrow(/damaged/);
  });

  it('the QR code reads back to the same link (as a phone camera would)', () => {
    const link = makePaymentUri({ address: A, amount: 123_456_789n, label: 'Õun' });
    const m = encodeQR(link, 'raw', { ecc: 'medium', border: 4 }); // same as the page
    const px = 6, n = m.length * px;
    const data = new Uint8Array(n * n * 4).fill(255);
    m.forEach((row, y) => row.forEach((on, x) => {
      if (!on) return;
      for (let dy = 0; dy < px; dy++) for (let dx = 0; dx < px; dx++) {
        const i = ((y * px + dy) * n + x * px + dx) * 4;
        data[i] = 0x14; data[i + 1] = 0x16; data[i + 2] = 0x1a;
      }
    }));
    expect(decodeQR({ width: n, height: n, data })).toBe(link);
  });

  it('a link fits in a QR code', () => {
    const m = encodeQR(makePaymentUri({ address: A, amount: 123_456_789n }), 'raw', { ecc: 'medium' });
    expect(m.length).toBeGreaterThanOrEqual(21);
    expect(m.every((row) => row.length === m.length)).toBe(true);
  });
});
