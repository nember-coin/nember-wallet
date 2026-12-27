// Things that go wrong, and a wallet used for a shop, in every browser engine
// against pretend servers (mock.ts). Nothing here talks to the network.
import { expect, test, type Page } from '@playwright/test';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { Keychain } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { Servers } from './mock.ts';

const PW = 'browser-test-password';
const btn = (page: Page, name: string | RegExp) =>
  page.getByRole('button', typeof name === 'string' ? { name, exact: true } : { name });

async function restore(page: Page, words: string, save = true) {
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  if (await page.getByRole('heading', { name: 'Before you start' }).isVisible()) {
    await page.getByLabel('I understand. Keeping my words safe is up to me.').check();
    await btn(page, 'Continue').click();
  }
  for (const [i, w] of words.split(' ').entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  if (!save) return btn(page, 'Don’t save: open only this time').click();
  await page.locator('#pw1').fill(PW);
  await page.locator('#pw2').fill(PW);
  await btn(page, 'Save and open').click();
}
const ready = (page: Page) => expect(btn(page, 'Settings')).toBeVisible({ timeout: 60_000 });
const closed = (page: Page) => expect(page.getByRole('heading', { name: 'The wallet stays closed' })).toBeVisible({ timeout: 60_000 });
async function shopKey(page: Page) {
  await btn(page, 'Settings').click();
  await btn(page, /^Key for a shop/).click();
}

let servers: Servers;
let words: string;
let kc: Keychain;
test.beforeEach(async ({ page }) => {
  servers = new Servers();
  words = generateMnemonic(wordlist);
  kc = new Keychain(MAINNET, words);
  await servers.attach(page);
});

for (const method of ['blockchain.block.headers', 'blockchain.scripthash.get_history']) {
  test(`a busy server (${method.split('.').at(-1)}) is not called a lying one, and Try again works`, async ({ page }) => {
    servers.fault = (m) => (m === method ? 'limit' : undefined);
    await restore(page, words);
    await closed(page);
    await expect(page.getByText(/A server refused the request/)).toBeVisible();
    await expect(page.getByText(/does not check out/)).toHaveCount(0);
    servers.fault = () => undefined;
    await btn(page, 'Try again').click();
    await ready(page);
  });
}

test('a second server that connects but does not say its block: no opening as agreed, no sending', async ({ page }) => {
  // Which server is asked to scan is random, so refuse only the comparison.
  let asked = 0;
  servers.fault = (m) => (m === 'blockchain.headers.subscribe' && ++asked % 2 === 0 ? 'refuse' : undefined);
  await restore(page, words);
  await closed(page);
  await expect(page.getByText(/Both agree/)).toHaveCount(0);
  asked = 0;
  await btn(page, 'Open without sending').click();
  await ready(page);
  await expect(page.locator('#send-why')).toHaveText(/both servers/);
});

test('shop payments: 19 unpaid orders in a row are fine, after 20 the deeper search finds the next', async ({ page }) => {
  servers.pay(kc.address(0, 19));
  servers.pay(kc.address(0, 40)); // 20 unused between: not found by the normal search
  await restore(page, words);
  await ready(page);
  await expect(page.locator('.txs li')).toHaveCount(1);

  await btn(page, 'Settings').click();
  await btn(page, /^Search deeper/).click();
  // The server gives up halfway: the wallet stays open and says so.
  servers.fault = (m) => (m === 'blockchain.scripthash.get_history' ? 'refuse' : undefined);
  await btn(page, 'Search deeper').click();
  await expect(page.locator('#banner')).toHaveText(/did not finish/);
  servers.fault = () => undefined;
  await btn(page, 'Search deeper').click();
  await expect(page.locator('.txs li')).toHaveCount(2, { timeout: 60_000 });
  await expect(page.locator('#banner')).toHaveText(/Found payments on addresses further on/);
});

test('a shop payment to an address further on shows up with the next block', async ({ page }) => {
  await restore(page, words);
  await ready(page);
  servers.pay(kc.address(0, 3));
  servers.newBlock();
  await expect(page.locator('.txs li')).toHaveCount(1, { timeout: 30_000 });
  const before = servers.calls.filter((c) => c === 'blockchain.transaction.get').length;
  expect(before).toBe(1);
});

test('deeper search after the server ended the connection: the next try connects again', async ({ page }) => {
  servers.pay(kc.address(0, 0));
  servers.pay(kc.address(0, 40));
  await restore(page, words);
  await ready(page);
  await btn(page, 'Settings').click();
  await btn(page, /^Search deeper/).click();
  servers.fault = (m) => (m === 'blockchain.scripthash.get_history' ? 'limit' : undefined);
  await btn(page, 'Search deeper').click();
  await expect(page.locator('#banner')).toHaveText(/did not finish/);
  servers.fault = () => undefined;
  await btn(page, 'Search deeper').click();
  await expect(page.locator('#banner')).toHaveText(/Found payments on addresses further on/, { timeout: 60_000 });
  await expect(page.locator('.txs li')).toHaveCount(2);
});

test('locked while an update was waiting: after opening again new payments still show up', async ({ page }) => {
  for (let i = 0; i < 20; i++) servers.pay(kc.address(0, i)); // 20 addresses: the update waits 10 seconds
  await restore(page, words);
  await ready(page);
  servers.newBlock();
  await page.waitForTimeout(500);
  await btn(page, 'Lock').click();
  await page.locator('input[type=password]').first().fill(PW);
  await page.keyboard.press('Enter');
  await ready(page);
  await expect(page.locator('#balance .pending .v')).toHaveText(/^\+20(\.0+)?$/);
  servers.pay(kc.address(0, 20));
  servers.tip--;
  servers.newBlock();
  await expect(page.locator('#balance .pending .v')).toHaveText(/^\+21(\.0+)?$/, { timeout: 40_000 });
});

test('key for a shop: password, warnings, narrow screen, copy, focus', async ({ page }) => {
  await restore(page, words);
  await ready(page);
  await shopKey(page);
  await expect(page.getByText(/recovery words or gets/)).toHaveCount(0);
  await page.locator('#pw0').fill('wrong-password-123');
  await btn(page, 'Continue').click();
  await expect(page.getByText(/The password is wrong/)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('code.address')).toHaveCount(0);
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('code.address')).toHaveText(kc.accountXpub(), { timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Key for a shop' })).toBeFocused();
  await expect(page.getByText(/Never give anyone a private key/)).toBeVisible();
  expect(await page.content()).not.toContain('xprv');
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await btn(page, 'Copy the key').click();
  await expect(page.locator('#banner')).not.toBeEmpty();
  await btn(page, 'Back to settings').click();
  await expect(page.locator('code.address')).toHaveCount(0);
});

test('key for a shop: leaving during the check opens nothing', async ({ page }) => {
  await restore(page, words);
  await ready(page);
  await shopKey(page);
  await page.locator('#pw0').fill(PW);
  await page.evaluate(() => {
    const by = (t: string) => [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === t)!;
    by('Continue').click();
    by('Back to settings').click();
  });
  await page.waitForTimeout(5000);
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.locator('code.address')).toHaveCount(0);
});

test('key for a shop: the wallet was removed in another tab', async ({ page }) => {
  await restore(page, words);
  await ready(page);
  await shopKey(page);
  await page.evaluate(() => localStorage.clear());
  await page.locator('#pw0').fill(PW);
  await btn(page, 'Continue').click();
  await expect(page.locator('#err')).toHaveText(/no longer saved in this browser/);
  await expect(page.locator('code.address')).toHaveCount(0);
});

test('key for a shop: a wallet that is not saved, and it goes away when the wallet locks', async ({ page }) => {
  await page.clock.install();
  await restore(page, words, false);
  await page.clock.runFor(3000);
  await ready(page);
  await shopKey(page);
  await expect(page.locator('code.address')).toHaveText(kc.accountXpub());
  await page.clock.fastForward(6 * 60_000);
  await expect(page.locator('code.address')).toHaveCount(0);
  expect(await page.content()).not.toContain(kc.accountXpub());
});
