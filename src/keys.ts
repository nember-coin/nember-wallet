// Recovery words, key derivation and addresses.
// Same scheme as Nember Core: BIP39 words, empty passphrase by default,
// BIP44 path m/44'/<coin type>'/0'/<0 receive | 1 change>/<index>.
// Copyright (c) 2026 Nember developers. MIT license.
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { Address, OutScript, WIF, p2pkh } from '@scure/btc-signer';
import type { NemberNetwork } from './network.ts';

export type Chain = 0 | 1; // 0 = receive, 1 = change

/** Normalise words the way a person types them: case, extra spaces, line breaks. */
export function normaliseWords(words: string): string {
  return words.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
}

export function newWords(strength: 128 | 256 = 128): string {
  return generateMnemonic(wordlist, strength);
}

/** Whether one word is in the recovery word list (for a hint while typing). */
export function isWord(word: string): boolean {
  return wordlist.includes(word);
}

export function wordsAreValid(words: string): boolean {
  return validateMnemonic(normaliseWords(words), wordlist);
}

export class Keychain {
  private readonly account: HDKey;

  constructor(
    readonly net: NemberNetwork,
    words: string,
    passphrase = '',
  ) {
    const norm = normaliseWords(words);
    if (!validateMnemonic(norm, wordlist)) throw new Error('The recovery words are not valid.');
    const root = HDKey.fromMasterSeed(mnemonicToSeedSync(norm, passphrase), net.bip32);
    this.account = root.derive(`m/44'/${net.coinType}'/0'`);
  }

  private node(chain: Chain, index: number): HDKey {
    if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new Error('bad key index');
    return this.account.deriveChild(chain).deriveChild(index);
  }

  publicKey(chain: Chain, index: number): Uint8Array {
    const pub = this.node(chain, index).publicKey;
    if (!pub) throw new Error('no public key');
    return pub;
  }

  privateKey(chain: Chain, index: number): Uint8Array {
    const priv = this.node(chain, index).privateKey;
    if (!priv) throw new Error('no private key');
    return priv;
  }

  address(chain: Chain, index: number): string {
    return p2pkh(this.publicKey(chain, index), this.net.btc).address!;
  }

  /** Private key in Nember Core's importprivkey format (compressed WIF). */
  wif(chain: Chain, index: number): string {
    return WIF(this.net.btc).encode(this.privateKey(chain, index));
  }

  /** The account's extended public key (xpub): watch-only, it cannot spend. */
  accountXpub(): string {
    return this.account.publicExtendedKey;
  }
}

/** Output script for an address of this network. Throws on anything else. */
export function addressScript(net: NemberNetwork, address: string): Uint8Array {
  const decoded = Address(net.btc).decode(address.trim());
  if (decoded.type !== 'pkh' && decoded.type !== 'sh') {
    throw new Error('Only Nember addresses (N… or e…) are supported.');
  }
  return OutScript.encode(decoded);
}

/** True for a valid address of this network (N or e on mainnet, T or t on testnet). */
export function isAddress(net: NemberNetwork, address: string): boolean {
  try {
    addressScript(net, address);
    return true;
  } catch {
    return false;
  }
}
