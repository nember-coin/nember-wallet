import { describe, expect, it } from 'vitest';
import { Keychain } from '../src/keys.ts';
import { MAINNET, TESTNET } from '../src/network.ts';
import { MAX_MESSAGE_BYTES, signMessage, verifyMessage } from '../src/message.ts';

// The public BIP39 test words. Anyone can derive these keys: never send coins to them.
const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// Made by Nember Core 4.8.7 (regtest, signmessagewithprivkey) on 2026-12-19
// with the private keys of test receive addresses 0 and 1 (see keys.test.ts).
// RFC 6979 signatures are deterministic, so ours must be byte for byte the same.
const CORE: Array<[number, string, string]> = [
  [0, 'hello', 'H18tEPRFheYxG9s9coxSR/E6MapcDD2N6gWRyD1TMZWlV1gh5PNxI9QRBsW8rEYVTzqBjkI3+oDCx0W6WFCRIHc='],
  [0, '', 'H0ZHUKoVuGAYIB0/4Ma0jTOgAWu7kXzjNrcMCwV61qOVFiUFLSvW/7Km+sYQns5c3XO9tf35E0zj4kczFdWutDI='],
  [0, 'Nember ✓ õäöü test', 'IDiyL4KKJs79ecW/HJw1jekrVVkD0Zqxt1jEcArPnEjFLxFEAbQnQ98jLLrYfQKWqwP4dLQAGQyrUX+Bx2HxCew='],
  [0, 'line1\nline2', 'HwZKReNfyJn9SjiCaZV3N6kiJ72cJlh12J9ajwISCN6/GyIkwynO//96Bk2vtEXnIIk/1lJguTpopigSG53WUQU='],
  [0, 'a'.repeat(300), 'H9f7xI2E0mxkXHser3kHvdt5JMbD8vXH71AkVdIUk860OMgtLNSyIaTRkXmiJK2Szw+edBgI/FAvrrpbDbBPfTo='],
  [1, 'x', 'H6s1NaeRRa5js55P8LmYjfZ84N8vYWvkvpUfW1D3VoBwXYFrIVBnr8aXmqdZTbckVo2Tn87Ug9RK9H5CgYVHXWA='],
];

describe('signed messages, same as Nember Core', () => {
  const k = new Keychain(TESTNET, WORDS);
  for (const [i, msg, sig] of CORE) {
    it(`signs "${msg.slice(0, 20)}" like Core`, () => {
      expect(signMessage(k, 0, i, msg)).toBe(sig);
      expect(verifyMessage(TESTNET, k.address(0, i), sig, msg)).toBe(true);
    });
  }

  it('refuses a changed message, another address, a bad signature', () => {
    const [, msg, sig] = CORE[0]!;
    expect(verifyMessage(TESTNET, k.address(0, 0), sig, msg + '!')).toBe(false);
    expect(verifyMessage(TESTNET, k.address(0, 1), sig, msg)).toBe(false);
    expect(verifyMessage(TESTNET, k.address(0, 0), sig.slice(4), msg)).toBe(false);
    expect(verifyMessage(TESTNET, k.address(0, 0), 'not base64 !!', msg)).toBe(false);
    expect(verifyMessage(TESTNET, 'TNotAnAddress', sig, msg)).toBe(false);
    // A testnet signature is checked against a mainnet address of another key: false.
    expect(verifyMessage(MAINNET, new Keychain(MAINNET, WORDS).address(0, 0), sig, msg)).toBe(false);
  });

  it('mainnet: signs and verifies, extra spaces around the signature are fine', () => {
    const m = new Keychain(MAINNET, WORDS);
    const sig = signMessage(m, 1, 3, 'exchange deposit check 2026-12-19');
    expect(verifyMessage(MAINNET, m.address(1, 3), `  ${sig}\n`, 'exchange deposit check 2026-12-19')).toBe(true);
  });

  it('refuses a message over the size limit', () => {
    expect(() => signMessage(k, 0, 0, 'a'.repeat(MAX_MESSAGE_BYTES + 1))).toThrow(/too long/);
  });
});
