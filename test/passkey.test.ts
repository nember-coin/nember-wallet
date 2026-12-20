import { describe, expect, it } from 'vitest';
import { PasskeyError, asSealed, keyFromPrf, seal, unseal } from '../src/passkey.ts';

const prfA = new Uint8Array(32).fill(7);
const prfB = new Uint8Array(32).fill(8);
const id = new Uint8Array([1, 2, 3, 4]);
const salt = new Uint8Array(32).fill(9);

describe('passkey lock', () => {
  it('the same passkey value opens what it sealed', async () => {
    const s = await seal(await keyFromPrf(prfA), 'either', id, salt, 'hello');
    expect(asSealed(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(await unseal(await keyFromPrf(Uint8Array.from(prfA)), s)).toBe('hello');
  });

  it('another passkey, or a changed record, does not open it', async () => {
    const s = await seal(await keyFromPrf(prfA), 'both', id, salt, 'hello');
    await expect(unseal(await keyFromPrf(prfB), s)).rejects.toBeInstanceOf(PasskeyError);
    const ct = s.ct[0] === 'A' ? 'B' + s.ct.slice(1) : 'A' + s.ct.slice(1);
    await expect(unseal(await keyFromPrf(prfA), { ...s, ct })).rejects.toBeInstanceOf(PasskeyError);
  });

  it('a short value is refused', async () => {
    await expect(keyFromPrf(new Uint8Array(16))).rejects.toBeInstanceOf(PasskeyError);
  });

  it('only well-formed records are accepted', async () => {
    const s = await seal(await keyFromPrf(prfA), 'either', id, salt, 'x');
    expect(asSealed(null)).toBeNull();
    expect(asSealed({ ...s, mode: 'any' })).toBeNull();
    expect(asSealed({ ...s, salt: s.iv })).toBeNull(); // wrong length
    expect(asSealed({ ...s, kdf: 'scrypt' })).toBeNull();
    expect(asSealed({ v: 1, kdf: 'scrypt', N: 1, r: 8, p: 1, salt: '', iv: '', ct: '' })).toBeNull();
  });
});
