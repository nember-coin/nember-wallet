// The official BIP39 and BIP32 test vectors, read from
// test/fixtures/bip_vectors.json (copied unchanged from the sources it names).
// BIP44 has no official vectors: the Nember Core addresses in keys.test.ts
// cover the m/44'/1036'/0' path instead.
import { describe, expect, it } from 'vitest';
import { HDKey } from '@scure/bip32';
import { entropyToMnemonic, mnemonicToEntropy, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { p2pkh } from '@scure/btc-signer';
import { Keychain, normaliseWords, wordsAreValid } from '../src/keys.ts';
import { MAINNET, TESTNET } from '../src/network.ts';
import v from './fixtures/bip_vectors.json' with { type: 'json' };

describe('BIP39 official vectors (passphrase TREZOR)', () => {
  it('has all 24 English vectors', () => expect(v.bip39).toHaveLength(24));
  for (const [n, t] of v.bip39.entries()) {
    it(`vector ${n + 1}: ${t.words.split(' ').length} words`, () => {
      expect(entropyToMnemonic(hexToBytes(t.entropy), wordlist)).toBe(t.words);
      expect(bytesToHex(mnemonicToEntropy(t.words, wordlist))).toBe(t.entropy);
      expect(wordsAreValid(t.words)).toBe(true);
      expect(normaliseWords(t.words.toUpperCase())).toBe(t.words);
      expect(bytesToHex(mnemonicToSeedSync(t.words, 'TREZOR'))).toBe(t.seed);
      expect(HDKey.fromMasterSeed(hexToBytes(t.seed)).privateExtendedKey).toBe(t.xprv);
    });
  }
  it('the wallet turns the same words and passphrase into the keys these seeds give', () => {
    for (const net of [MAINNET, TESTNET]) {
      for (const t of v.bip39) {
        const acct = HDKey.fromMasterSeed(hexToBytes(t.seed), net.bip32).derive(`m/44'/${net.coinType}'/0'`);
        const k = new Keychain(net, t.words, 'TREZOR');
        for (const [chain, i] of [[0, 0], [0, 7], [1, 0]] as const) {
          const pub = acct.deriveChild(chain).deriveChild(i).publicKey!;
          expect(bytesToHex(k.publicKey(chain, i))).toBe(bytesToHex(pub));
          expect(k.address(chain, i)).toBe(p2pkh(pub, net.btc).address);
        }
      }
    }
  });
});

describe('BIP32 official vectors 1-4', () => {
  for (const [n, t] of v.bip32.entries()) {
    it(`vector ${n + 1}: ${t.chains.length} keys from seed ${t.seed.slice(0, 8)}…`, () => {
      const root = HDKey.fromMasterSeed(hexToBytes(t.seed));
      for (const c of t.chains) {
        const k = c.path === 'm' ? root : root.derive(c.path);
        expect(k.privateExtendedKey, c.path).toBe(c.xprv);
        expect(k.publicExtendedKey, c.path).toBe(c.xpub);
        // Reading the keys back gives the same keys.
        expect(HDKey.fromExtendedKey(c.xprv).publicExtendedKey, c.path).toBe(c.xpub);
        expect(HDKey.fromExtendedKey(c.xpub).publicExtendedKey, c.path).toBe(c.xpub);
      }
      // A non-hardened child comes out the same from the public key alone.
      for (const [i, c] of t.chains.entries()) {
        const last = c.path.split('/').at(-1)!;
        if (i === 0 || last.endsWith("'")) continue;
        const parent = HDKey.fromExtendedKey(t.chains[i - 1]!.xpub);
        expect(parent.deriveChild(Number(last)).publicExtendedKey, c.path).toBe(c.xpub);
      }
    });
  }
});

describe('BIP32 vector 5: invalid extended keys are refused', () => {
  it('has all 16 keys', () => expect(v.bip32_invalid).toHaveLength(16));
  for (const t of v.bip32_invalid) {
    it(t.why, () => expect(() => HDKey.fromExtendedKey(t.key)).toThrow());
  }
});
