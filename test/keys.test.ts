import { describe, expect, it } from 'vitest';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { p2pkh } from '@scure/btc-signer';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Keychain, addressScript, isAddress, newWords, normaliseWords, wordsAreValid } from '../src/keys.ts';
import { MAINNET, TESTNET } from '../src/network.ts';

// The public BIP39 test words. Anyone can derive these keys: never send coins to them.
const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// Produced by Nember Core 4.8.5 (scripts/core-vectors.sh): getnewaddress,
// getrawchangeaddress, validateaddress (hdkeypath) and dumpprivkey.
const CORE_MAINNET = {
  receive: [
    ['Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF', 'PF15do3GAN3agwVBXka1VeZSmtLnz1aA2ATwVGbvG5MaFp9qcKaD'],
    ['Ne1ei3GkB3sPbXsrSFMEmU9ioJB7qEUWDZ', 'PHUjyZ2NkMnDB9UprtWZrunYXhXexGvPp7Zi5ZppGWxxLHRrncKt'],
    ['NV2W65e4NtfqsoqU5XAVhkmuJV6nndX2w8', 'PDroJ32Bcc34iyL54eg4hDBS7V4kxe8FSMbNKEHx8DCdU4ZVq8ea'],
    ['NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y', 'PFtjy9PKdmspbzCXW5K1y1fnEGfbJSGJzzh4UtCdi3FuDXn7DdzA'],
    ['NYSxTCASomf9aQJiuo6kquote8w3wSsmu2', 'PCn7zJAwDydWAvaFNP17cnsSYAZBRdiJxyusuj2rBRwkUCAVpCvT'],
  ],
  change: ['NZmNs6xRC46DRTXdUANKSM1y2NM4SK9QUf', 'NYL4tqGPw4GHHYj22UFYNYQte9waDX99Sa'],
};
const CORE_TESTNET = {
  receive: [
    ['TFGpQZB4EjXpVNT4gvPqzTFCwSAyjGe1MX', 'VgRN9vKe21JEFub3K18aNMuoq6bugx7LpW2BewcKiTLJR9BkiM6t'],
    ['TVGrDatDkThdWnKvBUr9MK8XVFoRK57Wub', 'VfVTJwyydFGTG7sDU1mEsnT12LNva4S8RyKHWPjT85726zxAtM92'],
    ['TGv1fhfW2eoAFdSFW8HjawYu7mZ5KqSjYC', 'VZkEHKXCZVpvP1P2C6S5rCr98HXkU45FFwNiNWE9b3dsvk6TFKG9'],
    ['TJxJRVzmoKhdDGu9FNPyiP7ScKomE6GxDA', 'VZ5qDBkJxoyafzSWDPWP57yZSMLXakSHiBpXPyXwWYFi3bxpGLKW'],
    ['TWdcW5sbcverh5nN1JkSM2iS3w3r16kSy4', 'VgsdbksFYtaPX6UNjBxGnW5k3C8MgiuAgiBrYkroEPchARcao2oX'],
  ],
  change: ['TCb3QzrRcG6b5tgEGzHCbP6fQ1oTr5MipE', 'TUbYNSPiTjirWLy9UNVgQzU1eXxPZS8PsD'],
};

describe('same keys as Nember Core', () => {
  for (const [net, core] of [[MAINNET, CORE_MAINNET], [TESTNET, CORE_TESTNET]] as const) {
    it(`${net.name}: receive addresses and private keys`, () => {
      const k = new Keychain(net, WORDS);
      core.receive.forEach(([addr, wif], i) => {
        expect(k.address(0, i)).toBe(addr);
        expect(k.wif(0, i)).toBe(wif);
      });
    });
    it(`${net.name}: change addresses`, () => {
      const k = new Keychain(net, WORDS);
      core.change.forEach((addr, i) => expect(k.address(1, i)).toBe(addr));
    });
  }
});

describe('BIP39', () => {
  it('official vector: seed with passphrase TREZOR', () => {
    // From the BIP39 reference vectors (trezor/python-mnemonic vectors.json).
    expect(bytesToHex(mnemonicToSeedSync(WORDS, 'TREZOR'))).toBe(
      'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04',
    );
  });
  it('a passphrase gives a different wallet', () => {
    expect(new Keychain(MAINNET, WORDS, 'x').address(0, 0)).not.toBe(CORE_MAINNET.receive[0]![0]);
  });
  it('new words are 12 valid words and differ each time', () => {
    const a = newWords();
    expect(a.split(' ')).toHaveLength(12);
    expect(wordsAreValid(a)).toBe(true);
    expect(newWords()).not.toBe(a);
  });
  it('typing differences do not matter', () => {
    expect(normaliseWords(`  ${WORDS.toUpperCase().replace(/ /g, ' \n  ')}  `)).toBe(WORDS);
    expect(new Keychain(MAINNET, WORDS.toUpperCase()).address(0, 0)).toBe(CORE_MAINNET.receive[0]![0]);
  });
  it('a wrong checksum word is refused', () => {
    const bad = WORDS.replace(/about$/, 'abandon');
    expect(wordsAreValid(bad)).toBe(false);
    expect(() => new Keychain(MAINNET, bad)).toThrow();
  });
  it('bad key index is refused', () => {
    const k = new Keychain(MAINNET, WORDS);
    expect(() => k.address(0, -1)).toThrow();
    expect(() => k.address(0, 2 ** 31)).toThrow();
    expect(() => k.address(0, 1.5)).toThrow();
  });
});

describe('addresses', () => {
  it('accepts Nember addresses of its own network only', () => {
    expect(isAddress(MAINNET, 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF')).toBe(true);
    expect(isAddress(MAINNET, ' Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF ')).toBe(true);
    expect(isAddress(MAINNET, 'TFGpQZB4EjXpVNT4gvPqzTFCwSAyjGe1MX')).toBe(false);
    expect(isAddress(TESTNET, 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF')).toBe(false);
  });
  it('refuses Bitcoin and Ravencoin addresses and typos', () => {
    expect(isAddress(MAINNET, '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2')).toBe(false); // Bitcoin
    expect(isAddress(MAINNET, 'RNoSGCX8SPFscj8epDaJjqEpuZa2B5in88')).toBe(false); // Ravencoin
    expect(isAddress(MAINNET, 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')).toBe(false);
    expect(isAddress(MAINNET, 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNG')).toBe(false); // bad checksum
    expect(isAddress(MAINNET, '')).toBe(false);
  });
  it('builds the standard P2PKH script', () => {
    const s = addressScript(MAINNET, 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF');
    expect(s).toHaveLength(25);
    expect(bytesToHex(s.slice(0, 3))).toBe('76a914');
    expect(bytesToHex(s.slice(23))).toBe('88ac');
  });
});

describe('key for a shop', () => {
  it('is public only and gives the same receive addresses as the wallet', () => {
    for (const net of [MAINNET, TESTNET]) {
      const keys = new Keychain(net, newWords());
      const shop = HDKey.fromExtendedKey(keys.accountXpub(), net.bip32);
      expect(shop.privateKey).toBeNull();
      for (const i of [0, 1, 25]) {
        const pub = shop.deriveChild(0).deriveChild(i).publicKey!;
        expect(p2pkh(pub, net.btc).address).toBe(keys.address(0, i));
      }
    }
  });
});
