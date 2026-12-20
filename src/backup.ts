// A backup file: the recovery words encrypted with a password (the same
// scrypt + AES-GCM vault as in the browser), plus the saved addresses.
// The file may end up in cloud storage or e-mail, so it needs a long
// password. The 12 words on paper stay the main backup.
// Copyright (c) 2026 Nember developers. MIT license.
import type { Contact } from './addressbook.ts';
import { type Secret, VaultError, lock, unlock } from './vault.ts';

export const BACKUP_MIN_PASSWORD = 12;
const MAX_FILE = 100_000;

export interface BackupFile {
  app: 'nember-wallet';
  kind: 'backup';
  v: 1;
  network: Secret['network'];
  created: string; // ISO date, for the person; not checked
  vault: unknown;
  contacts: Contact[];
}

export function backupName(network: Secret['network'], now = new Date()): string {
  const d = now.toISOString().slice(0, 10);
  return `nember-wallet-backup-${network === 'mainnet' ? '' : network + '-'}${d}.json`;
}

export async function makeBackup(secret: Secret, password: string, contacts: Contact[], now = new Date()): Promise<string> {
  if (password.length < BACKUP_MIN_PASSWORD) {
    throw new VaultError(`A backup file needs a password of at least ${BACKUP_MIN_PASSWORD} characters.`);
  }
  const file: BackupFile = {
    app: 'nember-wallet', kind: 'backup', v: 1, network: secret.network,
    created: now.toISOString(), vault: await lock(secret, password), contacts,
  };
  return JSON.stringify(file, null, 1) + '\n';
}

/** Open a backup file. Contacts come back unchecked: the caller filters them. */
export async function readBackup(text: string, password: string): Promise<{ secret: Secret; contacts: unknown }> {
  if (text.length > MAX_FILE) throw new VaultError('This file is too big to be a Nember Wallet backup.');
  let f: Partial<BackupFile>;
  try {
    f = JSON.parse(text) as Partial<BackupFile>;
  } catch {
    throw new VaultError('This is not a Nember Wallet backup file.');
  }
  if (typeof f !== 'object' || f === null || f.app !== 'nember-wallet' || f.kind !== 'backup' || f.v !== 1) {
    throw new VaultError('This is not a Nember Wallet backup file.');
  }
  const secret = await unlock(f.vault, password);
  if (secret.network !== f.network) throw new VaultError('The backup file is damaged.');
  return { secret, contacts: f.contacts };
}
