// The web build in every browser engine (Chromium, Firefox, WebKit, iPhone WebKit),
// served with the real _headers (playwright.config.ts). Uses the public Nember
// servers; every wallet here is new and empty, made for the test only.
// No Content-Security-Policy violation and no page error is allowed.
import { expect, test, type Page } from '@playwright/test';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { readFile } from 'node:fs/promises';
import { Keychain } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { cacheHeaders } from './header-cache.ts';

const PW = 'browser-test-password';
const PW2 = 'browser-test-password-2';
const BACKUP_PW = 'browser-test-backup-password';

const btn = (page: Page, name: string | RegExp) =>
  page.getByRole('button', typeof name === 'string' ? { name, exact: true } : { name });

/** "Before you start" comes once per browser before a wallet is made or restored. */
async function understand(page: Page) {
  if (!(await page.getByRole('heading', { name: 'Before you start' }).isVisible())) return;
  await page.getByLabel('I understand. Keeping my words safe is up to me.').check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}
const ready = (page: Page) => expect(btn(page, 'Settings')).toBeVisible({ timeout: 90_000 });

test.beforeEach(async ({ page }) => {
  // The first test talks to the servers directly in every engine; the others reuse block headers.
  if (!test.info().title.startsWith('create a wallet')) await cacheHeaders(page);
  await page.addInitScript(() => {
    const w = window as unknown as { cspViolations: string[] };
    w.cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => w.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  (page as unknown as { errors: string[] }).errors = errors;
});
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);
  expect((page as unknown as { errors: string[] }).errors).toEqual([]);
});

async function save(page: Page, pw = PW) {
  await page.locator('#pw1').fill(pw);
  await page.locator('#pw2').fill(pw);
  await btn(page, 'Save and open').click();
}
async function lock(page: Page) {
  await btn(page, 'Lock').first().click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
}
async function open(page: Page, pw: string) {
  await page.locator('#pw').fill(pw);
  await btn(page, 'Open').click();
}

test('create a wallet, check the paper, lock and open again', async ({ page }) => {
  await page.goto('/');
  await btn(page, 'Create a new wallet').click();
  // Before you start: Continue does nothing until the box is ticked, then it is not asked again.
  await expect(page.getByRole('heading', { name: 'Before you start' })).toBeVisible();
  await expect(btn(page, 'Continue')).toBeDisabled(); // aria-disabled until the box is ticked
  await understand(page);
  await btn(page, 'Back').click();
  await btn(page, 'Create a new wallet').click();
  await btn(page, 'I have paper and a pen').click();
  const words = await page.locator('ol.words .w').allInnerTexts();
  await btn(page, 'Next: words 7 to 12').click();
  words.push(...(await page.locator('ol.words .w').allInnerTexts()));
  expect(words).toHaveLength(12);
  await btn(page, 'Next: check your paper').click();
  for (const input of await page.locator('input[id^="w"]').all()) {
    const i = Number((await input.getAttribute('id'))!.slice(1));
    await input.fill(words[i]!);
  }
  await btn(page, 'Continue').click();
  await save(page);
  await ready(page);
  expect(await page.evaluate(() => Object.values(localStorage).join(' '))).not.toContain(words[0]!); // only encrypted

  await lock(page);
  await open(page, 'wrong-password-123');
  await expect(page.locator('#err')).toHaveText(/Wrong password/);
  await open(page, PW);
  await expect(page.locator('#opening')).toBeVisible();
  await ready(page);
});

test('restore, show the words, change the password, backup file and back', async ({ page }) => {
  const words = generateMnemonic(wordlist).split(' ');
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of words.entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await save(page);
  await ready(page);

  // The words need the password again.
  await btn(page, 'Settings').click();
  await btn(page, /^Show recovery words/).click();
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('ol.words li')).toHaveText(words);
  await btn(page, 'Hide').click();

  // A new password: the old one stops working.
  await btn(page, 'Settings').click();
  await btn(page, /^Change password The wallet/).click();
  await page.locator('#pw0').fill(PW);
  await page.locator('#pw1').fill(PW2);
  await page.locator('#pw2').fill(PW2);
  await btn(page, 'Change password').click();
  await expect(page.getByRole('heading', { name: 'Password changed' })).toBeVisible();

  // A backup file.
  await btn(page, 'Back to settings').last().click();
  await btn(page, /^Download a backup file/).click();
  await page.locator('#pw0').fill(PW2);
  await btn(page, 'Continue').click();
  await page.locator('#pw1').fill(BACKUP_PW);
  await page.locator('#pw2').fill(BACKUP_PW);
  const [download] = await Promise.all([page.waitForEvent('download'), btn(page, 'Make the file').click()]);
  const file = await download.path();
  const text = await readFile(file, 'utf8');
  expect(JSON.parse(text).app).toBe('nember-wallet');
  // Any two words in a row (a single word can be a JSON key, such as "kind").
  for (let i = 0; i + 1 < words.length; i++) expect(text).not.toContain(`${words[i]} ${words[i + 1]}`);
  await btn(page, 'Back to the wallet').click();

  await lock(page);
  await open(page, PW);
  await expect(page.locator('#err')).toHaveText(/Wrong password/);
  await open(page, PW2);
  await ready(page);

  // Remove it, then bring it back from the file.
  await btn(page, 'Settings').click();
  await btn(page, /^Remove from this browser/).click();
  await btn(page, 'Remove').click();
  await btn(page, 'Restore from a backup file').click();
  await understand(page);
  await page.locator('input[type=file]').setInputFiles(file);
  await page.locator('#pw').fill(BACKUP_PW);
  await btn(page, 'Open the backup').click();
  await save(page);
  await ready(page);
  await btn(page, 'Settings').click();
  await btn(page, /^Show recovery words/).click();
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('ol.words li')).toHaveText(words);
});

test('key for a shop: asks for the password, shows a public key of this wallet', async ({ page }) => {
  const words = generateMnemonic(wordlist);
  const xpub = new Keychain(MAINNET, words).accountXpub();
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of words.split(' ').entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await save(page);
  await ready(page);

  await btn(page, 'Settings').click();
  await btn(page, /^Key for a shop/).click();
  await page.locator('#pw0').fill('wrong-password-123');
  await btn(page, 'Continue').click();
  await expect(page.getByText(/The password is wrong/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(xpub)).toHaveCount(0);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('code.address')).toHaveText(xpub);
  expect(xpub).toMatch(/^xpub/);
  expect(await page.content()).not.toContain('xprv');
  // The long key must not make the page wider than the screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await btn(page, 'Copy the key').click();
  await expect(page.locator('#banner')).not.toBeEmpty();
  await btn(page, 'Back to settings').first().click();
  await expect(btn(page, /^Key for a shop/)).toBeVisible();
  await expect(page.getByText(xpub)).toHaveCount(0);
});

test('a wallet opened only for now is not mixed with the saved one', async ({ page }) => {
  const saved = generateMnemonic(wordlist).split(' ');
  const other = generateMnemonic(wordlist).split(' ');
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of saved.entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await save(page);
  await ready(page);
  await lock(page);
  const before = await page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));

  // Another wallet, not saved: this browser's saved wallet must not be offered for it.
  await btn(page, 'Restore from your 12 words').click();
  await understand(page);
  for (const [i, w] of other.entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await btn(page, 'Don’t save: open only this time').click();
  await ready(page);
  await btn(page, 'Settings').click();
  await expect(page.getByText('Not saved here')).toBeVisible();
  await expect(btn(page, /^Remove from this browser/)).toHaveCount(0);
  await btn(page, /^Show recovery words/).click(); // its words were just typed: no other wallet's password
  await expect(page.locator('ol.words li')).toHaveText(other);
  await btn(page, 'Hide').click();
  await btn(page, 'Lock').first().click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()))).toBe(before);
});

test('one server down: the wallet stays closed, or opens without sending', async ({ page }) => {
  await page.routeWebSocket(/electrum2\./, (ws) => ws.close());
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of generateMnemonic(wordlist).split(' ').entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await save(page);
  await expect(page.getByRole('heading', { name: 'The wallet stays closed' })).toBeVisible({ timeout: 90_000 });
  await btn(page, 'Open without sending').click();
  await ready(page);
  await expect(page.locator('#send-why')).toBeVisible();
});

test('a lying server: HTML in its answers stops the wallet and never reaches the page', async ({ page }) => {
  const HTML = '<img src=x id=pwned onerror="document.title=\'pwned\'">';
  // Both real servers, with their answers changed on the way: the server name
  // (checked, never shown) and the address history (must stop the wallet).
  await page.routeWebSocket(/wss:\/\/electrum2?\.nember\.org/, (ws) => {
    const server = ws.connectToServer();
    const asked = new Map<number, string>();
    ws.onMessage((m) => {
      for (const r of [JSON.parse(String(m))].flat()) asked.set(r.id, r.method);
      server.send(m);
    });
    server.onMessage((m) => {
      const r = JSON.parse(String(m));
      const method = asked.get(r.id);
      if (method === 'server.version') r.result = [HTML, '1.6'];
      if (method === 'blockchain.scripthash.get_history') r.result = [{ tx_hash: HTML, height: 1 }];
      ws.send(JSON.stringify(r));
    });
  });
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of generateMnemonic(wordlist).split(' ').entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await save(page);
  await expect(page.getByRole('heading', { name: 'The wallet stays closed' })).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/The server sent data that does not check out/)).toBeVisible();
  await expect(btn(page, 'Settings')).toHaveCount(0);
  expect(await page.locator('#pwned, img[src="x"]').count()).toBe(0);
  expect(await page.title()).not.toBe('pwned');
  expect(await page.content()).not.toContain('onerror');
});
