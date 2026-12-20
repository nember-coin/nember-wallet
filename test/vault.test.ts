import { describe, expect, it } from 'vitest';
import { VaultError, lock, unlock, type Secret } from '../src/vault.ts';

const secret: Secret = {
  network: 'mainnet',
  words: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  passphrase: '',
};
const PW = 'correct horse battery';

describe('vault', { timeout: 30_000 }, () => {
  it('locks and unlocks; the stored data does not contain the words', async () => {
    const v = await lock(secret, PW);
    expect(JSON.stringify(v)).not.toContain('abandon');
    expect(v.N).toBe(2 ** 17);
    expect(await unlock(JSON.parse(JSON.stringify(v)), PW)).toEqual(secret);
  });

  it('uses fresh randomness every time', async () => {
    const [a, b] = await Promise.all([lock(secret, PW), lock(secret, PW)]);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
  });

  it('refuses a wrong password and changed data', async () => {
    const v = await lock(secret, PW);
    await expect(unlock(v, PW + 'x')).rejects.toThrow(/Wrong password/);
    const ct = Uint8Array.from(atob(v.ct), (c) => c.charCodeAt(0));
    ct[3]! ^= 1;
    await expect(unlock({ ...v, ct: btoa(String.fromCharCode(...ct)) }, PW)).rejects.toThrow(VaultError);
  });

  it('refuses short passwords and strange stored data without running scrypt on it', async () => {
    await expect(lock(secret, 'short')).rejects.toThrow(/at least 10/);
    const v = await lock(secret, PW);
    for (const bad of [null, 'x', { ...v, v: 2 }, { ...v, N: 2 ** 30 }, { ...v, N: 1000 }, { ...v, r: 1 }, { ...v, salt: 'AA==' }, { ...v, ct: 'A'.repeat(20000) }]) {
      await expect(unlock(bad, PW)).rejects.toThrow(VaultError);
    }
  });
});
