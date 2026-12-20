// Saved addresses, and the checks against address poisoning: a scammer makes
// an address that starts and ends like one you use, and hopes you copy it.
// The wallet compares every payment address with the saved ones, the ones
// this wallet paid before and its own.
// Copyright (c) 2026 Nember developers. MIT license.

export interface Contact {
  name: string;
  address: string;
}

export interface Book {
  contacts: Contact[];
  /** Addresses this wallet has paid, newest first. */
  paid: string[];
}

export const MAX_CONTACTS = 200;
const MAX_PAID = 500;
const MAX_NAME = 60;

/** How many characters at each end people tend to glance at. */
const EDGE = 4;

export function emptyBook(): Book {
  return { contacts: [], paid: [] };
}

/** Read a saved book; anything malformed is dropped, never trusted. */
export function parseBook(text: string | null, isAddress: (a: string) => boolean): Book {
  const book = emptyBook();
  if (!text) return book;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return book;
  }
  if (typeof raw !== 'object' || raw === null) return book;
  const r = raw as { contacts?: unknown; paid?: unknown };
  if (Array.isArray(r.contacts)) {
    for (const c of r.contacts.slice(0, MAX_CONTACTS)) {
      if (c && typeof c.name === 'string' && typeof c.address === 'string' && isAddress(c.address)) {
        book.contacts.push({ name: cleanName(c.name), address: c.address });
      }
    }
  }
  if (Array.isArray(r.paid)) {
    book.paid = r.paid.filter((a): a is string => typeof a === 'string' && isAddress(a)).slice(0, MAX_PAID);
  }
  return book;
}

export function cleanName(name: string): string {
  // No control or invisible characters: a name must look like what it is.
  return name.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
}

export function addContact(book: Book, name: string, address: string): Book {
  const n = cleanName(name);
  if (!n) throw new Error('Give the address a name.');
  if (book.contacts.some((c) => c.address === address)) throw new Error('This address is already saved.');
  if (book.contacts.length >= MAX_CONTACTS) throw new Error(`At most ${MAX_CONTACTS} saved addresses.`);
  return { ...book, contacts: [...book.contacts, { name: n, address }].sort((a, b) => a.name.localeCompare(b.name)) };
}

export function removeContact(book: Book, address: string): Book {
  return { ...book, contacts: book.contacts.filter((c) => c.address !== address) };
}

export function rememberPaid(book: Book, address: string): Book {
  return { ...book, paid: [address, ...book.paid.filter((a) => a !== address)].slice(0, MAX_PAID) };
}

function looksAlike(a: string, b: string): boolean {
  if (a === b) return false;
  // Skip the first character: every mainnet address starts with N.
  return a.slice(1, 1 + EDGE) === b.slice(1, 1 + EDGE) || a.slice(-EDGE) === b.slice(-EDGE);
}

export type Check =
  | { kind: 'contact'; name: string }
  | { kind: 'paid' }
  | { kind: 'own' }
  | { kind: 'new' }
  | { kind: 'lookalike'; like: string; name?: string; own?: boolean };

/**
 * What the wallet knows about a payment address. A look-alike beats every
 * other answer: an exact match elsewhere does not make a near-copy safe.
 */
export function checkAddress(book: Book, own: (a: string) => boolean, ownList: readonly string[], to: string): Check {
  const contact = book.contacts.find((c) => c.address === to);
  const isOwn = own(to);
  if (!contact && !isOwn) {
    for (const c of book.contacts) if (looksAlike(to, c.address)) return { kind: 'lookalike', like: c.address, name: c.name };
    for (const a of book.paid) if (a !== to && looksAlike(to, a)) return { kind: 'lookalike', like: a };
    for (const a of ownList) if (looksAlike(to, a)) return { kind: 'lookalike', like: a, own: true };
  }
  if (contact) return { kind: 'contact', name: contact.name };
  if (isOwn) return { kind: 'own' };
  if (book.paid.includes(to)) return { kind: 'paid' };
  return { kind: 'new' };
}
