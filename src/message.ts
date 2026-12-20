// Sign and verify messages, the same way as Nember Core's signmessage and
// verifymessage: double SHA-256 over the magic text and the message (both
// length-prefixed), a 65-byte recoverable signature, base64.
// Exchanges and pools use this to check that someone holds an address.
// Copyright (c) 2026 Nember developers. MIT license.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { p2pkh } from '@scure/btc-signer';
import { type Keychain, addressScript } from './keys.ts';
import type { NemberNetwork } from './network.ts';

/** validation.cpp: strMessageMagic. Same on every Nember network. */
export const MESSAGE_MAGIC = 'Nember Signed Message:\n';
/** Longer messages are refused, so a page can never be frozen by a huge paste. */
export const MAX_MESSAGE_BYTES = 10_000;

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return Uint8Array.of(0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24);
}

/** The hash Nember Core signs: sha256d(len(magic) magic len(msg) msg). */
export function messageHash(message: string): Uint8Array {
  const magic = utf8ToBytes(MESSAGE_MAGIC);
  const msg = utf8ToBytes(message);
  if (msg.length > MAX_MESSAGE_BYTES) throw new Error(`The message is too long (at most ${MAX_MESSAGE_BYTES} bytes).`);
  return sha256(sha256(concatBytes(compactSize(magic.length), magic, compactSize(msg.length), msg)));
}

/** Sign with one of the wallet's keys. Returns base64, as Nember Core does. */
export function signMessage(keys: Keychain, chain: 0 | 1, index: number, message: string): string {
  const sig = secp256k1.sign(messageHash(message), keys.privateKey(chain, index), { prehash: false, format: 'recovered' });
  // Core's header byte: 27 + recovery id, + 4 for a compressed key.
  return base64.encode(concatBytes(Uint8Array.of(27 + 4 + sig[0]!), sig.subarray(1)));
}

/**
 * True when the signature was made by the key of this address.
 * Only N… (pay-to-key) addresses can sign; anything malformed is simply false.
 */
export function verifyMessage(net: NemberNetwork, address: string, signature: string, message: string): boolean {
  try {
    const want = addressScript(net, address);
    const raw = base64.decode(signature.trim());
    if (raw.length !== 65) return false;
    const header = raw[0]!;
    if (header < 27 || header > 34) return false;
    const compressed = header >= 31;
    const recovered = Uint8Array.of((header - 27) & 3);
    const pub = secp256k1.recoverPublicKey(concatBytes(recovered, raw.subarray(1)), messageHash(message), { prehash: false });
    const point = secp256k1.Point.fromBytes(pub);
    const key = point.toBytes(compressed);
    const got = addressScript(net, p2pkh(key, net.btc).address!);
    return got.length === want.length && got.every((b, i) => b === want[i]);
  } catch {
    return false;
  }
}
