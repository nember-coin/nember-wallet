// The wallet page. Everything shown is built with textContent: no text from a
// server or the user is ever parsed as HTML.
// Copyright (c) 2026 Nember developers. MIT license.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { isCheckpoint } from './chain.ts';
import { ElectrumClient, NoAnswerError, RefusedError } from './electrum.ts';
import { Keychain, isAddress, isWord, newWords, normaliseWords, wordsAreValid } from './keys.ts';
import { MAINNET, TESTNET, type Checkpoint, type NemberNetwork } from './network.ts';
import { PaymentError, buildPayment, formatAmount, parseAmount, type Signed } from './tx.ts';
import { KDF, VaultError, asSecret, lock, unlock, MIN_PASSWORD, type Secret, type Vault } from './vault.ts';
import { PasskeyError, asSealed, createPasskey, keyFor, passkeyPossible, reseal, seal, unseal, type PasskeyMode, type Sealed } from './passkey.ts';
import { COINBASE_MATURITY, DEEP_GAP, GAP_LIMIT, ScanLimitError, broadcast, feeRate, scanWallet, scriptHash, shuffled, spendable, waitingParent, type SeenTxs, type WalletState } from './wallet.ts';
import { buildSpeedUp } from './cpfp.ts';
import { parseChecked, pickWords, wordsCheckDue, wordsMatch } from './reminder.ts';
import { signMessage, verifyMessage } from './message.ts';
import { makePaymentUri, parsePaymentUri } from './uri.ts';
import { encodeQR } from 'qr';
import { cameraError, canScan, startScan } from './scan.ts';
import { BACKUP_MIN_PASSWORD, backupName, makeBackup, readBackup } from './backup.ts';
import { type Book, type Check, addContact, checkAddress, emptyBook, parseBook, rememberPaid, removeContact } from './addressbook.ts';
import { addressScript } from './keys.ts';
import { LOCK_CHOICES, parseLockMinutes, shouldLock, type LockMinutes } from './autolock.ts';

declare const __NETWORK__: 'mainnet' | 'testnet';
declare const __SERVERS__: string[] | null; // development builds only
const NET: NemberNetwork = (() => {
  const base = __NETWORK__ === 'testnet' ? TESTNET : MAINNET;
  return __SERVERS__ ? { ...base, servers: __SERVERS__ } : base;
})();

// Every page opened from a file shares one storage in Chromium browsers, so a
// development build keeps its own keys and never touches a real saved wallet.
const STORE_KEY = `nember-wallet${__SERVERS__ ? '-dev' : ''}:${NET.name}`;
/** The newest block this browser checked with both servers: the next start needs fewer headers. */
const CHAIN_KEY = `${STORE_KEY}:trusted-block`;
/** The chosen auto-lock delay (not secret). */
const LOCK_KEY = `${STORE_KEY}:auto-lock`;
/** Saved and paid addresses (not secret: they are public on the chain). Kept only for a saved wallet. */
const BOOK_KEY = `${STORE_KEY}:address-book`;
let book: Book = emptyBook();
/** Saved addresses from a backup file, added once the wallet opens. */
let pendingContacts: unknown = null;
/** How far addresses were found (a deeper search may find more): later scans look at least this far. Not secret. */
const DEPTH_KEY = `${STORE_KEY}:scan-depth`;
let depth: Record<0 | 1, number> = { 0: 0, 1: 0 };
/** When this page first saw each waiting transaction: "Speed up" is offered after SPEED_UP_AFTER. */
const firstSeen = new Map<string, number>();
const SPEED_UP_AFTER = 10 * 60_000; // 10 blocks
/** When the recovery words on paper were last checked (saved wallets only). */
const CHECKED_KEY = `${STORE_KEY}:words-checked`;
/** "Open with a passkey": the words, sealed with the passkey (the password copy stays). */
const PASSKEY_KEY = `${STORE_KEY}:passkey`;
/** "Before you start" was read and ticked in this browser (not secret, not tied to a wallet). */
const UNDERSTOOD_KEY = `${STORE_KEY}:understood`;
let reminderLater = false;
/** The open wallet is the one saved in this browser (not one opened only for now). */
let isSaved = false;

/** A short id of the open wallet, so data saved for another wallet is never used for it. */
function walletId(): string {
  return bytesToHex(sha256(utf8ToBytes(`nember-wallet id\n${keys!.accountXpub()}`))).slice(0, 32);
}

function markWordsChecked() {
  try {
    localStorage.setItem(CHECKED_KEY, String(Date.now()));
  } catch {
    /* storage blocked */
  }
}

function reminderBox() {
  if (reminderLater || !isSaved) return '';
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(CHECKED_KEY);
  } catch {
    return '';
  }
  const now = Date.now();
  const last = parseChecked(saved, now);
  if (saved === null || last === now) markWordsChecked(); // start the clock
  if (!wordsCheckDue(last, now)) return '';
  return el('section', { class: 'reminder', id: 'reminder' },
    el('p', {}, el('strong', {}, 'Time to check your recovery words. '),
      'It has been more than 3 months. Take out your paper and type 3 of the words: it takes a minute, and you find out now, not when you need them.'),
    el('div', { class: 'row' },
      el('button', { onclick: () => checkWordsScreen() }, 'Check my paper'),
      el('button', { class: 'secondary', onclick: () => { reminderLater = true; document.getElementById('reminder')?.remove(); } }, 'Later'),
    ),
  );
}

/** Type 3 words from the paper; `back` returns to where it was opened (the wallet or Settings). */
function checkWordsScreen(back: () => void = () => mainScreen(tab)) {
  if (!secret) return;
  const backLabel = back === settingsScreen ? 'Back to settings' : 'Back to the wallet';
  const s = secret;
  const count = s.words.split(' ').length;
  const picks = pickWords(count, crypto.getRandomValues(new Uint8Array(3)));
  show(
    screenHead('Check your paper', back, backLabel),
    el('p', { class: 'lead' }, 'Type these words from your paper (not from memory).'),
    ...picks.flatMap((i) => [el('label', { for: `c${i}` }, `Word ${i + 1}`), input(`c${i}`)]),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('button', {
      class: 'wide',
      onclick: () => {
        if (wordsMatch(s.words, picks, picks.map((i) => val(`c${i}`)))) {
          markWordsChecked();
          reminderLater = true;
          show(screenHead('Your paper is right', back, backLabel),
            el('p', { class: 'lead' }, 'The words match. Put the paper back somewhere safe. The wallet asks again in 3 months.'),
            el('button', { class: 'wide', onclick: back }, back === settingsScreen ? 'Back to settings' : 'Back to the wallet'));
        } else {
          setError('These do not match your wallet. Look at the paper again. If a word on it is wrong or missing, ' +
            'open "Show recovery words" and write a new paper now, while you still can.');
        }
      },
    }, 'Check'),
  );
}

function loadDepth() {
  depth = { 0: 0, 1: 0 };
  if (!isSaved) return;
  try {
    const d = JSON.parse(localStorage.getItem(DEPTH_KEY) ?? 'null') as Record<string, unknown> | null;
    if (d?.id !== walletId()) return; // saved for another wallet
    for (const c of [0, 1] as const) {
      const v = d?.[c];
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000) depth[c] = v;
    }
  } catch {
    /* nothing saved */
  }
}

function saveDepth(w: WalletState) {
  if (w.nextReceive <= depth[0] && w.nextChange <= depth[1]) return;
  depth = { 0: Math.max(depth[0], w.nextReceive), 1: Math.max(depth[1], w.nextChange) };
  if (!isSaved) return;
  try {
    localStorage.setItem(DEPTH_KEY, JSON.stringify({ id: walletId(), ...depth }));
  } catch {
    /* storage blocked: this session still remembers */
  }
}

function loadBook() {
  loadDepth();
  let text: string | null = null;
  try {
    text = isSaved ? localStorage.getItem(BOOK_KEY) : null;
    if (text && (JSON.parse(text) as { id?: unknown } | null)?.id !== walletId()) text = null; // another wallet's book
  } catch {
    text = null; // storage blocked or damaged
  }
  book = parseBook(text, (a) => isAddress(NET, a));
  if (pendingContacts) {
    let b = book;
    for (const c of parseBook(JSON.stringify({ contacts: pendingContacts }), (a) => isAddress(NET, a)).contacts) {
      try {
        b = addContact(b, c.name, c.address);
      } catch {
        /* already saved, or the book is full */
      }
    }
    pendingContacts = null;
    saveBook(b);
  }
}

function saveBook(b: Book) {
  book = b;
  if (!isSaved) return; // a wallet opened only for now leaves nothing behind
  try {
    localStorage.setItem(BOOK_KEY, JSON.stringify({ id: walletId(), ...b }));
  } catch {
    showBanner('The address book could not be saved in this browser.');
  }
}

/** This wallet's addresses that anyone could have seen: the used ones and the next 20. */
function ownAddresses(): string[] {
  const w = wallet!;
  const out: string[] = [];
  for (const chain of [0, 1] as const) {
    const end = (chain === 0 ? w.nextReceive : w.nextChange) + GAP_LIMIT;
    for (let i = 0; i < end; i++) out.push(keys!.address(chain, i));
  }
  return out;
}
function lockMinutes(): LockMinutes {
  try {
    return parseLockMinutes(localStorage.getItem(LOCK_KEY));
  } catch {
    return parseLockMinutes(null);
  }
}

// ---- tiny DOM helpers (textContent only) ----

type Child = Node | string | null | false | undefined;
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string | boolean | ((e: Event) => void)>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'function') e.addEventListener(k.replace(/^on/, ''), v);
    else if (k === 'class') e.className = String(v);
    else if (typeof v === 'boolean') (e as unknown as Record<string, boolean>)[k] = v;
    else if (v !== undefined) e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return e;
}
const $app = () => document.getElementById('app')!;
let enterTimer: ReturnType<typeof setTimeout> | undefined;
type Tab = 'receive' | 'send' | 'history';
/** The main screen is up (background refreshes may update it); otherwise they leave the page alone. */
let onMain = false;
let tab: Tab = 'history';

function show(...nodes: Child[]) {
  onMain = false;
  document.body.classList.remove('home', 'offline', 'start', 'flow');
  // While a wallet is open the keys-and-privacy note is part of "How it is protected"; before that it is always shown.
  document.body.classList.toggle('open', keys !== null);
  document.getElementById('tools')?.replaceChildren();
  const a = $app();
  a.replaceChildren();
  // A new screen rises in (CSS, only with motion allowed); later updates of its parts do not.
  a.classList.remove('enter');
  void a.offsetWidth;
  a.classList.add('enter');
  clearTimeout(enterTimer);
  enterTimer = setTimeout(() => a.classList.remove('enter'), 700);
  for (const n of nodes) if (n) a.append(n);
}
function input(id: string, attrs: Record<string, string> = {}) {
  return el('input', { id, autocomplete: 'off', spellcheck: 'false', ...attrs });
}
const val = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement).value;
function errorBox(text: string) {
  return el('p', { class: 'error', role: 'alert' }, text);
}
function setError(text: string) {
  const box = document.getElementById('err');
  if (box) box.textContent = text;
}
/** An error about one field: mark the field, tie the message to it and move there. Typing clears the mark. */
function fieldError(id: string, text: string) {
  setError(text);
  const f = document.getElementById(id);
  if (!f) return;
  const ids = (f.getAttribute('aria-describedby') ?? '').split(' ').filter((x) => x && x !== 'err');
  f.setAttribute('aria-invalid', 'true');
  f.setAttribute('aria-describedby', [...ids, 'err'].join(' '));
  f.addEventListener('input', () => {
    f.removeAttribute('aria-invalid');
    if (ids.length) f.setAttribute('aria-describedby', ids.join(' '));
    else f.removeAttribute('aria-describedby');
  }, { once: true });
  f.focus();
}
/** A password check failed: a wrong or too short password is the field's error, anything else the form's. */
function passwordError(e: unknown, id: string, otherwise: string) {
  if (!(e instanceof VaultError || e instanceof PasskeyError)) return setError(otherwise);
  if (/wrong|at least/i.test(e.message)) return fieldError(id, e.message);
  setError(e.message);
}
const short = (txid: string) => `${txid.slice(0, 10)}…${txid.slice(-6)}`;

// ---- state ----

let secret: Secret | null = null;
let keys: Keychain | null = null;
let clients: ElectrumClient[] = [];
let wallet: WalletState | null = null;
/** Servers whose connection dropped since the last connect. */
const lost = new Set<ElectrumClient>();
/** Payments that showed up in the latest update, and whether the usable balance went up: both glow once. */
let freshTx = new Set<string>();
let balanceUp = false;
/** When the figures last came from the servers. */
let lastUpdate = 0;
const isOffline = () => clients.length === 0 || clients.every((c) => lost.has(c));
let refreshing = false;
let again = false;
let againShow = false;
/** The newest block both servers agreed on in this session: the next check starts there. */
let agreedBlock: Checkpoint | null = null;
/** Transactions checked in this session, so a new block does not fetch and prove them all again. */
let seenTxs: SeenTxs = new Map();
/** Changes on every lock, so a scan that started before it is thrown away. */
let session = 0;
let notifyTimer: ReturnType<typeof setTimeout> | undefined;
const subscribed = new Set<string>();
let lockTimer: ReturnType<typeof setTimeout> | undefined;
/** Time of the last click, key or touch while the wallet is open. */
let lastUse = 0;

function stored(): unknown {
  try {
    const s = localStorage.getItem(STORE_KEY);
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

function lockNote(m: LockMinutes) {
  return `Locked after ${m} minute${m === 1 ? '' : 's'} without use.`;
}

function resetLockTimer() {
  clearTimeout(lockTimer);
  if (!keys) return;
  // A use that comes after the delay has passed (a phone waking up) locks instead of extending.
  const m = lockMinutes();
  if (lastUse && shouldLock(lastUse, Date.now(), m)) return lockWallet(lockNote(m));
  lastUse = Date.now();
  lockTimer = setTimeout(() => lockWallet(lockNote(m)), m * 60_000);
}
for (const ev of ['pointerdown', 'keydown', 'touchstart']) document.addEventListener(ev, resetLockTimer, { passive: true, capture: true });
// Phones pause timers in the background: check the time when the page is seen again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && keys && lastUse && shouldLock(lastUse, Date.now(), lockMinutes())) {
    lockWallet(lockNote(lockMinutes()));
  }
});

// The saved block is signed with a key from the recovery words, so another page
// that shares this browser's storage cannot plant a block of its own.
function chainMac(cp: Checkpoint): string {
  const key = sha256(utf8ToBytes(`nember-wallet trusted block
${secret!.words}
${secret!.passphrase}`));
  return bytesToHex(hmac(sha256, key, utf8ToBytes(JSON.stringify(cp))));
}

function savedTrustedBlock(): Checkpoint | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(CHAIN_KEY) ?? 'null');
    if (!v || typeof v !== 'object' || !('block' in v) || !('mac' in v)) return null;
    const cp = (v as { block: unknown }).block;
    if (!isCheckpoint(cp) || cp.height < NET.checkpoint.height) return null;
    const clean: Checkpoint = { height: cp.height, hash: cp.hash, frontier: cp.frontier.map((x) => ({ size: x.size, root: x.root })) };
    return (v as { mac: unknown }).mac === chainMac(clean) ? clean : null;
  } catch {
    return null;
  }
}

function saveTrustedBlock(cp: Checkpoint) {
  if (!isSaved) return; // a wallet opened only for now leaves nothing behind
  try {
    localStorage.setItem(CHAIN_KEY, JSON.stringify({ block: cp, mac: chainMac(cp) }));
  } catch {
    /* storage full or blocked: the next start checks more blocks */
  }
}

function lockWallet(note = '') {
  session++;
  withOneServer = false;
  agreedBlock = null;
  seenTxs = new Map();
  draft = { to: '', amt: '', all: false };
  lastUpdate = 0;
  clearTimeout(notifyTimer);
  notifyTimer = undefined; // or soonRefresh() would wait for it for ever
  secret = null;
  keys = null;
  wallet = null;
  historyShown = HISTORY_PAGE;
  for (const c of clients) c.close();
  clients = [];
  clearTimeout(lockTimer);
  lastUse = 0;
  isSaved = false;
  startScreen(note);
}

// ---- screens ----

/** A small line icon from path data (no HTML parsing). */
function lineIcon(paths: string[], size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ width: String(size), height: String(size), viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
const ICONS = {
  key: ['M4 15a4 4 0 1 0 8 0a4 4 0 1 0 -8 0', 'M10.8 12.2L20 3', 'M16 7l3 3'],
  shield: ['M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z', 'M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0'],
  pen: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  plug: ['M9 3h6v4a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2z', 'M12 9v3', 'M5 12h14v8H5z'],
  desktop: ['M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M8 20h8', 'M12 16v4'],
  hide: ['M3 3l18 18', 'M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1', 'M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7c1.7 0 3.2-.4 4.5-1.1'],
  file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'],
};

/** The coin, from the page itself (an image in a template), so no extra file is needed. */
function coinArt(small: boolean) {
  const art = (document.getElementById('coin-art') as HTMLTemplateElement | null)?.content.firstElementChild?.cloneNode(true);
  return el('div', { class: small ? 'coin-art small' : 'coin-art', 'aria-hidden': 'true' }, art ?? null);
}

/** The three things to know before a wallet is opened, always on the start screen. */
function factsBox() {
  const row = (ic: string[], strong: string, rest: string) =>
    el('p', { class: 'fact' }, el('span', { class: 'fi' }, lineIcon(ic, 15)), el('span', {}, el('strong', {}, strong), rest));
  return el('div', { class: 'facts' },
    row(ICONS.key, 'Only you hold your keys.', ' Lose your 12 recovery words and nobody can restore your coins.'),
    row(ICONS.shield, 'Nobody will ask for your words.', ' Nember Wallet asks for them only to restore a wallet.'),
    row(ICONS.eye, 'The servers see your addresses', ' and your IP address, so they can answer the wallet.'),
  );
}

/** The top of a step before the wallet is open: back, and where you are. */
function flowHead(back: () => void, where: string) {
  return el('div', { class: 'flow-head' },
    el('button', { class: 'back-btn', 'aria-label': 'Back', onclick: back }, '‹'),
    el('span', { class: 'where' }, where));
}
/** Start screens and steps show their own short notes, so the long note above is hidden there. */
function showFlow(...nodes: Child[]) {
  show(...nodes);
  document.body.classList.add('flow');
}

function startScreen(note = '') {
  pendingContacts = null; // a backup file opened and then left: its contacts belong to no wallet
  const has = stored() !== null;
  const hero = el('div', { class: 'hero start' },
    el('div', { class: 'glow', 'aria-hidden': 'true' }), el('div', { class: 'fins', 'aria-hidden': 'true' }),
    coinArt(has),
    has ? el('h2', {}, 'Welcome back') : el('h2', {}, 'Your keys stay ', el('span', { class: 'line' }, 'on this device.')),
    el('p', { class: 'sub' }, ...(has ? ['Your wallet is saved in this browser.'] : ['A wallet for NEMB in your browser. ', el('span', { class: 'line' }, 'Nothing to install.')])),
  );
  const actions = has
    ? el('div', { class: 'start-actions' },
      el('label', { for: 'pw' }, 'Password'),
      input('pw', { type: 'password', autocomplete: 'current-password' }),
      el('button', { class: 'wide', onclick: openSaved }, 'Open'),
      passkeyRecord()?.mode === 'either' && el('button', { class: 'secondary wide', onclick: openWithPasskey }, 'Open with a passkey'),
      passkeyRecord()?.mode === 'both' && el('p', { class: 'note center' }, 'Opening asks for your passkey too.'),
      el('p', { class: 'center' }, 'Forgot it? ', el('button', { class: 'plain', onclick: () => understandFirst(() => restoreScreen(), 'Restore') }, 'Restore from your 12 words')),
      el('p', { class: 'center links' },
        el('button', { class: 'plain', onclick: () => understandFirst(beforeScreen, 'New wallet') }, 'New wallet'), el('span', { 'aria-hidden': 'true' }, '·'),
        el('button', { class: 'plain', onclick: () => understandFirst(restoreFileScreen, 'Restore') }, 'Backup file')),
    )
    : el('div', { class: 'start-actions' },
      el('button', { class: 'wide', onclick: () => understandFirst(beforeScreen, 'New wallet') }, 'Create a new wallet'),
      el('button', { class: 'secondary wide', onclick: () => understandFirst(() => restoreScreen(), 'Restore') }, 'Restore from recovery words'),
      el('p', { class: 'center' }, el('button', { class: 'plain', onclick: () => understandFirst(restoreFileScreen, 'Restore') }, 'Restore from a backup file')),
    );
  showFlow(hero, note && el('p', { class: 'note center' }, note), actions, el('p', { id: 'err', class: 'error center', role: 'alert' }), factsBox());
  document.body.classList.add('start');
  const pw = document.getElementById('pw');
  pw?.addEventListener('keydown', (e) => (e as KeyboardEvent).key === 'Enter' && openSaved());
}

async function openSaved() {
  // The password is checked here, so a wrong one is answered on this screen; the opening checks come after.
  const pw = val('pw');
  setError(asSealed(stored()) ? 'Use your passkey…' : 'Unlocking…');
  let s: Secret;
  try {
    const { vault } = await passwordVault();
    setError('Unlocking…');
    s = await unlock(vault, pw);
    if (s.network !== NET.name) throw new VaultError('This saved wallet is for another network.');
  } catch (e) {
    passwordError(e, 'pw', 'Could not open the wallet.');
    return;
  }
  await enter(s, true);
}

async function openWithPasskey() {
  const rec = passkeyRecord();
  if (!rec || rec.mode !== 'either') return;
  setError('Use your passkey…');
  let s: Secret;
  try {
    s = asSecret(await unseal(await keyFor(rec), rec));
    if (s.network !== NET.name) throw new VaultError('This saved wallet is for another network.');
  } catch (e) {
    setError(e instanceof VaultError || e instanceof PasskeyError ? e.message : 'Could not open the wallet.');
    return;
  }
  await enter(s, true);
}

/** The passkey lock, if one is set: its own entry ("either"), or around the saved wallet ("both"). */
function passkeyRecord(): Sealed | null {
  const around = asSealed(stored());
  if (around) return around;
  try {
    const raw = localStorage.getItem(PASSKEY_KEY);
    return raw ? asSealed(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/** The password-locked wallet; when both are needed the passkey is asked for first. */
async function passwordVault(): Promise<{ vault: unknown; key?: CryptoKey; rec?: Sealed }> {
  const saved = stored();
  if (!saved) throw new VaultError('This wallet is no longer saved in this browser.');
  const rec = asSealed(saved);
  if (!rec) return { vault: saved };
  const key = await keyFor(rec);
  let vault: unknown;
  try {
    vault = JSON.parse(await unseal(key, rec));
  } catch (e) {
    if (e instanceof PasskeyError) throw e;
    throw new VaultError('The saved wallet is damaged.');
  }
  return { vault, key, rec };
}

/** Save a password-locked wallet; when both are needed it is sealed again with the same passkey. */
async function savePasswordVault(v: Vault, key?: CryptoKey, rec?: Sealed) {
  localStorage.setItem(STORE_KEY, JSON.stringify(key && rec ? await reseal(key, rec, JSON.stringify(v)) : v));
}

/**
 * "Before you start": what a wallet in a browser means, ticked once per browser
 * before a wallet is made or restored here. Then `next` runs.
 */
function understandFirst(next: () => void, where: string) {
  let seen = false;
  try { seen = localStorage.getItem(UNDERSTOOD_KEY) !== null; } catch { /* storage off: ask each time */ }
  if (seen) { next(); return; }
  const row = (ic: string[], strong: string, rest: string) =>
    el('p', { class: 'fact' }, el('span', { class: 'fi' }, lineIcon(ic, 15)), el('span', {}, el('strong', {}, strong), rest));
  const tick = el('input', { type: 'checkbox', id: 'understood' });
  const go = el('button', { class: 'wide', 'aria-disabled': 'true', 'aria-describedby': 'understood-why', onclick: () => {
    if (!tick.checked) { setNote('understood-why'); tick.focus(); return; }
    try { localStorage.setItem(UNDERSTOOD_KEY, String(Date.now())); } catch { /* storage off: fine */ }
    next();
  } }, 'Continue');
  tick.addEventListener('change', () => go.setAttribute('aria-disabled', String(!tick.checked)));
  showFlow(
    flowHead(() => startScreen(), where),
    el('h2', { class: 'flow-title' }, 'Before you start'),
    el('p', { class: 'lead' }, 'Five things to know about a wallet in a browser.'),
    el('div', { class: 'facts' },
      row(ICONS.key, 'Only you hold your keys.', ' Lose your recovery words and nobody can restore your coins, not even the Nember developers.'),
      row(ICONS.shield, 'Nobody will ask for your words.', ' Anyone who does is trying to take your coins.'),
      row(ICONS.plug, 'Browser extensions can read this page.', ' Use a browser or profile without extensions you do not trust.'),
      row(ICONS.desktop, 'For larger amounts, use Nember Core.', ' It runs on your computer and does not load its code from a website each time.'),
      row(ICONS.eye, 'The servers see your addresses', ' and your IP address, so they can answer the wallet.'),
    ),
    el('label', { class: 'check understand' }, tick, el('span', {}, 'I understand. Keeping my words safe is up to me.')),
    go,
    el('p', { class: 'why', id: 'understood-why' }, 'Tick the box above to go on.'),
    el('p', { class: 'note center' }, 'Shown once in this browser · ',
      el('a', { href: 'https://nember.org/legal', target: '_blank', rel: 'noopener noreferrer' }, 'Legal notice')),
  );
}

function beforeScreen() {
  const tip = (ic: string[], strong: string, rest: string) =>
    el('li', {}, el('span', { class: 'fi' }, lineIcon(ic, 18)), el('span', {}, el('strong', {}, strong), el('span', {}, rest)));
  showFlow(
    flowHead(() => startScreen(), 'New wallet'),
    el('h2', { class: 'flow-title' }, 'Get a pen and paper'),
    el('p', { class: 'lead' }, 'Next come 12 words. They are the wallet: whoever has them has the coins, on any device.'),
    el('ul', { class: 'tips' },
      tip(ICONS.pen, 'Write them by hand', 'A photo, a screenshot or a note in the cloud can be found by someone else.'),
      tip(ICONS.hide, 'Be where nobody can see', 'The words come 6 at a time, and each half hides again when you go on.'),
      tip(ICONS.shield, 'Nobody will ever ask for them', 'Not in Discord, not by mail, not on a call. Not us either.'),
    ),
    el('button', { class: 'wide', onclick: () => wordsScreen(newWords(), 0) }, 'I have paper and a pen'),
  );
}

/** The words, half at a time, so fewer of them are on the screen at once. */
function wordsScreen(words: string, half: 0 | 1) {
  const all = words.split(' ');
  const n = all.length;
  const from = half * (n / 2);
  const to = from + n / 2;
  showFlow(
    flowHead(() => (half ? wordsScreen(words, 0) : beforeScreen()), 'Step 1 of 3'),
    el('h2', { class: 'flow-title' }, `Write words ${from + 1} to ${to}`),
    el('p', { class: 'lead' }, half ? 'In this order, one per line, below the first ones.' : `In this order, one per line. Words ${to + 1} to ${n} come next.`),
    el('ol', { class: 'words list-words' }, ...all.slice(from, to).map((w, i) => el('li', {}, el('span', { class: 'n' }, String(from + i + 1)), el('span', { class: 'w' }, w)))),
    el('div', { class: 'progress', 'aria-hidden': 'true' }, ...all.map((_, i) => el('i', { class: i < to ? 'on' : '' }))),
    el('p', { class: 'note' }, `${to} of ${n} words`),
    el('p', { class: 'note center' }, half ? 'Next, the wallet checks your paper.' : 'These hide when you go on.'),
    half
      ? el('button', { class: 'wide', onclick: () => confirmWordsScreen(words) }, 'Next: check your paper')
      : el('button', { class: 'wide', onclick: () => wordsScreen(words, 1) }, `Next: words ${to + 1} to ${n}`),
  );
}

function confirmWordsScreen(words: string) {
  const all = words.split(' ');
  const third = all.length / 3;
  const picks = [...crypto.getRandomValues(new Uint8Array(3))].map((b, i) => (b % third) + i * third); // one from each third
  showFlow(
    flowHead(() => wordsScreen(words, 1), 'Step 2 of 3'),
    el('h2', { class: 'flow-title' }, 'Check your paper'),
    el('p', { class: 'lead' }, 'Type these 3 words from the paper, not from the screen or from memory. Then you know the paper is right.'),
    ...picks.flatMap((i) => [
      el('label', { for: `w${i}` }, `Word ${i + 1}`),
      input(`w${i}`, { autocapitalize: 'none' }),
      el('p', { class: 'field-err', id: `w${i}-err` }),
    ]),
    el('p', { class: 'note' }, 'Capital letters and extra spaces do not matter.'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('button', {
      class: 'wide',
      onclick: () => {
        let ok = true;
        for (const i of picks) {
          const good = val(`w${i}`).trim().toLowerCase() === all[i];
          document.getElementById(`w${i}`)?.setAttribute('aria-invalid', String(!good));
          document.getElementById(`w${i}-err`)!.textContent = good ? '' : `✕ Does not match word ${i + 1}`;
          ok &&= good;
        }
        if (ok) passwordScreen({ network: NET.name, words, passphrase: '' }, 'Step 3 of 3', () => confirmWordsScreen(words));
        else setError('Look at your paper again. If a word on it is wrong, use "Show the words again" and fix the paper.');
      },
    }, 'Continue'),
    el('button', { class: 'plain wide', onclick: () => wordsScreen(words, 0) }, 'Show the words again'),
  );
}

/** Restore: one box per word. Pasting all the words into one box fills the rest. */
function restoreScreen(count: 12 | 24 = 12, typed: string[] = [], withPass = false) {
  const boxes: HTMLInputElement[] = [];
  const counter = el('p', { class: 'note' });
  const go = el('button', { class: 'wide', 'aria-disabled': 'true' }, 'Restore the wallet');
  const update = () => {
    const filled = boxes.filter((b) => b.value.trim()).length;
    counter.textContent = `${filled} of ${count} words`;
    go.setAttribute('aria-disabled', String(filled < count));
  };
  const mark = (b: HTMLInputElement, final: boolean) => {
    const w = b.value.trim().toLowerCase();
    const known = w !== '' && isWord(w);
    b.parentElement!.classList.toggle('ok', known);
    const bad = final && w !== '' && !known;
    b.parentElement!.classList.toggle('bad', bad);
    b.setAttribute('aria-invalid', String(bad));
  };
  const fill = (start: number, parts: string[]) => {
    if (parts.length === 24 && count === 12) return restoreScreen(24, [...boxes.slice(0, start).map((b) => b.value), ...parts], withPass);
    parts.forEach((w, k) => { const b = boxes[start + k]; if (b) { b.value = w; mark(b, true); } });
    (boxes.find((b) => !b.value.trim()) ?? go).focus();
    update();
  };
  const grid = el('ol', { class: 'word-grid' }, ...Array.from({ length: count }, (_, i) => {
    const b = input(`rw${i}`, { 'aria-label': `Word ${i + 1}`, autocapitalize: 'none', enterkeyhint: 'next' });
    b.value = typed[i] ?? '';
    boxes.push(b);
    b.addEventListener('input', () => {
      const parts = b.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (parts.length > 1) return fill(i, parts);
      if (/\s$/.test(b.value) && parts.length === 1) { b.value = parts[0]!; mark(b, true); boxes[i + 1]?.focus(); }
      else mark(b, false);
      update();
    });
    b.addEventListener('blur', () => mark(b, true));
    b.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') (boxes[i + 1] ?? go).focus(); });
    return el('li', {}, el('span', { class: 'n' }, String(i + 1)), b);
  }));
  const current = () => boxes.map((b) => b.value);
  go.addEventListener('click', () => {
    if (go.getAttribute('aria-disabled') === 'true') return setError(`Type all ${count} words first.`);
    const w = normaliseWords(current().join(' '));
    if (!wordsAreValid(w)) return setError('These words are not a valid set. Check the spelling and the order.');
    const pass = (document.getElementById('pass') as HTMLInputElement | null)?.value ?? '';
    passwordScreen({ network: NET.name, words: w, passphrase: pass }, 'Restore', () => restoreScreen(count));
  });
  showFlow(
    flowHead(() => startScreen(), 'Restore'),
    el('h2', { class: 'flow-title' }, `Type your ${count} words`),
    el('p', { class: 'lead' }, 'From your paper, in order. Pasting all of them into the first box also works.'),
    grid,
    counter,
    el('p', { class: 'split-links' },
      el('button', { class: 'plain', onclick: () => restoreScreen(count === 12 ? 24 : 12, current(), withPass) }, count === 12 ? 'I have 24 words' : 'I have 12 words'),
      !withPass && el('button', { class: 'plain', onclick: () => restoreScreen(count, current(), true) }, 'Extra passphrase'),
    ),
    withPass && el('div', {},
      el('label', { for: 'pass' }, 'Extra passphrase'),
      el('p', { class: 'note' }, 'Only if you set one (sometimes called the 13th or 25th word) when you made the wallet.'),
      input('pass', { type: 'password' })),
    el('p', { class: 'note center' }, 'The words stay on this device. They are not sent anywhere.'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    go,
  );
  update();
}

function restoreFileScreen() {
  const file = el('input', { type: 'file', id: 'file', accept: '.json,application/json', class: 'hidden-file' });
  const name = el('span', { class: 'name' }, 'Choose the backup file');
  const hint = el('span', { class: 'hint' }, 'The .json file from Nember Wallet');
  const pick = el('button', { class: 'file-pick', onclick: () => file.click() },
    el('span', { class: 'fi' }, lineIcon(ICONS.file, 20)), el('span', {}, name, hint));
  file.addEventListener('change', () => {
    const f = file.files?.[0];
    if (!f) return;
    name.textContent = f.name;
    hint.textContent = 'Chosen · tap to choose another';
    pick.classList.add('chosen');
  });
  const open = async () => {
    const f = file.files?.[0];
    if (!f) return setError('Choose the file first.');
    setError('Opening…');
    try {
      const { secret: s, contacts } = await readBackup(await f.text(), val('pw'));
      if (s.network !== NET.name) throw new VaultError('This backup is for another network.');
      pendingContacts = contacts;
      passwordScreen(s, 'Restore', restoreFileScreen);
    } catch (e) {
      passwordError(e, 'pw', 'Could not read the file.');
    }
  };
  showFlow(
    flowHead(() => startScreen(), 'Restore'),
    el('h2', { class: 'flow-title' }, 'Open a backup file'),
    el('p', { class: 'lead' }, 'The file you downloaded from Nember Wallet, and the password you gave it.'),
    file,
    pick,
    el('label', { for: 'pw' }, 'Backup password'),
    input('pw', { type: 'password' }),
    el('p', { class: 'note center' }, 'The file is opened on this device. It is not sent anywhere.'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('button', { class: 'wide', onclick: open }, 'Open the backup'),
  );
}

function backupScreen() {
  if (!secret) return;
  const s = secret;
  show(
    el('h2', {}, 'Download a backup file'),
    el('p', {}, 'The file holds your recovery words, encrypted with a password, and your saved addresses. ' +
      'It opens only in Nember Wallet. Your 12 words on paper stay the main backup: they also work in Nember Core.'),
    el('p', { class: 'note' }, `Files often end up in cloud storage or e-mail, so use a long password (at least ${BACKUP_MIN_PASSWORD} characters), ` +
      'for example four or five unrelated words. Without the password the file cannot be opened, by anyone.'),
    ...passwordBox('pw1', 'Backup password'),
    ...passwordBox('pw2', 'Backup password again'),
    el('div', { class: 'row' },
      el('button', {
        onclick: async () => {
          if (val('pw1') !== val('pw2')) return fieldError('pw2', 'The passwords differ.');
          setError('Encrypting…');
          try {
            const text = await makeBackup(s, val('pw1'), book.contacts);
            const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
            const a = el('a', { href: url, download: backupName(s.network) });
            document.body.append(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
            setError('');
            show(el('h2', {}, 'Backup file made'),
              el('p', {}, `Saved as ${backupName(s.network)} in your downloads.`),
              el('p', { class: 'note' }, 'Keep the password apart from the file. To check the file, use "Restore from a backup file" on another device or browser.'),
              el('div', { class: 'row' }, el('button', { onclick: () => mainScreen(tab) }, 'Back to the wallet')));
          } catch (e) {
            passwordError(e, 'pw1', 'Could not make the backup file.');
          }
        },
      }, 'Make the file'),
      el('button', { class: 'secondary', onclick: () => mainScreen(tab) }, 'Cancel'),
    ),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
  );
}

/** A password box with a Show button. */
function passwordBox(id: string, label: string, onInput?: () => void, autocomplete = 'new-password', hint?: string) {
  const box = input(id, { type: 'password', autocomplete, ...(hint ? { 'aria-describedby': hint } : {}) });
  if (onInput) box.addEventListener('input', onInput);
  // The visible word is Show or Hide; a screen reader also hears which field ("Show new password").
  const name = (shown: boolean) => [shown ? 'Hide' : 'Show', el('span', { class: 'vh' }, ` ${label.toLowerCase()}`)];
  const toggle = el('button', { class: 'plain', type: 'button', 'aria-controls': id }, ...name(false));
  toggle.addEventListener('click', () => {
    const shown = box.type === 'text';
    box.type = shown ? 'password' : 'text';
    toggle.replaceChildren(...name(!shown));
  });
  return [el('label', { for: id }, label), el('div', { class: 'pw-row' }, box, toggle)];
}

function passwordScreen(s: Secret, where: string, back: () => void) {
  const hint = el('p', { class: 'note', id: 'pw-hint' }, `At least ${MIN_PASSWORD} characters`);
  const onInput = () => {
    const n = val('pw1').length;
    hint.textContent = n >= MIN_PASSWORD ? `✓ ${n} characters (at least ${MIN_PASSWORD})` : `${n} characters (at least ${MIN_PASSWORD})`;
    hint.classList.toggle('ok', n >= MIN_PASSWORD);
  };
  const m = lockMinutes();
  showFlow(
    flowHead(back, where),
    el('h2', { class: 'flow-title' }, 'Keep the wallet in this browser'),
    el('p', { class: 'lead' }, 'The words are saved here, locked with a password. Nobody can recover the password, but your paper always brings the wallet back.'),
    ...passwordBox('pw1', 'Password', onInput, 'new-password', 'pw-hint'),
    hint,
    ...passwordBox('pw2', 'Password again'),
    el('p', { class: 'note' }, `It locks itself after ${m} minute${m === 1 ? '' : 's'} without use. You can change that in Settings.`),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('button', {
      class: 'wide',
      onclick: async () => {
        if (val('pw1') !== val('pw2')) return fieldError('pw2', 'The passwords differ.');
        try {
          setError('Encrypting…');
          const v = await lock(s, val('pw1'));
          localStorage.setItem(STORE_KEY, JSON.stringify(v));
          localStorage.removeItem(PASSKEY_KEY); // a passkey set up for an earlier wallet here does not carry over
          markWordsChecked(); // the words were just written down and checked, or typed in full
          void askToKeep(); // Firefox asks the person: never wait for the answer
          await enter(s, true);
        } catch (e) {
          passwordError(e, 'pw1', 'Could not save the wallet in this browser.');
        }
      },
    }, 'Save and open'),
    el('button', { class: 'plain wide', onclick: () => enter(s, false) }, 'Don’t save: open only this time'),
  );
}

/**
 * Ask the browser not to delete the saved wallet when it needs space or after a while.
 * Asked once per page: Firefox shows the person a question and answers only when they do.
 */
let keepAsked: Promise<boolean> | null = null;
function askToKeep(): Promise<boolean> {
  keepAsked ??= (async () => {
    try {
      return (await navigator.storage?.persisted?.()) || ((await navigator.storage?.persist?.()) ?? false);
    } catch {
      return false;
    }
  })();
  return keepAsked;
}

/** A note on the main screen when the browser may still delete the saved wallet. */
function storageNote() {
  const p = el('p', { class: 'note', id: 'storage-note' });
  if (stored() !== null) {
    void askToKeep().then((kept) => {
      if (!kept) p.textContent = 'This browser may delete saved data after a while (Safari often does). ' +
        'Keep your 12 words on paper: they always restore the wallet. On iPhone, Add to Home Screen helps keep it.';
    });
  }
  return p;
}

// ---- opening: the checks the wallet passes before it shows anything ----

type StepState = 'wait' | 'run' | 'ok' | 'bad';

/**
 * The opening screen: the coin with one orbit per server, and the checks in order.
 * Each orbit lights when its server answers; when the blocks agree, the orbits line up.
 */
function openingScreen() {
  const row = (id: string, label: string) =>
    el('li', { id: `st-${id}`, 'data-s': 'wait' }, el('i', { class: 'mark', 'aria-hidden': 'true' }),
      el('span', { class: 't' }, label, el('small', { id: `st-${id}-s` }, '')));
  const host = (u: string) => new URL(u).hostname;
  showFlow(
    el('div', { class: 'hero opening', id: 'opening' },
      el('div', { class: 'glow', 'aria-hidden': 'true' }), el('div', { class: 'fins', 'aria-hidden': 'true' }),
      el('div', { class: 'orbit', 'aria-hidden': 'true' },
        ...NET.servers.map((_, i) => el('i', { class: `orb o${i}`, id: `orb${i}` })),
        el('div', { class: 'core' }, coinArt(true))),
      el('h2', { id: 'open-title', 'aria-live': 'polite' }, 'Opening your wallet')),
    el('ol', { class: 'checks', 'aria-live': 'polite' },
      row('keys', 'Unlock on this device'),
      ...NET.servers.map((u, i) => row(`srv${i}`, `Connect to ${host(u)}`)),
      row('chain', NET.servers.length > 1 ? 'Check the blocks: both servers must agree' : 'Check the blocks')),
    el('div', { id: 'open-end' }),
  );
  step('keys', 'ok', 'Done on this device');
}

/** Mark one check; no-op once the opening screen is gone. */
function step(id: string, state: StepState, sub?: string) {
  const li = document.getElementById(`st-${id}`);
  if (!li) return;
  li.setAttribute('data-s', state);
  if (sub !== undefined) document.getElementById(`st-${id}-s`)!.textContent = sub;
  const orb = /^srv(\d+)$/.exec(id) && document.getElementById(`orb${id.slice(3)}`);
  if (orb) orb.setAttribute('class', `orb o${id.slice(3)} ${state}`);
}

/** A check failed: the wallet stays closed, and says why. */
function openingStop(text: string, ...buttons: HTMLElement[]) {
  if (!document.getElementById('opening')) openingScreen();
  document.getElementById('opening')!.classList.add('stopped');
  document.getElementById('open-title')!.textContent = 'The wallet stays closed';
  document.getElementById('open-end')!.replaceChildren(
    el('p', { class: 'error center', role: 'alert' }, text),
    el('div', { class: 'row' }, ...buttons,
      el('button', { class: 'secondary', onclick: () => lockWallet() }, 'Lock')),
  );
}

const tryAgain = () => el('button', { onclick: () => { openingScreen(); void connect(); } }, 'Try again');
/** Opening with only one server was chosen for this session (sending stays off). */
let withOneServer = false;

/**
 * The first check of a session decides whether the wallet opens. True: open now.
 * Servers that disagree keep it closed; one missing server asks first.
 */
function openGate(w: WalletState): boolean {
  if (w.disagree) {
    step('chain', 'bad', 'The servers show different blocks');
    openingStop('The two servers show different blocks, so one of them is wrong. ' +
      'The wallet stays closed: nothing is shown or sent from blocks that do not check out. Your coins are safe on the chain. Try again later.',
    tryAgain());
    return false;
  }
  if (!w.compared && !withOneServer) {
    step('chain', 'bad', 'Only one server answered');
    openingStop('Only one server answered, so its blocks cannot be compared with the other. ' +
      'Try again, or open the wallet to look only: sending stays off until both servers agree.',
    tryAgain(),
    el('button', { class: 'secondary', onclick: () => { withOneServer = true; openingScreen(); void connect(); } }, 'Open without sending'));
    return false;
  }
  step('chain', 'ok', NET.servers.length > 1 && w.compared ? `Both agree · Block ${w.agreed}` : `Block ${w.tip}`);
  document.getElementById('opening')?.classList.replace('stopped', 'done');
  document.getElementById('opening')?.classList.add('done');
  document.getElementById('open-end')?.replaceChildren();
  const t = document.getElementById('open-title');
  if (t) t.textContent = 'Ready';
  return true;
}

/** Sending needs every server connected and no disagreement; the reason when it is off. */
function sendBlocked(): string {
  if (!wallet || isOffline()) return 'Sending needs a connection. Receiving works.';
  if (wallet.disagree) return 'Sending is off while the servers disagree. Receiving works.';
  const up = clients.filter((c) => !lost.has(c)).length;
  if (up < NET.servers.length || !wallet.compared) return 'Sending waits until both servers answer. Receiving works.';
  return '';
}

// ---- connected wallet ----

async function enter(s: Secret, saved: boolean) {
  secret = s;
  keys = new Keychain(NET, s.words, s.passphrase);
  isSaved = saved;
  loadBook();
  lastUse = 0;
  resetLockTimer();
  openingScreen();
  await connect();
}

async function connect() {
  for (const c of clients) c.close();
  subscribed.clear();
  const tries = NET.servers.map((u) => new ElectrumClient(u));
  const results = await Promise.allSettled(tries.map((c, i) => {
    step(`srv${i}`, 'run', 'Connecting…');
    return c.connect(NET.genesisHash).then(
      () => step(`srv${i}`, 'ok', 'Connected'),
      (e: unknown) => { step(`srv${i}`, 'bad', 'No answer'); throw e; });
  }));
  // A random server does the scan on each connect; the other checks it (see shuffled).
  clients = shuffled(tries.filter((_, i) => results[i]!.status === 'fulfilled'));
  lost.clear();
  if (clients.length === 0 && wallet && keys) {
    // Seen before in this session: keep the last figures and say they may be old.
    mainScreen(onMain ? tab : 'history');
    return;
  }
  if (clients.length === 0) {
    step('chain', 'bad', 'Nothing to check');
    openingStop('Could not reach the Nember servers. Check your internet connection and try again. Your coins are safe on the chain.', tryAgain());
    return;
  }
  for (const c of clients) {
    c.onNotify = (method) =>
      (method === 'blockchain.headers.subscribe' || method === 'blockchain.scripthash.subscribe') && soonRefresh();
    c.onClose = () => {
      if (!keys) return;
      lost.add(c);
      if (onMain) mainScreen(tab);
    };
  }
  await refresh(true);
}

let deeper = false;
/** A busy server also ends the connection, and then only a new one can search. */
async function searchDeeper() {
  if (deeper) return;
  deeper = true;
  try {
    if (lost.size > 0) await connect();
    if (wallet && clients.length > 0 && lost.size === 0) await refresh(true, true);
  } finally {
    deeper = false;
  }
}

/** Notifications come in bursts (a block, then each address): scan once, at most every few seconds. */
function soonRefresh() {
  if (notifyTimer) return;
  // A scan asks about every address, and the servers limit how much one visitor
  // may ask: a wallet with many addresses (a shop) is updated less often.
  const addresses = wallet ? wallet.nextReceive + wallet.nextChange : 0;
  const quiet = Math.min(10 * 60_000, addresses * 500) - (Date.now() - lastUpdate);
  notifyTimer = setTimeout(() => {
    notifyTimer = undefined;
    void refresh(false);
  }, Math.max(3000, quiet));
}

function showBanner(text: string, reconnect = false) {
  const b = document.getElementById('banner');
  if (!b) return;
  b.replaceChildren(el('span', {}, text), reconnect ? el('button', { class: 'secondary', onclick: connect }, 'Reconnect') : '');
}

/**
 * Scan again. With `redraw` the main screen is shown afterwards; without it
 * (a new block, a payment arriving) only the main screen's figures change,
 * and other screens (a payment being checked, the recovery words) stay as they are.
 */
async function refresh(redraw: boolean, deep = false) {
  if (!keys) return;
  if (refreshing && deep) return showBanner('An update is running. Try again in a moment.');
  if (refreshing) {
    again = true; // a notification came during a scan: scan once more afterwards
    againShow ||= redraw;
    return;
  }
  refreshing = true;
  const mine = session;
  if (!wallet) step('chain', 'run', 'Checking proof of work…');
  try {
    // Only blocks both servers agreed on are used as a starting point.
    const trusted = [agreedBlock, savedTrustedBlock()].filter((x): x is Checkpoint => !!x);
    const w = await scanWallet(NET, clients, keys, trusted, (done, total) => {
      if (total > 5000) showBanner(`Checking blocks: ${done} of ${total}…`);
      if (!wallet && total > 0) step('chain', 'run', `Checking blocks: ${done} of ${total}…`);
    }, NET.servers.length, {
      gap: deep ? DEEP_GAP : GAP_LIMIT,
      known: depth,
      seen: seenTxs,
      onAddresses: deep ? (n) => showBanner(`Searching deeper: ${n} addresses checked…`) : undefined,
    });
    if (!keys || mine !== session) return; // locked meanwhile
    const before = wallet;
    if (!before && !openGate(w)) return; // the wallet stays closed: nothing from this check is kept
    freshTx = new Set(before ? w.history.filter((h) => !before.history.some((b) => b.txid === h.txid)).map((h) => h.txid) : []);
    balanceUp = !!before && w.confirmed > before.confirmed;
    wallet = w;
    lastUpdate = Date.now();
    saveDepth(w);
    for (const h of w.history) if (h.height === 0 && !firstSeen.has(h.txid)) firstSeen.set(h.txid, Date.now());
    if (deep) {
      const more = before ? (w.nextReceive - before.nextReceive) + (w.nextChange - before.nextChange) : 0;
      redraw = true;
      setTimeout(() => showBanner(more > 0
        ? 'Found payments on addresses further on.'
        : 'Searched 1000 unused addresses further: nothing more was found.'), 0);
    }
    if (clients.length === NET.servers.length && w.warnings.length === 0 && w.agreed >= w.view.next.height) {
      agreedBlock = w.view.next;
      saveTrustedBlock(w.view.next);
    }
    if (!before) {
      // Let the orbits line up for a moment (no wait with reduced motion), then open.
      const pause = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1500;
      setTimeout(() => { if (keys && mine === session) mainScreen('history'); }, pause);
    } else if (redraw) mainScreen(onMain ? tab : 'history');
    else if (onMain) updateMain();
    // Hear about new payments at once: the address shown for receiving, and the next change address.
    for (const [chain, i] of [[0, w.nextReceive], [1, w.nextChange]] as const) {
      const sh = scriptHash(addressScript(NET, keys.address(chain, i)));
      if (subscribed.has(sh)) continue;
      subscribed.add(sh);
      void clients[0]?.request('blockchain.scripthash.subscribe', [sh]).catch(() => subscribed.delete(sh));
    }
  } catch (e) {
    if (keys && mine === session && !redraw && wallet) {
      // A background update failed: keep the screen, say it on the main screen.
      showBanner('Could not update from the servers. The figures may be out of date.', true);
    } else if (keys && mine === session && deep && wallet && (e instanceof RefusedError || e instanceof NoAnswerError)) {
      // The deeper search did not finish: the wallet stays open with what it had.
      showBanner('The search did not finish: the server is busy or did not answer. Wait a few minutes and try again.');
    } else if (keys && mine === session) {
      // Opening, or a redraw that failed: the wallet closes to the opening screen and says why.
      wallet = null;
      again = againShow = false; // no queued check behind the stopped screen: Try again starts one
      // A slow or lost server is not a lying one: say which it was.
      const [label, why] = e instanceof ScanLimitError
        ? ['Too many addresses', 'This wallet has used more addresses than this small wallet can check. Use Nember Core for it.']
        : e instanceof NoAnswerError
          ? ['No answer', 'A server did not answer in time, so the wallet stopped. ' +
            'Your coins are safe. Try again in a moment.']
          : e instanceof RefusedError
            ? ['Server busy', 'A server refused the request. It may be busy, or it got too many requests from your connection. ' +
              'Your coins are safe. Wait a few minutes and try again.']
          : ['Does not check out', 'The server sent data that does not check out, so the wallet stopped. ' +
            'Your coins are safe. Try again later, or use Nember Core.'];
      step('chain', 'bad', label);
      openingStop(why, tryAgain());
    }
  } finally {
    refreshing = false;
    if (again) {
      const r = againShow;
      again = againShow = false;
      void refresh(r);
    }
  }
}

function warningsBox() {
  return el('div', { id: 'warnings' }, ...wallet!.warnings.map((t) => el('p', { class: 'warning' }, t)));
}

/** An inline icon for a history row, drawn from DOM nodes. */
function icon(kind: 'in' | 'out' | 'mined'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ width: '20', height: '20', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const d = { in: 'M12 5v14M6 13l6 6 6-6', out: 'M12 19V5M6 11l6-6 6 6', mined: 'M6 20v-6M10 20V9M14 20v-8M18 20V6' }[kind];
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function balanceBox() {
  const w = wallet!;
  const [whole, frac] = formatAmount(w.confirmed).split('.');
  const col = (cls: string, k: string, v: bigint, sub: string) =>
    el('div', { class: cls }, el('p', { class: 'k' }, k), el('p', { class: 'v' }, `+${formatAmount(v)}`), el('p', { class: 's' }, sub));
  const left = w.immature > 0n ? Math.max(1, COINBASE_MATURITY - (w.agreed - oldestImmature(w))) : 0;
  return el('section', { class: 'balance', id: 'balance' },
    el('div', { class: 'glow', 'aria-hidden': 'true' }),
    el('div', { class: 'fins', 'aria-hidden': 'true' }),
    el('p', { class: 'label' }, isOffline() ? `Available · as of ${asOf()}` : 'Available · usable now'),
    el('p', { class: balanceUp ? 'amount up' : 'amount' }, whole!, frac ? el('span', { class: 'frac' }, `.${frac}`) : '', el('span', { class: 'unit' }, ' NEMB')),
    w.pending || w.immature
      ? el('div', { class: 'split' },
        w.pending > 0n && col('pending', 'Pending', w.pending, 'waiting for a block'),
        w.immature > 0n && col('mined', 'Mined', w.immature, `usable in about ${left} min`))
      : w.history.length === 0 && el('p', { class: 'ready' }, 'Your wallet is ready'),
  );
}

/** Height of the oldest mined coin that is not usable yet. */
function oldestImmature(w: WalletState): number {
  const h = w.coins.filter((c) => c.coinbase && c.height > 0 && w.agreed - c.height < COINBASE_MATURITY).map((c) => c.height);
  return h.length ? Math.min(...h) : w.agreed;
}

/** Are the servers connected, and do they agree. */
function serverState(w: WalletState, up: Set<string>) {
  const all = up.size === NET.servers.length;
  const agree = all && w.warnings.length === 0 && w.agreed >= w.tip;
  const state = up.size === 0 ? `Offline · ${asOf()}`
    : agree ? (NET.servers.length > 1 ? `Both agree · Block ${w.agreed}` : `Block ${w.tip}`)
      : all ? `Not in agreement · Block ${w.agreed}` : `${up.size} of ${NET.servers.length} servers · Block ${w.tip}`;
  return { state, agree };
}

/** One quiet line: is each server connected, and do they agree. Tapping it checks again. */
function serversLine() {
  const w = wallet!;
  const up = new Set(clients.filter((c) => !lost.has(c)).map((c) => c.url));
  const name = (u: string) => { const h = new URL(u).hostname; return /^[\d.]+$|^\[/.test(h) ? h : h.split('.')[0]!; };
  const { state, agree } = serverState(w, up);
  return el('button', { class: 'servers', id: 'servers', onclick: () => refresh(true),
    'aria-label': `Servers: ${NET.servers.map((u) => `${name(u)} ${up.has(u) ? 'connected' : 'not connected'}`).join(', ')}. ${state}. Check again.` },
    ...NET.servers.map((u) => el('span', { class: up.has(u) ? 'srv on' : 'srv' }, el('i', { class: 'dot' }), name(u))),
    el('span', { class: agree ? 'state' : 'state bad' }, state),
  );
}

function tabBox() {
  const make = { receive: receiveTab, send: sendTab, history: historyTab }[tab];
  if (tab === 'receive' || tab === 'send') return el('div', { id: 'tab' }, make());
  return el('section', { class: 'panel', id: 'tab' }, el('div', { class: 'head' }, el('h2', {}, 'History')), make());
}

/** Clock time of the last good update from the servers. */
const asOf = () => new Date(lastUpdate).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function connBox() {
  return el('div', { class: 'conn', role: 'status', id: 'conn' },
    el('div', {}, el('p', { class: 't' }, 'No connection to the servers'),
      el('p', { class: 's' }, 'Your coins are safe. The figures may be old.')),
    el('button', { class: 'secondary', onclick: connect }, 'Reconnect'));
}

function mainScreen(t: Tab = 'history') {
  if (!wallet || !keys) return;
  tab = t;
  const off = isOffline();
  const blocked = sendBlocked();
  if (tab === 'send' && blocked) tab = 'history';
  if (tab === 'receive' || tab === 'send') {
    // Receive and Send are screens of their own; background updates still reach them (see updateMain).
    show(
      screenHead(tab === 'receive' ? 'Receive NEMB' : 'Send NEMB', () => mainScreen('history')),
      el('div', { id: 'banner', class: 'banner', role: 'status' }),
      off && connBox(),
      tabBox(),
      serversLine(),
    );
    onMain = true;
    return;
  }
  show(
    el('div', { id: 'banner', class: 'banner', role: 'status' }),
    off && connBox(),
    warningsBox(),
    reminderBox(),
    balanceBox(),
    el('div', { class: 'actions' },
      el('button', { onclick: () => mainScreen('receive') }, 'Receive'),
      blocked
        ? el('button', { class: 'secondary', 'aria-disabled': 'true', 'aria-describedby': 'send-why', onclick: () => setNote('send-why') }, 'Send')
        : el('button', { class: 'secondary', onclick: () => mainScreen('send') }, 'Send'),
    ),
    blocked && el('p', { class: 'why', id: 'send-why' }, blocked),
    tabBox(),
    serversLine(),
  );
  document.body.classList.add('home');
  document.body.classList.toggle('offline', off);
  document.getElementById('tools')!.append(
    el('button', { class: 'plain', onclick: settingsScreen }, 'Settings'),
    el('button', { class: 'secondary', onclick: () => lockWallet() }, 'Lock'),
  );
  onMain = true;
}

/** A tap on a disabled button: draw attention to the reason next to it. */
function setNote(id: string) {
  const n = document.getElementById(id);
  n?.classList.remove('flash');
  void n?.offsetWidth;
  n?.classList.add('flash');
}

/** One row of a settings list: a button that opens a screen, or plain information. */
function setRow(label: string, sub: Child, onclick: (() => void) | null, cls = '') {
  const text = el('span', {}, label, sub && el('small', {}, sub));
  if (!onclick) return el('li', { class: `srow info ${cls}`.trim() }, text);
  return el('li', {}, el('button', { class: `srow ${cls}`.trim(), onclick }, text,
    cls === 'danger' ? null : el('span', { class: 'go' }, lineIcon(['M9 5l7 7-7 7'], 18))));
}
function setGroup(id: string, title: string, ...rows: Child[]) {
  return [el('h3', { class: 'set-h', id }, title), el('ul', { class: 'set-list', 'aria-labelledby': id }, ...rows)];
}
const hostOf = (u: string) => new URL(u).hostname;

/** When the paper was last checked, for a saved wallet that has a date. */
function checkedLine(): string {
  try {
    const t = Number(localStorage.getItem(CHECKED_KEY));
    if (t > 0 && t <= Date.now()) return `Last checked ${new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
  } catch {
    /* storage blocked */
  }
  return 'Type 3 of your words';
}

/** Lock time, words and backups, network, this browser. */
function settingsScreen() {
  if (!keys) return;
  const saved = isSaved;
  const w = wallet;
  const up = new Set(clients.filter((c) => !lost.has(c)).map((c) => c.url));
  const hosts = el('small', { class: 'mono' });
  NET.servers.forEach((u, i) => hosts.append(...(i ? [el('br'), hostOf(u)] : [hostOf(u)])));
  const state = w ? serverState(w, up) : { state: 'Connecting…', agree: false };
  show(
    screenHead('Settings', () => mainScreen(tab)),
    el('h3', { class: 'set-h', id: 's-lock' }, 'Lock'),
    lockChoice(),
    ...setGroup('s-words', 'Your words and backups',
      setRow('Show recovery words', 'Make sure nobody can see your screen', () => confirmOwner('Show recovery words', showWords)),
      setRow('Check my paper', saved ? checkedLine() : 'Type 3 of your words', () => checkWordsScreen(settingsScreen)),
      setRow('Download a backup file', '', () => confirmOwner('Download a backup file', backupScreen)),
      setRow('Sign a message', 'Prove that an address is yours', signScreen),
      setRow('Key for a shop', 'Lets a checkout make addresses for this wallet', () => confirmOwner('Key for a shop', shopKeyScreen, 'Type the wallet’s password first. The key shows all payments of this wallet.'))),
    ...setGroup('s-net', 'Network',
      el('li', { class: 'srow info' }, el('span', {}, NET.servers.length > 1 ? 'Servers' : 'Server', hosts),
        el('span', { class: state.agree ? 'right' : 'right bad' }, state.state)),
      setRow('Search deeper', 'For old payments that do not show up', deeperScreen)),
    ...setGroup('s-browser', 'This browser',
      saved && setRow('Change password', 'The wallet is saved here, locked with it', changePasswordScreen),
      saved && setRow('Passkey', passkeyLine(), passkeyScreen),
      saved ? setRow('Remove from this browser', 'The coins stay. Your paper brings them back.', forget, 'danger')
        : setRow('Not saved here', 'It opens only with your recovery words.', null)),
    storageNote(),
    // The page title carries the version; on phones the header hides it.
    el('p', { class: 'set-foot' }, document.title, ' · ',
      el('button', { class: 'link', onclick: protectScreen }, 'How it is protected')),
  );
}

/** The auto-lock delay as a row of choices. */
function lockChoice() {
  const now = lockMinutes();
  const pick = (m: LockMinutes, b: HTMLButtonElement) => {
    try {
      localStorage.setItem(LOCK_KEY, String(m));
    } catch {
      /* storage blocked: the default stays */
    }
    for (const o of b.parentElement!.children) o.setAttribute('aria-pressed', String(o === b));
    resetLockTimer();
  };
  const seg = el('div', { class: 'seg', role: 'group', 'aria-labelledby': 's-lock s-lock-l' },
    ...LOCK_CHOICES.map((m) => {
      const b = el('button', { type: 'button', 'aria-pressed': String(m === now), 'aria-label': `${m} minute${m === 1 ? '' : 's'}` }, String(m));
      b.addEventListener('click', () => pick(m, b));
      return b;
    }));
  return el('div', { class: 'lock-box' },
    el('div', { class: 'lock-row' }, el('span', { id: 's-lock-l' }, 'Lock by itself after'), seg),
    el('p', { class: 'note' }, 'Minutes without use.'));
}

/** The account xpub, for a checkout such as Bitcart. It can watch the wallet but never spend. */
function shopKeyScreen() {
  if (!keys) return;
  const xpub = keys.accountXpub();
  show(
    screenHead('Key for a shop', settingsScreen, 'Back to settings'),
    el('p', { class: 'lead' }, 'A checkout such as Bitcart uses this key to make a new address for every order. The coins arrive in this wallet.'),
    el('div', { id: 'banner', class: 'banner', role: 'status' }),
    el('code', { class: 'address', 'aria-label': 'Key for a shop' }, xpub),
    el('button', { class: 'wide', onclick: () => copyText(xpub, 'Key copied.') }, 'Copy the key'),
    el('p', { class: 'note' }, 'Use a separate wallet for the shop. The key cannot spend, but whoever has it can see all payments of this wallet.'),
    el('p', { class: 'note' }, 'Do not use Receive in the shop’s wallet: it can show an address that the shop gave to a customer.'),
    el('p', { class: 'note' }, 'Never give anyone a private key from this wallet, for example one exported from Nember Core. Together with the key above it opens the whole wallet.'),
    el('p', { class: 'note' }, 'Shop payments show up here after they are in a block, within about 10 minutes. ' +
      'If 20 or more orders in a row stay unpaid, use Search deeper in Settings to find later payments.'),
  );
  const h = document.querySelector<HTMLElement>('.screen-head h2');
  if (h) { h.tabIndex = -1; h.focus(); }
}

/** The deeper search asks about many more addresses, so it says so first. */
function deeperScreen() {
  show(
    screenHead('Search deeper', settingsScreen, 'Back to settings'),
    el('div', { id: 'banner', class: 'banner', role: 'status' }),
    el('p', { class: 'lead' }, 'The wallet stops looking after 20 unused addresses in a row, like most wallets. ' +
      'Nember Core keeps 1000 addresses ready, so a Core wallet can have payments further on.'),
    el('p', { class: 'note' }, 'The deeper search checks about 2000 more addresses (1000 for receiving, 1000 for change): it can take a minute or more and asks the servers about all of them.'),
    el('button', { class: 'wide', onclick: searchDeeper }, 'Search deeper'),
  );
}

/** What protects the wallet, in plain words with the technical names under them. */
function protectScreen() {
  const two = NET.servers.length > 1;
  const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
  const fact = (text: string, tech: string) => el('p', { class: 'p' }, text, tech && el('code', {}, tech));
  show(
    screenHead('How it is protected', settingsScreen, 'Back to settings'),
    el('h3', { class: 'set-h' }, 'On your device'),
    el('div', { class: 'box' },
      fact('Only you hold your keys. Lose your 12 recovery words and nobody can restore your coins. Nember Wallet never asks for them, except to restore a wallet.', ''),
      fact('Your words are locked with your password. Each guess at it costs about 128 MB of memory and a second or two, so trying millions is slow.',
        `scrypt (N 2^${Math.log2(KDF.N)}, r ${KDF.r}, p ${KDF.p}) · AES-GCM 256`),
      passkeyRecord() && fact(passkeyRecord()!.mode === 'both'
        ? 'A passkey is a second lock: opening needs it and the password. Its key comes from your device and never leaves it.'
        : 'A passkey can open the wallet instead of the password. Its key comes from your device and never leaves it.',
      'WebAuthn PRF · HKDF-SHA256 · AES-GCM 256'),
      fact('Keys are made and payments are signed inside this page. They do not leave it.',
        `BIP39 · m/44'/${NET.coinType}'/0' · same words as Nember Core`)),
    el('h3', { class: 'set-h' }, two ? 'What the two servers see' : 'What the server sees'),
    el('div', { class: 'box' },
      fact('Your public addresses, to find your coins, the payments you send, and your IP address. Never your words, keys or password.', ''),
      two && fact('The wallet asks both and only trusts blocks they agree on.', NET.servers.map(hostOf).join(' · '))),
    el('h3', { class: 'set-h' }, 'What this page cannot do'),
    el('div', { class: 'box' },
      fact('Load anything from anywhere else: no ads, trackers, cookies or outside code. Your browser enforces this.',
        `Content-Security-Policy${csp.includes('trusted-types') ? ' · Trusted Types' : ''}`)),
  );
}

function passkeyLine(): string {
  const rec = passkeyRecord();
  if (rec) return rec.mode === 'either' ? 'On: opens the wallet' : 'On: needed with the password';
  return passkeyPossible() ? 'Off · fingerprint, face or security key' : 'Not available here';
}

/** Turn a passkey lock on (two kinds) or off. Nothing goes to a server. */
function passkeyScreen() {
  if (!secret || !isSaved) return;
  const s = secret;
  const head = screenHead('Passkey', settingsScreen, 'Back to settings');
  const rec = passkeyRecord();
  if (!passkeyPossible() && !rec) {
    show(head,
      el('p', { class: 'lead' }, 'A passkey works only on the wallet’s web address, in a browser and device that support it.'),
      el('p', { class: 'note' }, 'Here your password keeps the wallet locked.'));
    return;
  }
  const done = (title: string, text: string) => show(
    screenHead(title, settingsScreen, 'Back to settings'),
    el('p', { class: 'lead' }, text),
    el('p', { class: 'note' }, 'If the passkey is ever lost, your 12 recovery words bring the wallet back.'),
    el('button', { class: 'wide', onclick: settingsScreen }, 'Back to settings'));
  /** The current password, checked against the saved wallet; the unwrapped vault when both were needed. */
  const checkPassword = async () => {
    const pv = await passwordVault();
    let old: Secret;
    try {
      old = await unlock(pv.vault, val('pw0'));
    } catch {
      throw new VaultError('The current password is wrong.');
    }
    if (old.words !== s.words || old.passphrase !== s.passphrase || old.network !== s.network) {
      throw new VaultError('The wallet saved in this browser is not the one that is open. Nothing was changed.');
    }
    return pv;
  };
  const go = el('button', { class: 'wide' }, rec ? 'Turn off the passkey' : 'Set up the passkey');
  const fail = (e: unknown) => passwordError(e, 'pw0', 'Something went wrong. Nothing was changed.');

  if (rec) {
    go.addEventListener('click', async () => {
      go.disabled = true;
      setError('Checking…');
      try {
        const pv = await checkPassword();
        if (rec.mode === 'both') localStorage.setItem(STORE_KEY, JSON.stringify(pv.vault));
        localStorage.removeItem(PASSKEY_KEY);
        done('Passkey turned off', 'The password alone opens the wallet again. The passkey "Nember Wallet" stays on your device; you can delete it in its settings.');
      } catch (e) {
        fail(e);
      } finally {
        go.disabled = false;
      }
    });
    show(head,
      el('p', { class: 'lead' }, rec.mode === 'either'
        ? 'A passkey opens this wallet. Your password still opens it too.'
        : 'Opening this wallet needs both your passkey and your password.'),
      ...passwordBox('pw0', 'Current password', undefined, 'current-password'),
      el('p', { id: 'err', class: 'error', role: 'alert' }),
      go);
    return;
  }

  let mode: PasskeyMode = 'either';
  const option = (m: PasskeyMode, title: string, text: string) => {
    const r = el('input', { type: 'radio', name: 'pk-mode', value: m, checked: m === mode });
    r.addEventListener('change', () => { mode = m; });
    return el('li', {}, el('label', { class: 'choice' }, r, el('span', {}, title, el('small', {}, text))));
  };
  go.addEventListener('click', async () => {
    go.disabled = true;
    setError('Checking the password…');
    try {
      const pv = await checkPassword();
      setError('Use your passkey…');
      const made = await createPasskey();
      const text = mode === 'either' ? JSON.stringify(s) : JSON.stringify(pv.vault);
      const sealed = await seal(made.key, mode, made.id, made.salt, text);
      // Never save a lock that has not opened once: ask the passkey again and open it.
      setError('Use your passkey once more to check it…');
      if (await unseal(await keyFor(sealed), sealed) !== text) throw new PasskeyError('The passkey check failed. Nothing was changed.');
      if (mode === 'either') localStorage.setItem(PASSKEY_KEY, JSON.stringify(sealed));
      else {
        localStorage.setItem(STORE_KEY, JSON.stringify(sealed));
        localStorage.removeItem(PASSKEY_KEY);
      }
      done('Passkey is on', mode === 'either'
        ? 'Next time, tap “Open with a passkey”. Your password still works too.'
        : 'Next time, type your password and then use your passkey. The password alone no longer opens the wallet here.');
    } catch (e) {
      fail(e);
    } finally {
      go.disabled = false;
    }
  });
  show(head,
    el('p', { class: 'lead' }, 'Your fingerprint, face, Windows Hello or a security key can lock the wallet too. ' +
      'The key is made by your device and stays on it: nothing is sent to a server.'),
    el('ul', { class: 'set-list choices', role: 'radiogroup', 'aria-label': 'Kind of lock' },
      option('either', 'Open with a passkey', 'Instead of typing the password. The password still works. Whoever can use your passkey on this device can open the wallet.'),
      option('both', 'Passkey and password', 'Both are needed to open the wallet here. The strongest choice.')),
    el('p', { class: 'note' }, 'If the passkey is ever lost, your 12 recovery words bring the wallet back.'),
    ...passwordBox('pw0', 'Current password', undefined, 'current-password'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    go);
}

/** A new password for the wallet saved in this browser. The words do not change. */
function changePasswordScreen() {
  if (!secret || !isSaved) return;
  const s = secret;
  const hint = el('p', { class: 'note', id: 'pw-hint' }, `At least ${MIN_PASSWORD} characters`);
  const onInput = () => {
    const n = val('pw1').length;
    hint.textContent = n >= MIN_PASSWORD ? `✓ ${n} characters (at least ${MIN_PASSWORD})` : `${n} characters (at least ${MIN_PASSWORD})`;
    hint.classList.toggle('ok', n >= MIN_PASSWORD);
  };
  const go = el('button', { class: 'wide' }, 'Change password');
  go.addEventListener('click', async () => {
    const pw1 = val('pw1');
    if (pw1.length < MIN_PASSWORD) return fieldError('pw1', `Use a new password of at least ${MIN_PASSWORD} characters.`);
    if (pw1 !== val('pw2')) return fieldError('pw2', 'The new passwords differ.');
    go.disabled = true;
    setError('Checking the current password…');
    try {
      let old: Secret;
      let pv: Awaited<ReturnType<typeof passwordVault>>;
      try {
        pv = await passwordVault();
      } catch (e) {
        return setError(e instanceof PasskeyError || e instanceof VaultError ? e.message : 'Could not open the saved wallet.');
      }
      try {
        old = await unlock(pv.vault, val('pw0'));
      } catch {
        return fieldError('pw0', 'The current password is wrong.');
      }
      // Another tab may have saved a different wallet here since this one was opened.
      if (old.words !== s.words || old.passphrase !== s.passphrase || old.network !== s.network) {
        return setError('The wallet saved in this browser is not the one that is open. Nothing was changed.');
      }
      setError('Encrypting…');
      const v = await lock(s, pw1);
      await unlock(v, pw1); // never save something the new password cannot open
      await savePasswordVault(v, pv.key, pv.rec);
      show(
        screenHead('Password changed', settingsScreen, 'Back to settings'),
        el('p', { class: 'lead' }, 'Use the new password the next time you open the wallet. The old one no longer opens it.'),
        el('p', { class: 'note' }, 'Backup files you made before keep the password they were made with.'),
        el('button', { class: 'wide', onclick: settingsScreen }, 'Back to settings'),
      );
    } catch (e) {
      setError(e instanceof VaultError ? e.message : 'Could not save the new password. The old one still works.');
    } finally {
      go.disabled = false;
    }
  });
  show(
    screenHead('Change password', settingsScreen, 'Back to settings'),
    el('p', { class: 'lead' }, 'Only the password that locks the wallet in this browser changes. The coins and your recovery words stay the same.'),
    ...passwordBox('pw0', 'Current password', undefined, 'current-password'),
    ...passwordBox('pw1', 'New password', onInput, 'new-password', 'pw-hint'),
    hint,
    ...passwordBox('pw2', 'New password again'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    go,
  );
}

/** New figures on the main screen, without touching what the user is typing. */
function updateMain() {
  // Sending was allowed and is not now (or the other way): draw the screen again.
  if (!!sendBlocked() !== !!document.getElementById('send-why') && tab !== 'receive') return mainScreen(tab);
  document.getElementById('warnings')?.replaceWith(warningsBox());
  document.getElementById('balance')?.replaceWith(balanceBox());
  document.getElementById('servers')?.replaceWith(serversLine());
  // Forms keep what is typed; Receive is redrawn only when a new address is due.
  const fresh = tab === 'history' ||
    (tab === 'receive' && document.getElementById('recv')?.textContent !== keys!.address(0, wallet!.nextReceive));
  if (fresh) document.getElementById('tab')?.replaceWith(tabBox());
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A QR code as SVG, dark on white so every phone camera reads it. Built from DOM nodes, no markup parsing. */
function qrCode(text: string): SVGSVGElement {
  // border: the 4-module quiet zone the QR standard asks for.
  const m = encodeQR(text, 'raw', { ecc: 'medium', border: 4 });
  const n = m.length;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code of the payment link');
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(n));
  bg.setAttribute('height', String(n));
  bg.setAttribute('fill', '#ffffff');
  let d = '';
  m.forEach((row, y) => row.forEach((on, x) => { if (on) d += `M${x} ${y}h1v1h-1z`; }));
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#14161a');
  svg.append(bg, path);
  return svg;
}

/** An address in groups of 4, easy to read out; copying it still gives the plain address. */
function grouped(address: string, attrs: Record<string, string> = {}) {
  return el('p', { class: 'addr', ...attrs }, ...(address.match(/.{1,4}/g) ?? []).map((g) => el('span', {}, g)));
}

/** The top of a screen of its own: back to the wallet, and its title. */
function screenHead(title: string, back: () => void, backLabel = 'Back to the wallet') {
  return el('div', { class: 'screen-head' },
    el('button', { class: 'back-btn', 'aria-label': backLabel, onclick: back }, '‹'),
    el('h2', {}, title));
}

function receiveTab() {
  const addr = keys!.address(0, wallet!.nextReceive);
  const link = el('code', { class: 'address small', id: 'recv-link' }, makePaymentUri({ address: addr }));
  const box = el('div', { class: 'qr-box' }, qrCode(link.textContent!));
  const amt = input('recv-amt', { inputmode: 'decimal', placeholder: 'any amount · NEMB' });
  const note = el('p', { class: 'error', role: 'alert' });
  amt.addEventListener('input', () => {
    let amount = 0n;
    note.textContent = '';
    if (amt.value.trim()) {
      try {
        amount = parseAmount(amt.value);
      } catch (e) {
        note.textContent = (e as Error).message;
        return;
      }
    }
    link.textContent = makePaymentUri({ address: addr, amount });
    box.replaceChildren(qrCode(link.textContent));
  });
  return el('div', { class: 'receive' },
    box,
    el('p', { class: 'k' }, 'Your address'),
    grouped(addr, { id: 'recv' }),
    el('p', { class: 'note' }, 'Groups of 4 make it easy to read out. Whoever pays you should check all of it, not only the start and the end.'),
    el('div', { class: 'row two' },
      el('button', { onclick: () => copy(addr) }, 'Copy address'),
      el('button', { class: 'secondary', onclick: () => copyText(link.textContent!, 'Payment link copied.') }, 'Copy payment link'),
    ),
    el('p', { id: 'copy-msg', class: 'note copy-msg', role: 'status' }),
    el('label', { for: 'recv-amt' }, 'Ask for an amount (optional)'),
    amt,
    note,
    el('details', {}, el('summary', {}, 'Show the payment link'), link),
    el('p', { class: 'note' }, 'A new address appears after each payment. Old addresses keep working.'),
  );
}

/** The label of a code or link is written by whoever made it: shown as such, never as the wallet's words. */
function labelNote(label?: string): string {
  return label ? ` Its label, written by whoever made the code (not checked): "${label}".` : '';
}

/** A scanned QR code: a nember: link or a bare address fills in the form, anything else is refused. */
function useScanned(text: string) {
  const to = document.getElementById('to') as HTMLInputElement | null;
  if (!to) return;
  try {
    const r = parsePaymentUri(NET, text);
    to.value = r.address;
    if (r.amount) (document.getElementById('amt') as HTMLInputElement).value = formatAmount(r.amount);
    to.dispatchEvent(new Event('input'));
    setError(`QR code read. Check the address before you pay.${labelNote(r.label)}`);
  } catch (e) {
    setError(`${(e as Error).message} Nothing was filled in.`);
  }
  to.focus();
}

/** "Scan QR code": the camera opens under the address field until a code is read or Stop is pressed. */
function scanBox() {
  if (!canScan()) return false;
  const video = el('video', { class: 'scan-video', muted: true, playsinline: '', 'aria-label': 'Camera view' }) as HTMLVideoElement;
  const status = el('p', { class: 'note', role: 'status' });
  const box = el('div', { class: 'scan', hidden: true }, video, status);
  let stop: (() => void) | undefined;
  /** A start that is still waiting for the camera; Stop before it ends cancels it. */
  let starting = false;
  let cancelled = false;
  const close = () => {
    if (starting) cancelled = true;
    stop?.();
    stop = undefined;
    box.hidden = true;
    btn.textContent = 'Scan QR code';
  };
  const btn = el('button', {
    class: 'secondary', type: 'button',
    onclick: async () => {
      if (stop || starting) return close();
      box.hidden = false;
      btn.textContent = 'Stop camera';
      status.textContent = 'Starting the camera…';
      starting = true;
      cancelled = false;
      try {
        const s = await startScan(video, (text) => { close(); useScanned(text); });
        starting = false;
        if (cancelled) return s(); // Stop was pressed while the camera started
        stop = s;
        status.textContent = 'Hold the QR code inside the camera view.';
      } catch (e) {
        starting = false;
        close();
        if (!cancelled) setError(cameraError(e));
      }
    },
  }, 'Scan QR code');
  return el('div', {}, el('p', {}, btn), box);
}

/** A pasted nember: link fills in the address and the amount. */
function readPastedLink() {
  const to = document.getElementById('to') as HTMLInputElement;
  if (!/^nember:/i.test(to.value.trim())) return;
  try {
    const r = parsePaymentUri(NET, to.value);
    to.value = r.address;
    if (r.amount) (document.getElementById('amt') as HTMLInputElement).value = formatAmount(r.amount);
    setError(`Payment link read. Check the address before you pay.${labelNote(r.label)}`);
  } catch (e) {
    setError((e as Error).message);
  }
}

/** What is typed in the payment form, kept while the wallet is open: "Change something" brings it back. */
let draft = { to: '', amt: '', all: false };

function sendTab() {
  const to = input('to', { value: draft.to });
  to.addEventListener('change', readPastedLink);
  const amt = input('amt', { inputmode: 'decimal', value: draft.amt, ...(wallet ? { 'aria-describedby': 'amt-note' } : {}) });
  const all = el('input', { type: 'checkbox', id: 'all', checked: draft.all });
  const keep = () => { draft = { to: to.value, amt: amt.value, all: all.checked }; };
  for (const x of [to, amt, all]) x.addEventListener('input', keep);
  all.addEventListener('change', keep);
  return el('div', { class: 'send' },
    el('label', { for: 'to' }, 'Pay to (Nember address or nember: link)'),
    to,
    scanBox(),
    book.contacts.length > 0 && (() => {
      const sel = el('select', { id: 'pick', 'aria-label': 'Saved addresses' },
        el('option', { value: '' }, 'Choose a saved address…'),
        ...book.contacts.map((c) => el('option', { value: c.address }, c.name)));
      sel.addEventListener('change', () => { to.value = sel.value; keep(); });
      return el('p', {}, sel);
    })(),
    el('label', { for: 'amt' }, 'Amount (NEMB)'),
    amt,
    wallet && el('p', { class: 'note', id: 'amt-note' }, `Available: ${formatAmount(wallet.confirmed)} NEMB. The network fee comes on top.`),
    el('label', { class: 'check' }, all, ' Send everything (fee is taken from the amount)'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('button', { class: 'wide', id: 'review-btn', onclick: prepareSend }, 'Review payment'),
    book.contacts.length > 0 && el('details', {},
      el('summary', {}, `Saved addresses (${book.contacts.length})`),
      el('ul', { class: 'list' }, ...book.contacts.map((c) =>
        el('li', { class: 'contact' },
          el('div', {}, el('p', { class: 't' }, c.name), grouped(c.address)),
          el('button', { class: 'link', onclick: () => { saveBook(removeContact(book, c.address)); mainScreen('send'); } }, 'Remove'),
        )))),
  );
}

function saveContactBox(address: string) {
  const name = input('contact-name', { maxlength: '60', placeholder: 'Name, for example Pool' });
  const msg = el('p', { role: 'status', class: 'note' }, 'Next time the wallet warns you if an address only looks like this one.');
  return el('div', { class: 'save-contact' },
    el('label', { for: 'contact-name' }, 'Save this address as'),
    el('div', { class: 'inline' }, name, el('button', {
      class: 'secondary',
      onclick: () => {
        try {
          saveBook(addContact(book, name.value, address));
          msg.className = 'ok';
          msg.textContent = isSaved ? 'Saved.' : 'Saved until you close or lock the wallet.';
        } catch (e) {
          msg.className = 'error';
          msg.textContent = (e as Error).message;
        }
      },
    }, 'Save')),
    msg,
  );
}

function checkNote(c: Check) {
  switch (c.kind) {
    case 'contact': return el('p', { class: 'ok' }, `Saved address: "${c.name}".`);
    case 'paid': return el('p', { class: 'ok' }, 'You have paid this address before from this wallet.');
    case 'own': return el('p', { class: 'note' }, 'This is one of your own addresses: the coins come back to this wallet.');
    case 'new': return el('p', { class: 'callout' }, 'First payment to this address. Check all of it with the person who gave it to you, not only the first and last letters.');
    case 'lookalike': return el('div', { class: 'warning', role: 'alert' },
      el('p', {}, el('strong', {}, 'Careful: this address only looks like ' +
        (c.own ? 'one of your own addresses' : c.name ? `your saved address "${c.name}"` : 'an address you paid before') + '.')),
      el('p', {}, 'Scammers send tiny payments from look-alike addresses, hoping you copy theirs. Known address:'),
      el('code', { class: 'address' }, c.like),
      el('p', {}, 'This payment goes to the different address above.'),
    );
  }
}

async function prepareSend() {
  if (!wallet || !keys) return;
  readPastedLink();
  const blocked = sendBlocked();
  if (blocked) return setError(blocked);
  const to = val('to').trim();
  const all = (document.getElementById('all') as HTMLInputElement).checked;
  if (!isAddress(NET, to)) return fieldError('to', 'This is not a Nember address. Nember addresses start with N.');
  let amount = 0n;
  try {
    if (!all) amount = parseAmount(val('amt'));
  } catch (e) {
    return fieldError('amt', (e as Error).message);
  }
  setError('Preparing…');
  try {
    const server = clients[0]!;
    const [coins, rate] = await Promise.all([spendable(NET, server, keys, wallet), feeRate(NET, server)]);
    const signed = buildPayment(NET, coins, {
      to, amount, sendAll: all, feePerByte: rate, changeAddress: keys.address(1, wallet.nextChange),
    });
    reviewScreen(to, signed);
  } catch (e) {
    setError(e instanceof PaymentError ? e.message : 'Could not prepare the payment.');
  }
}

/** A big amount with a small unit, as on the main screen. */
function bigAmount(v: bigint) {
  const [whole, frac] = formatAmount(v).split('.');
  return el('p', { class: 'big' }, whole!, frac ? el('span', { class: 'frac' }, `.${frac}`) : '', el('span', { class: 'unit' }, ' NEMB'));
}

function reviewScreen(to: string, s: Signed) {
  const row = (k: string, v: string, cls = '') => el('tr', { class: cls }, el('th', {}, k), el('td', {}, v));
  const check = checkAddress(book, (a) => findOwn(a) !== null, ownAddresses(), to);
  const risky = check.kind === 'lookalike';
  const confirm = el('input', { type: 'checkbox', id: 'sure' });
  confirm.addEventListener('change', () => { (document.getElementById('send-now') as HTMLButtonElement).disabled = !confirm.checked; });
  const back = () => mainScreen('send');
  show(
    screenHead('Check the payment', back, 'Back to the payment form'),
    el('div', { class: 'hero' }, el('p', { class: 'k' }, 'You send'), bigAmount(s.amount)),
    el('p', { class: 'k' }, 'To'),
    grouped(to),
    checkNote(check),
    el('table', { class: 'review' },
      row('Amount', `${formatAmount(s.amount)} NEMB`),
      row('Network fee', `${formatAmount(s.fee)} NEMB`),
      row('Total', `${formatAmount(s.amount + s.fee)} NEMB`, 'total'),
    ),
    s.leftOut.coins > 0 && el('p', { class: 'note' },
      `Not included: ${formatAmount(s.leftOut.value)} NEMB in ${s.leftOut.coins} coin(s). ` +
      'Coins worth less than their fee stay in the wallet; above 600 coins, send everything again after this payment.'),
    risky && el('label', { class: 'check' }, confirm, ' I checked every character with the person I am paying: this is the right address.'),
    el('p', { class: 'why' }, 'A payment cannot be cancelled once it is sent.'),
    el('button', {
      id: 'send-now',
      class: 'wide',
      disabled: risky,
      onclick: async (e) => {
        if (risky && !confirm.checked) return;
        if (sendBlocked()) {
          show(errorBox(`Nothing was sent. ${sendBlocked()}`),
            el('div', { class: 'row' }, el('button', { onclick: () => refresh(true) }, 'Back to the wallet')));
          return;
        }
        (e.target as HTMLButtonElement).disabled = true;
        try {
          await broadcast(clients[0]!, s.hex, s.txid);
          for (const c of clients.slice(1)) void broadcast(c, s.hex, s.txid).catch(() => {});
          saveBook(rememberPaid(book, to));
          draft = { to: '', amt: '', all: false };
          sentScreen(to, s, check.kind !== 'contact' && check.kind !== 'own');
        } catch (err) {
          show(errorBox(err instanceof RefusedError
              ? 'The server did not accept the payment. Nothing was sent.'
              : 'No clear answer came from the server, so the payment may or may not have been sent. ' +
                'Do not send it again yet: look at History in a minute.'),
            el('div', { class: 'row' }, el('button', { onclick: () => refresh(true) }, 'Back to the wallet')));
        }
      },
    }, 'Send now'),
    el('button', { class: 'plain wide', onclick: back }, 'Change something'),
  );
}

function sentScreen(to: string, s: Signed, offerSave: boolean) {
  const tick = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ width: '34', height: '34', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) tick.setAttribute(k, v);
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5');
  p.setAttribute('pathLength', '1');
  tick.append(p);
  show(
    el('div', { class: 'hero sent' },
      el('div', { class: 'glow', 'aria-hidden': 'true' }), el('div', { class: 'fins', 'aria-hidden': 'true' }),
      // A green coin that turns in and lands; the tick draws itself on it (CSS only, still without motion).
      el('div', { class: 'tick3d', 'aria-hidden': 'true' }, el('span', { class: 'disc' }, tick), el('span', { class: 'ring' })),
      el('h2', {}, 'Sent'),
      bigAmount(s.amount)),
    el('p', { class: 'k' }, 'To'),
    grouped(to),
    el('p', { class: 'note' }, 'It shows in History as Waiting. A new block comes about every minute, and after 6 the payment is final.'),
    el('div', { class: 'txid' },
      el('div', {}, el('p', { class: 'k' }, 'Transaction id'), el('code', { class: 'address' }, s.txid)),
      el('button', { class: 'plain', onclick: () => copyText(s.txid, 'Transaction id copied.') }, 'Copy')),
    el('div', { id: 'banner', class: 'banner', role: 'status' }),
    offerSave && saveContactBox(to),
    el('button', { class: 'wide', onclick: () => refresh(true) }, 'Back to the wallet'),
  );
}

/** Where an address of this wallet sits (receive or change, index), or null. */
function findOwn(address: string): { chain: 0 | 1; index: number } | null {
  const w = wallet!;
  for (const chain of [0, 1] as const) {
    const end = (chain === 0 ? w.nextReceive : w.nextChange) + GAP_LIMIT;
    for (let index = 0; index < end; index++) if (keys!.address(chain, index) === address) return { chain, index };
  }
  return null;
}

/** Sign with one of this wallet's addresses, or check someone's signed message; a screen of Settings. */
function signScreen() {
  if (!wallet || !keys) return;
  const out = el('code', { class: 'address', id: 'sig' });
  const result = el('p', { id: 'verify-result', role: 'status' });
  show(
    screenHead('Sign a message', settingsScreen, 'Back to settings'),
    el('div', { id: 'banner', class: 'banner', role: 'status' }),
    el('p', { class: 'lead' }, 'Proves that an address is yours, for example to an exchange or a pool. ' +
      'Signing never moves coins. Read the message first: never sign text you do not understand.'),
    el('label', { for: 'sign-addr' }, 'Your address'),
    input('sign-addr', { value: keys!.address(0, wallet!.nextReceive) }),
    el('label', { for: 'sign-msg' }, 'Message'),
    el('textarea', { id: 'sign-msg', rows: '3', autocomplete: 'off', spellcheck: 'false' }),
    el('div', { class: 'row' },
      el('button', {
        onclick: () => {
          out.textContent = '';
          const addr = val('sign-addr').trim();
          const own = isAddress(NET, addr) ? findOwn(addr) : null;
          if (!own) return setError('This address is not one of this wallet\'s addresses.');
          try {
            out.textContent = signMessage(keys!, own.chain, own.index, val('sign-msg'));
            setError('');
          } catch (e) {
            setError((e as Error).message);
          }
        },
      }, 'Sign'),
      el('button', { class: 'secondary', onclick: () => out.textContent && copyText(out.textContent, 'Signature copied.') }, 'Copy signature'),
    ),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    el('label', {}, 'Signature'),
    out,
    el('h3', {}, 'Check a signed message'),
    el('label', { for: 'ver-addr' }, 'Address'),
    input('ver-addr'),
    el('label', { for: 'ver-msg' }, 'Message (exactly as signed)'),
    el('textarea', { id: 'ver-msg', rows: '3', autocomplete: 'off', spellcheck: 'false' }),
    el('label', { for: 'ver-sig' }, 'Signature'),
    input('ver-sig'),
    el('div', { class: 'row' },
      el('button', {
        onclick: () => {
          const ok = verifyMessage(NET, val('ver-addr').trim(), val('ver-sig'), val('ver-msg'));
          result.className = ok ? 'ok' : 'error';
          result.textContent = ok
            ? 'Valid: this address signed exactly this message.'
            : 'Not valid: wrong address, signature or message (one changed letter or space is enough).';
        },
      }, 'Check'),
    ),
    result,
    el('p', { class: 'note' }, 'Works with Nember Core (signmessage / verifymessage).'),
  );
}

function deeperBox() {
  return el('details', {},
    el('summary', {}, 'Missing a payment?'),
    el('p', { class: 'note' }, 'The wallet stops looking after 20 unused addresses in a row, like most wallets. ' +
      'Nember Core keeps 1000 addresses ready, so a Core wallet can have payments further on. ' +
      'The deeper search checks about 2000 more addresses (1000 for receiving, 1000 for change): it can take a minute or more and asks the server about all of them.'),
    el('div', { class: 'row' }, el('button', { class: 'secondary', onclick: searchDeeper }, 'Search deeper')),
  );
}

function canSpeedUp(txid: string): boolean {
  const w = wallet!;
  const seen = firstSeen.get(txid);
  return seen !== undefined && Date.now() - seen >= SPEED_UP_AFTER &&
    w.history.some((h) => h.txid === txid && h.height === 0) && w.coins.some((c) => c.txid === txid && c.height === 0);
}

async function speedUpScreen(txid: string) {
  if (!wallet || !keys) return;
  if (sendBlocked()) return setError(sendBlocked());
  show(el('h2', {}, 'Speed up a waiting payment'), el('p', { id: 'err', class: 'error', role: 'alert' }, 'Preparing…'));
  try {
    const server = clients[0]!;
    const [parent, rate] = await Promise.all([waitingParent(server, keys, wallet, txid), feeRate(NET, server)]);
    const parentRate = parent.fee / BigInt(parent.size);
    const min = NET.minFeePerByte;
    let target = [parentRate * 2n, rate * 2n, min * 3n].reduce((a, b) => (a > b ? a : b));
    if (target > min * 20n) target = min * 20n;
    const s = buildSpeedUp(NET, parent, target, keys.address(1, wallet.nextChange));
    const row = (k: string, v: string) => el('tr', {}, el('th', {}, k), el('td', {}, v));
    show(
      el('h2', {}, 'Speed up a waiting payment'),
      el('p', {}, 'Nember does not replace payments. Instead the wallet sends the coins this payment gave you back to ' +
        'your own address, with a higher fee: miners take both payments together.'),
      el('table', { class: 'review' },
        row('Waiting payment', short(txid)),
        row('Extra fee', `${formatAmount(s.fee)} NEMB`),
        row('Back to your own address', `${formatAmount(s.amount)} NEMB`),
        row('Fee rate of both together', `${formatAmount(s.packageRate * 1000n)} NEMB per 1000 bytes`),
      ),
      el('p', { class: 'note' }, 'Nothing leaves your wallet except the extra fee. If the first payment gets into a block anyway, this one still just moves your own coins.'),
      el('div', { class: 'row' },
        el('button', {
          onclick: async (e) => {
            if (sendBlocked()) {
              show(errorBox(`Nothing was sent. ${sendBlocked()}`),
                el('div', { class: 'row' }, el('button', { onclick: () => refresh(true) }, 'Back to the wallet')));
              return;
            }
            (e.target as HTMLButtonElement).disabled = true;
            try {
              await broadcast(clients[0]!, s.hex, s.txid);
              for (const c of clients.slice(1)) void broadcast(c, s.hex, s.txid).catch(() => {});
              show(el('h2', {}, 'Sent'), el('p', {}, 'The speed-up payment is on its way. Transaction id:'),
                el('code', { class: 'address' }, s.txid),
                el('div', { class: 'row' }, el('button', { onclick: () => refresh(true) }, 'Back to the wallet')));
            } catch (err) {
              show(errorBox(err instanceof RefusedError
                  ? 'The server did not accept it. Nothing was sent.'
                  : 'No clear answer came from the server. Look at History in a minute before trying again.'),
                el('div', { class: 'row' }, el('button', { onclick: () => refresh(true) }, 'Back to the wallet')));
            }
          },
        }, 'Speed up now'),
        el('button', { class: 'secondary', onclick: () => mainScreen('history') }, 'Cancel'),
      ),
    );
  } catch (e) {
    show(errorBox(e instanceof PaymentError ? e.message : 'Could not prepare the speed-up. Nothing was sent.'),
      el('div', { class: 'row' }, el('button', { onclick: () => mainScreen('history') }, 'Back')));
  }
}

/** History rows shown before "Show more": a busy miner's wallet has hundreds. */
const HISTORY_PAGE = 20;
let historyShown = HISTORY_PAGE;

/**
 * A small bar for a payment or mined reward that is not final yet; null once it is.
 * Decor only (the words beside it say the same). The width goes through the CSSOM,
 * as the page's CSP has no inline style attributes.
 */
function progressBar(done: number, of: number): HTMLElement | null {
  if (done >= of) return null;
  const fill = el('i');
  fill.style.width = `${Math.max(0, Math.round((done / of) * 100))}%`;
  return el('span', { class: 'bar', 'aria-hidden': 'true' }, fill);
}

function historyTab() {
  const w = wallet!;
  if (w.history.length === 0) {
    return el('div', { class: 'empty' },
      el('p', { class: 't' }, 'No payments yet'),
      el('p', {}, 'Tap Receive and share your address. A payment shows here within seconds and is confirmed in about a minute.'),
      deeperBox());
  }
  const mined = new Set(w.coins.filter((c) => c.coinbase).map((c) => c.txid));
  const speedUp = (txid: string) => !sendBlocked() && canSpeedUp(txid);
  const rows = w.history.slice(0, historyShown);
  const more = w.history.length - rows.length;
  const list = el('ul', { class: 'txs' },
    ...rows.map((h) => {
      const kind = mined.has(h.txid) ? 'mined' : h.delta < 0n ? 'out' : 'in';
      // Count only blocks both servers agree on, as the balance does: a block
      // only one server shows could be made up by that server.
      const conf = h.height > 0 && h.height <= w.agreed ? w.agreed - h.height + 1 : 0;
      const sub = h.height === 0 ? 'Waiting for a block'
        : conf === 0 ? 'In a block, waiting for both servers'
        : kind === 'mined' && conf < COINBASE_MATURITY ? `${conf} of ${COINBASE_MATURITY} blocks`
          : conf < 6 ? `${conf} of 6 confirmations` : `Block ${h.height}`;
      return el('li', { class: freshTx.has(h.txid) ? `${kind} fresh` : kind, 'data-txid': h.txid, title: h.txid },
        el('span', { class: 'ico' }, icon(kind)),
        el('div', { class: 'what' },
          el('p', { class: 't' }, { in: 'Received', out: 'Sent', mined: 'Mined' }[kind]),
          el('p', { class: 's' }, sub, progressBar(h.height === 0 || conf === 0 ? 0 : conf, kind === 'mined' ? COINBASE_MATURITY : 6),
            speedUp(h.txid) && ' · ', speedUp(h.txid) && el('button', { class: 'link', onclick: () => speedUpScreen(h.txid) }, 'Speed up'))),
        el('span', { class: 'amt' }, `${h.delta > 0n ? '+' : ''}${formatAmount(h.delta)}`));
    }));
  if (more <= 0) return list;
  const btn = el('button', { class: 'secondary wide', onclick: () => {
    historyShown += HISTORY_PAGE;
    // Keep the place: the first new row gets the focus, so the reader goes on from there.
    const first = rows.length;
    mainScreen('history');
    const li = document.querySelectorAll<HTMLElement>('.txs li')[first];
    if (li) { li.tabIndex = -1; li.focus(); }
  } }, `Show more (${more} older)`);
  return el('div', {}, list, el('p', { class: 'more' }, btn));
}

/**
 * The words and backup files give away the whole wallet, so a wallet saved here
 * asks for its password (or its passkey, when that opens it) again first: someone
 * at an unlocked screen cannot take them in a few clicks.
 */
function confirmOwner(title: string, then: () => void,
  why = 'Type the wallet’s password first. Whoever sees your words or gets a backup file can take the coins.') {
  if (!secret) return;
  const s = secret;
  if (!isSaved) return then(); // not saved here: the words were just typed in
  const same = (o: Secret) => o.words === s.words && o.passphrase === s.passphrase && o.network === s.network;
  // The check takes a moment: nothing opens if this screen was left or the wallet locked meanwhile.
  const pass = (o: Secret) => {
    if (secret !== s || !go.isConnected) return;
    if (same(o)) then();
    else setError('The wallet saved in this browser is not the one that is open.');
  };
  const fail = (e: unknown) => passwordError(e, 'pw0', 'Could not check it. Try again.');
  const rec = passkeyRecord();
  const go = el('button', { class: 'wide' }, 'Continue');
  go.addEventListener('click', async () => {
    go.disabled = true;
    setError(rec?.mode === 'both' ? 'Use your passkey…' : 'Checking…');
    try {
      const { vault } = await passwordVault();
      setError('Checking…');
      let o: Secret;
      try {
        o = await unlock(vault, val('pw0'));
      } catch {
        throw new VaultError('The password is wrong.');
      }
      pass(o);
    } catch (e) {
      fail(e);
    } finally {
      go.disabled = false;
    }
  });
  const byPasskey = rec?.mode === 'either' && el('button', {
    class: 'secondary wide',
    onclick: async () => {
      setError('Use your passkey…');
      try {
        pass(asSecret(await unseal(await keyFor(rec), rec)));
      } catch (e) {
        fail(e);
      }
    },
  }, 'Use the passkey instead');
  show(
    screenHead(title, settingsScreen, 'Back to settings'),
    el('p', { class: 'lead' }, why),
    ...passwordBox('pw0', 'Password', undefined, 'current-password'),
    el('p', { id: 'err', class: 'error', role: 'alert' }),
    go,
    byPasskey,
  );
  document.getElementById('pw0')?.focus();
}

function showWords() {
  if (!secret) return;
  const s = secret;
  show(
    el('h2', {}, 'Recovery words'),
    el('p', { class: 'note' }, 'Make sure nobody can see your screen.'),
    el('ol', { class: 'words' }, ...s.words.split(' ').map((w) => el('li', {}, w))),
    s.passphrase && el('p', {}, 'This wallet also uses an extra passphrase.'),
    el('div', { class: 'row' }, el('button', { onclick: () => mainScreen(tab) }, 'Hide')),
  );
}

function forget() {
  show(
    screenHead('Remove the wallet from this browser?', settingsScreen, 'Back to settings'),
    el('p', { class: 'lead' }, 'The coins stay on the network. You can only reach them again with your 12 recovery words. ' +
      'Make sure you have them written down.'),
    passkeyRecord() && el('p', { class: 'note' }, 'The passkey "Nember Wallet" stays on your device; you can delete it in its settings.'),
    el('button', { class: 'wide danger', onclick: () => { localStorage.removeItem(STORE_KEY); localStorage.removeItem(PASSKEY_KEY); localStorage.removeItem(BOOK_KEY); localStorage.removeItem(DEPTH_KEY); localStorage.removeItem(CHECKED_KEY); localStorage.removeItem(CHAIN_KEY); localStorage.removeItem(LOCK_KEY); localStorage.removeItem(UNDERSTOOD_KEY); book = emptyBook(); lockWallet('The wallet was removed from this browser.'); } }, 'Remove'),
    el('button', { class: 'wide secondary', onclick: settingsScreen }, 'Cancel'),
  );
}

/** How to copy by hand: a phone has no Ctrl+C. */
const copyByHand = () => matchMedia('(pointer: coarse)').matches
  ? 'hold your finger on it and choose Copy.'
  : 'press Ctrl+C (Cmd+C on a Mac).';
/** Say how copying went next to the copy buttons when the screen has a place for it, else at the top. */
let copyTimer: ReturnType<typeof setTimeout> | undefined;
function copyNote(text: string) {
  const n = document.getElementById('copy-msg');
  if (!n) return showBanner(text);
  n.textContent = text;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { if (n.textContent === text) n.textContent = ''; }, 6000);
}

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    copyNote(done);
  } catch {
    copyNote(`Copying is blocked here: select the text and ${copyByHand()}`);
  }
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    copyNote('Address copied.');
  } catch {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('recv')!);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    copyNote(`Copying is blocked here: the address is selected, ${copyByHand()}`);
  }
}

document.getElementById('net')!.textContent =
  (__SERVERS__ ? 'DEVELOPMENT BUILD (local servers) ' : '') + (NET.name === 'mainnet' ? '' : 'TESTNET: test coins only');
startScreen();
