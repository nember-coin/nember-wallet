// A passkey as a second lock, with no server: the WebAuthn PRF extension
// returns the same secret for the same salt, only after the person's
// fingerprint, face, PIN or security key. HKDF turns it into an AES-GCM key.
// The challenge is random and no signature is checked: only the PRF value is used.
// Copyright (c) 2026 Nember developers. MIT license.
import { base64 } from '@scure/base';

/** "either": the passkey opens the wallet, the password still does too. "both": both are needed. */
export type PasskeyMode = 'either' | 'both';

export interface Sealed {
  v: 1;
  kdf: 'passkey';
  mode: PasskeyMode;
  id: string; // base64: the credential id
  salt: string; // base64: 32 bytes, the PRF input
  iv: string; // base64
  ct: string; // base64: AES-256-GCM ciphertext with tag
}

export class PasskeyError extends Error {}

const AAD = new TextEncoder().encode('nember-wallet passkey v1');
const INFO = new TextEncoder().encode('nember-wallet passkey key v1');
const NOT_HERE = 'This browser or device cannot open the wallet with a passkey. Your password still works.';

/** A passkey needs a web address (not a file) and the WebAuthn API. */
export function passkeyPossible(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && location.protocol !== 'file:' &&
    typeof PublicKeyCredential !== 'undefined' && !!navigator.credentials;
}

/** False when the browser says it cannot do PRF; true when it can or does not say (then setting up tries). */
export async function passkeyLikely(): Promise<boolean> {
  if (!passkeyPossible()) return false;
  const caps = await (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> })
    .getClientCapabilities?.().catch(() => undefined);
  return caps?.['extension:prf'] !== false;
}

/** The AES-GCM key from a PRF value. */
export async function keyFromPrf(prf: Uint8Array): Promise<CryptoKey> {
  if (prf.length < 32) throw new PasskeyError(NOT_HERE);
  const ikm = await crypto.subtle.importKey('raw', Uint8Array.from(prf), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: INFO },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function seal(key: CryptoKey, mode: PasskeyMode, id: Uint8Array, salt: Uint8Array, text: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(text);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plain));
  plain.fill(0);
  return { v: 1, kdf: 'passkey', mode, id: base64.encode(id), salt: base64.encode(salt), iv: base64.encode(iv), ct: base64.encode(ct) };
}

/** Seal new text under the same passkey, salt and mode as `s`. */
export function reseal(key: CryptoKey, s: Sealed, text: string): Promise<Sealed> {
  return seal(key, s.mode, base64.decode(s.id), base64.decode(s.salt), text);
}

export async function unseal(key: CryptoKey, s: Sealed): Promise<string> {
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(base64.decode(s.iv)), additionalData: AAD }, key, Uint8Array.from(base64.decode(s.ct))));
    const text = new TextDecoder().decode(plain);
    plain.fill(0);
    return text;
  } catch {
    throw new PasskeyError('This passkey does not open this wallet. Use the passkey you set up for it, or your 12 words.');
  }
}

/** A stored passkey record, checked; null when it is not one. */
export function asSealed(x: unknown): Sealed | null {
  const s = x as Sealed;
  if (typeof x !== 'object' || x === null || s.v !== 1 || s.kdf !== 'passkey' || (s.mode !== 'either' && s.mode !== 'both') ||
    typeof s.id !== 'string' || typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.ct !== 'string' ||
    s.ct.length > 20_000 || s.id.length > 2_000) return null;
  try {
    if (base64.decode(s.salt).length !== 32 || base64.decode(s.iv).length !== 12 || base64.decode(s.id).length === 0) return null;
  } catch {
    return null;
  }
  return s;
}

type PrfResults = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function cancelled(e: unknown): never {
  if (e instanceof PasskeyError) throw e;
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyError('The passkey was not used. Nothing changed.');
  throw new PasskeyError(NOT_HERE);
}

/** Ask the passkey for its PRF value for `salt`. */
async function prfOf(id: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  let cred: PublicKeyCredential | null;
  try {
    cred = await navigator.credentials.get({ publicKey: {
      challenge: random(32),
      allowCredentials: [{ type: 'public-key', id: Uint8Array.from(id) }],
      userVerification: 'required',
      timeout: 120_000,
      extensions: { prf: { eval: { first: Uint8Array.from(salt) } } } as AuthenticationExtensionsClientInputs,
    } }) as PublicKeyCredential | null;
  } catch (e) {
    cancelled(e);
  }
  const first = (cred?.getClientExtensionResults() as PrfResults | undefined)?.prf?.results?.first;
  if (!first) throw new PasskeyError(NOT_HERE);
  return new Uint8Array(first);
}

/** Make a new passkey for this wallet and its key. Throws PasskeyError when PRF is not there. */
export async function createPasskey(): Promise<{ id: Uint8Array; salt: Uint8Array; key: CryptoKey }> {
  if (!passkeyPossible()) throw new PasskeyError(NOT_HERE);
  const salt = random(32);
  let cred: PublicKeyCredential | null;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      rp: { name: 'Nember Wallet' },
      user: { id: random(16), name: 'Nember Wallet', displayName: 'Nember Wallet' },
      challenge: random(32),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      timeout: 120_000,
      extensions: { prf: { eval: { first: Uint8Array.from(salt) } } } as AuthenticationExtensionsClientInputs,
    } }) as PublicKeyCredential | null;
  } catch (e) {
    cancelled(e);
  }
  if (!cred) throw new PasskeyError(NOT_HERE);
  const id = new Uint8Array(cred.rawId);
  const ext = cred.getClientExtensionResults() as PrfResults;
  if (ext.prf?.enabled === false) throw new PasskeyError(NOT_HERE);
  // Some passkeys give the value when made, others only when used: then ask once more.
  const first = ext.prf?.results?.first;
  const prf = first ? new Uint8Array(first) : await prfOf(id, salt);
  return { id, salt, key: await keyFromPrf(prf) };
}

/** The key of a stored passkey record (asks for the passkey). */
export async function keyFor(s: Sealed): Promise<CryptoKey> {
  if (!passkeyPossible()) throw new PasskeyError(NOT_HERE);
  return keyFromPrf(await prfOf(base64.decode(s.id), base64.decode(s.salt)));
}
