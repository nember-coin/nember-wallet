import { describe, expect, it } from 'vitest';
import { addContact, checkAddress, cleanName, emptyBook, parseBook, rememberPaid, removeContact } from '../src/addressbook.ts';

// Shapes only: the checks compare characters, they do not decode addresses.
const SHOP = 'NV2W65e4NtfqsoqU5XAVhkmuJV6nndX2w8';
const FAKE_SHOP = 'NV2W6xxxxxxxxxxxxxxxxxxxxxxxxxX2w8'; // same start and end
const FAKE_END = 'NQQQQxxxxxxxxxxxxxxxxxxxxxxxxxX2w8';
const POOL = 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y';
const OWN = 'Ngq7gunV8zaeNxgjA6EH15JyN2iCWZJpNF';
const OTHER = 'NYSxTCASomf9aQJiuo6kquote8w3wSsmu2';
const isAddr = (a: string) => /^N[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
const own = (a: string) => a === OWN;

describe('address book and poisoning checks', () => {
  const book = rememberPaid(addContact(emptyBook(), 'Shop', SHOP), POOL);

  it('knows saved, paid, own and new addresses', () => {
    expect(checkAddress(book, own, [OWN], SHOP)).toEqual({ kind: 'contact', name: 'Shop' });
    expect(checkAddress(book, own, [OWN], POOL)).toEqual({ kind: 'paid' });
    expect(checkAddress(book, own, [OWN], OWN)).toEqual({ kind: 'own' });
    expect(checkAddress(book, own, [OWN], OTHER)).toEqual({ kind: 'new' });
  });

  it('warns about look-alikes of saved, paid and own addresses', () => {
    expect(checkAddress(book, own, [OWN], FAKE_SHOP)).toEqual({ kind: 'lookalike', like: SHOP, name: 'Shop' });
    expect(checkAddress(book, own, [OWN], FAKE_END)).toEqual({ kind: 'lookalike', like: SHOP, name: 'Shop' });
    const fakePool = 'NcTc4' + 'x'.repeat(29);
    expect(checkAddress(book, own, [OWN], fakePool)).toEqual({ kind: 'lookalike', like: POOL });
    const fakeOwn = 'N' + 'y'.repeat(29) + 'JpNF';
    expect(checkAddress(book, own, [OWN], fakeOwn)).toEqual({ kind: 'lookalike', like: OWN, own: true });
  });

  it('a look-alike stays a warning even after it was paid once', () => {
    const fooled = rememberPaid(book, FAKE_SHOP);
    expect(checkAddress(fooled, own, [OWN], FAKE_SHOP).kind).toBe('lookalike');
  });

  it('names are cleaned of hidden characters', () => {
    expect(cleanName('  Shop\u200b \u202eevil\n ')).toBe('Shop evil');
    expect(() => addContact(emptyBook(), '\u200b', SHOP)).toThrow(/name/);
    expect(() => addContact(book, 'Again', SHOP)).toThrow(/already/);
  });

  it('saves and reads back, dropping anything malformed', () => {
    const text = JSON.stringify({
      contacts: [...book.contacts, { name: 'Bad', address: 'x' }, { name: 5, address: OTHER }, null],
      paid: [...book.paid, 7, 'nope'],
    });
    expect(parseBook(text, isAddr)).toEqual(book);
    expect(parseBook('{not json', isAddr)).toEqual(emptyBook());
    expect(parseBook('null', isAddr)).toEqual(emptyBook());
    expect(removeContact(book, SHOP).contacts).toEqual([]);
  });

  it('remembers paid addresses newest first, once each', () => {
    const b = rememberPaid(rememberPaid(rememberPaid(emptyBook(), SHOP), POOL), SHOP);
    expect(b.paid).toEqual([SHOP, POOL]);
  });
});
