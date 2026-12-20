// Keeping the recovery words in the browser, encrypted with a password.
// scrypt (noble) turns the password into a key; AES-GCM (the browser's own
// WebCrypto) encrypts and detects any change to the stored data.
// Copyright (c) 2026 Nember developers. MIT license.
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { base64 } from '@scure/base';

export const MIN_PASSWORD = 10;
/** scrypt cost: about 1-2 seconds and 128 MiB in a browser. */
const N = 2 ** 17;
const R = 8;
const P = 1;
/** Stored data that asks for more than this is refused (it could freeze the page). */
const MAX_N = 2 ** 18;
const MIN_N = 2 ** 15;
/** The cost settings for a new vault, shown on the "How it is protected" screen. */
export const KDF = { N, r: R, p: P } as const;

export interface Secret {
  network: 'mainnet' | 'testnet';
  words: string;
  passphrase: string;
}

export interface Vault {
  v: 1;
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string; // base64
  iv: string; // base64
  ct: string; // base64: AES-256-GCM ciphertext with tag
}

export class VaultError extends Error {}

// Binds the ciphertext to its format version.
const AAD = new TextEncoder().encode('nember-wallet vault v1');

async function deriveKey(password: string, salt: Uint8Array, n: number, r: number, p: number): Promise<CryptoKey> {
  const raw = await scryptAsync(new TextEncoder().encode(password.normalize('NFKC')), salt, {
    N: n, r, p, dkLen: 32, maxmem: 2 ** 29,
  });
  try {
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

export async function lock(secret: Secret, password: string): Promise<Vault> {
  if (password.length < MIN_PASSWORD) throw new VaultError(`Use a password of at least ${MIN_PASSWORD} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, N, R, P);
  const plain = new TextEncoder().encode(JSON.stringify(secret));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plain));
  plain.fill(0);
  return { v: 1, kdf: 'scrypt', N, r: R, p: P, salt: base64.encode(salt), iv: base64.encode(iv), ct: base64.encode(ct) };
}

export async function unlock(stored: unknown, password: string): Promise<Secret> {
  const v = checkVault(stored);
  const key = await deriveKey(password, base64.decode(v.salt), v.N, v.r, v.p);
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(base64.decode(v.iv)), additionalData: AAD }, key, Uint8Array.from(base64.decode(v.ct))),
    );
  } catch {
    throw new VaultError('Wrong password, or the saved wallet is damaged.');
  }
  const text = new TextDecoder().decode(plain);
  plain.fill(0);
  return asSecret(text);
}

/** The words and settings from their stored text, checked. */
export function asSecret(text: string): Secret {
  let s: Secret;
  try {
    s = JSON.parse(text) as Secret;
  } catch {
    throw new VaultError('The saved wallet is damaged.');
  }
  if (typeof s !== 'object' || s === null || (s.network !== 'mainnet' && s.network !== 'testnet') ||
    typeof s.words !== 'string' || typeof s.passphrase !== 'string') {
    throw new VaultError('The saved wallet is damaged.');
  }
  return s;
}

function checkVault(x: unknown): Vault {
  const v = x as Vault;
  const ok =
    typeof x === 'object' && x !== null && v.v === 1 && v.kdf === 'scrypt' &&
    Number.isInteger(v.N) && v.N >= MIN_N && v.N <= MAX_N && (v.N & (v.N - 1)) === 0 &&
    v.r === R && v.p === P &&
    typeof v.salt === 'string' && typeof v.iv === 'string' && typeof v.ct === 'string' &&
    v.ct.length < 10_000;
  if (!ok) throw new VaultError('The saved wallet is damaged or from another program.');
  try {
    if (base64.decode(v.salt).length !== 16 || base64.decode(v.iv).length !== 12) throw new Error();
  } catch {
    throw new VaultError('The saved wallet is damaged.');
  }
  return v;
}
