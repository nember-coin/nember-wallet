import { describe, expect, it } from 'vitest';
import { backupName, makeBackup, readBackup } from '../src/backup.ts';
import type { Secret } from '../src/vault.ts';

const secret: Secret = {
  network: 'mainnet',
  words: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  passphrase: 'extra',
};
const PW = 'a long backup password';
const contacts = [{ name: 'Pool', address: 'NV2W65e4NtfqsoqU5XAVhkmuJV6nndX2w8' }];

describe('backup file', { timeout: 60_000 }, () => {
  it('round trip; the file holds neither words nor passphrase in the clear', async () => {
    const text = await makeBackup(secret, PW, contacts, new Date('2026-12-19T10:00:00Z'));
    expect(text).not.toContain('abandon');
    expect(text).not.toContain('extra');
    expect(text).toContain('"created": "2026-12-19T10:00:00.000Z"');
    expect(await readBackup(text, PW)).toEqual({ secret, contacts });
  });

  it('refuses a short password, a wrong password, a changed file, other files', async () => {
    await expect(makeBackup(secret, 'short pw 11', contacts)).rejects.toThrow(/at least 12/);
    const text = await makeBackup(secret, PW, contacts);
    await expect(readBackup(text, PW + '!')).rejects.toThrow(/Wrong password/);
    const f = JSON.parse(text);
    f.network = 'testnet';
    await expect(readBackup(JSON.stringify(f), PW)).rejects.toThrow(/damaged/);
    const g = JSON.parse(text);
    g.vault.ct = g.vault.ct.slice(0, -4) + 'AAAA';
    await expect(readBackup(JSON.stringify(g), PW)).rejects.toThrow(/Wrong password|damaged/);
    await expect(readBackup('{"app":"other"}', PW)).rejects.toThrow(/not a Nember Wallet backup/);
    await expect(readBackup('not json', PW)).rejects.toThrow(/not a Nember Wallet backup/);
    await expect(readBackup('x'.repeat(100_001), PW)).rejects.toThrow(/too big/);
  });

  it('names the file by date and network', () => {
    expect(backupName('mainnet', new Date('2026-12-19T23:00:00Z'))).toBe('nember-wallet-backup-2026-12-19.json');
    expect(backupName('testnet', new Date('2026-12-19T23:00:00Z'))).toBe('nember-wallet-backup-testnet-2026-12-19.json');
  });
});
