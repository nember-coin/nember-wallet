// The passkey lock in a real browser, with Chromium's virtual authenticator (PRF on).
// Serves dist-web on localhost (a passkey needs a web address); the wallet is a new
// empty one, made for this test only. Needs the public Nember servers to reach Settings.
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const ROOT = resolve('dist-web');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const PW = 'passkey-test-password';
const PW2 = 'passkey-test-password-2';
let server: Server;
let url = '';

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const path = join(ROOT, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(/\/$/, '/index.html'));
    if (!path.startsWith(ROOT)) return res.writeHead(403).end();
    try {
      const body = await readFile(path);
      res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://localhost:${(server.address() as { port: number }).port}/`;
});
test.afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

async function authenticator(page: Page, prf: boolean): Promise<{ cdp: CDPSession; id: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: prf,
  } });
  return { cdp, id: authenticatorId };
}

const btn = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** "Before you start" comes once per browser before a wallet is made or restored. */
async function understand(page: Page) {
  if (!(await page.getByRole('heading', { name: 'Before you start' }).isVisible())) return;
  await page.getByLabel('I understand. Keeping my words safe is up to me.').check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

/** Restore a fresh empty wallet, save it with PW and wait for the main screen. */
async function newWallet(page: Page) {
  await page.goto(url);
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  const words = generateMnemonic(wordlist).split(' ');
  for (const [i, w] of words.entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await page.locator('#pw1').fill(PW);
  await page.locator('#pw2').fill(PW);
  await btn(page, 'Save and open').click();
  await expect(btn(page, 'Settings')).toBeVisible({ timeout: 60_000 });
}
async function toPasskey(page: Page) {
  await btn(page, 'Settings').click();
  await page.getByRole('button', { name: /^Passkey/ }).click();
}
async function lock(page: Page) {
  await expect(btn(page, 'Lock')).toBeVisible({ timeout: 60_000 });
  await btn(page, 'Lock').click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
}
const opening = (page: Page) => expect(page.locator('#opening')).toBeVisible({ timeout: 30_000 });

test('a passkey opens the wallet, or is needed with the password, and turns off', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await authenticator(page, true);
  await newWallet(page);

  // 1. "Open with a passkey": the password still works too.
  await toPasskey(page);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Set up the passkey').click();
  await expect(page.getByRole('heading', { name: 'Passkey is on' })).toBeVisible();
  await btn(page, 'Back to settings').last().click();
  await expect(page.getByRole('button', { name: /On: opens the wallet/ })).toBeVisible();
  await btn(page, 'Back to the wallet').click();
  await lock(page);
  await btn(page, 'Open with a passkey').click();
  await opening(page);
  await lock(page);
  await page.locator('#pw').fill(PW);
  await btn(page, 'Open').click();
  await opening(page);

  // 2. Turn it off (needs the password), then "Passkey and password".
  await expect(btn(page, 'Settings')).toBeVisible({ timeout: 60_000 });
  await toPasskey(page);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Turn off the passkey').click();
  await expect(page.getByRole('heading', { name: 'Passkey turned off' })).toBeVisible();
  await btn(page, 'Back to settings').last().click();
  await page.getByRole('button', { name: /^Passkey/ }).click();
  await page.getByLabel(/Passkey and password/).check();
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Set up the passkey').click();
  await expect(page.getByRole('heading', { name: 'Passkey is on' })).toBeVisible();
  const saved = await page.evaluate(() => localStorage.getItem('nember-wallet:mainnet'));
  expect(JSON.parse(saved!).kdf).toBe('passkey'); // the password-only copy is gone
  await btn(page, 'Back to settings').last().click();
  await btn(page, 'Back to the wallet').click();

  // 3. Both: a wrong password after the passkey fails; the right one opens.
  await lock(page);
  await expect(btn(page, 'Open with a passkey')).toHaveCount(0);
  await expect(page.getByText('Opening asks for your passkey too.')).toBeVisible();
  await page.locator('#pw').fill('wrong-password-123');
  await btn(page, 'Open').click();
  await expect(page.locator('#err')).toHaveText(/Wrong password/);
  await page.locator('#pw').fill(PW);
  await btn(page, 'Open').click();
  await opening(page);

  // 4. Change the password while both are needed: the new one (with the passkey) opens.
  await expect(btn(page, 'Settings')).toBeVisible({ timeout: 60_000 });
  await btn(page, 'Settings').click();
  await page.getByRole('button', { name: /^Change password The wallet/ }).click();
  await page.locator('#pw0').fill(PW);
  await page.locator('#pw1').fill(PW2);
  await page.locator('#pw2').fill(PW2);
  await btn(page, 'Change password').click();
  await expect(page.getByRole('heading', { name: 'Password changed' })).toBeVisible();
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('nember-wallet:mainnet')))!).kdf).toBe('passkey');
  await btn(page, 'Back to settings').last().click();
  await btn(page, 'Back to the wallet').click();
  await lock(page);
  await page.locator('#pw').fill(PW2);
  await btn(page, 'Open').click();
  await opening(page);

  // 5. Remove: the passkey entry goes too.
  await expect(btn(page, 'Settings')).toBeVisible({ timeout: 60_000 });
  await btn(page, 'Settings').click();
  await page.getByRole('button', { name: /^Remove from this browser/ }).click();
  await btn(page, 'Remove').click();
  const left = await page.evaluate(() => Object.keys(localStorage).filter((k) => !k.endsWith(':trusted-block') && !k.endsWith(':auto-lock')));
  expect(left).toEqual([]);
  expect(errors).toEqual([]);
});

test('without PRF the passkey is refused and nothing changes', async ({ page }) => {
  test.setTimeout(120_000);
  await authenticator(page, false);
  await newWallet(page);
  const before = await page.evaluate(() => localStorage.getItem('nember-wallet:mainnet'));
  await toPasskey(page);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Set up the passkey').click();
  await expect(page.locator('#err')).toHaveText(/cannot open the wallet with a passkey/);
  expect(await page.evaluate(() => localStorage.getItem('nember-wallet:mainnet'))).toBe(before);
  expect(await page.evaluate(() => localStorage.getItem('nember-wallet:mainnet:passkey'))).toBeNull();
});

test('another passkey does not open a wallet that needs both', async ({ page }) => {
  test.setTimeout(120_000);
  const a = await authenticator(page, true);
  await newWallet(page);
  await toPasskey(page);
  await page.getByLabel(/Passkey and password/).check();
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Set up the passkey').click();
  await expect(page.getByRole('heading', { name: 'Passkey is on' })).toBeVisible();
  await btn(page, 'Back to settings').last().click();
  await btn(page, 'Back to the wallet').click();
  await lock(page);
  // The device that held the passkey is gone; a new one has no such passkey.
  await a.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: a.id });
  await authenticator(page, true);
  await page.locator('#pw').fill(PW);
  await btn(page, 'Open').click();
  await expect(page.locator('#err')).toHaveText(/passkey/i, { timeout: 30_000 });
  await expect(page.locator('#opening')).toHaveCount(0);
});

test('the words and a backup file ask for the password or passkey first', async ({ page }) => {
  test.setTimeout(120_000);
  await authenticator(page, true);
  await newWallet(page);
  await btn(page, 'Settings').click();
  await page.getByRole('button', { name: /^Show recovery words/ }).click();
  await expect(page.locator('ol.words')).toHaveCount(0);
  await page.locator('#pw0').fill('wrong-password-123');
  await btn(page, 'Continue').click();
  await expect(page.locator('#err')).toHaveText(/password is wrong/);
  await expect(page.locator('ol.words')).toHaveCount(0);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('ol.words li')).toHaveCount(12);
  await btn(page, 'Hide').click();

  // With "Open with a passkey" on, the passkey works here too.
  await toPasskey(page);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Set up the passkey').click();
  await expect(page.getByRole('heading', { name: 'Passkey is on' })).toBeVisible();
  await btn(page, 'Back to settings').last().click();
  await page.getByRole('button', { name: /^Download a backup file/ }).click();
  await expect(page.locator('#pw1')).toHaveCount(0);
  await btn(page, 'Use the passkey instead').click();
  await expect(page.getByRole('heading', { name: 'Download a backup file' })).toBeVisible();
  await expect(page.locator('#pw1')).toBeVisible();

  // The key for a shop asks in the same way.
  await page.getByRole('button', { name: 'Back to settings' }).first().click();
  await page.getByRole('button', { name: /^Key for a shop/ }).click();
  await expect(page.locator('code.address')).toHaveCount(0);
  await btn(page, 'Use the passkey instead').click();
  await expect(page.locator('code.address')).toHaveText(/^xpub/);
});
