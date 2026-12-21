// Create a wallet, receive, send, lock, reopen and restore: the whole path a user takes.
import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/** "Before you start" comes once per browser before a wallet is made or restored. */
async function understand(page: Page) {
  if (!(await page.getByRole('heading', { name: 'Before you start' }).isVisible())) return;
  await page.getByLabel('I understand. Keeping my words safe is up to me.').check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

const CLI = process.env.NEMBER_TN_CLI?.split(' ');
const MINE = process.env.NEMBER_TN_MINE?.split(' ');
test.skip(!CLI || !MINE || !process.env.NEMBER_TN_WS, 'private test network not configured (see e2e/README.md)');

const PAGE = pathToFileURL(resolve('dist-dev/nember-wallet-dev-testnet.html')).href;
const PASSWORD = 'e2e-test-password';

function cli(...args: string[]): string {
  const [cmd, ...rest] = CLI!;
  return execFileSync(cmd!, [...rest, ...args], { encoding: 'utf8' }).trim();
}
function mine(blocks: number) {
  const target = Number(cli('getblockcount')) + blocks;
  const [cmd, ...rest] = MINE!;
  execFileSync(cmd!, [...rest, String(target)], { encoding: 'utf8', timeout: 10 * 60_000 });
  return target;
}
const favils = (nemb: string) => BigInt(Math.round(Number(nemb) * 1e8));
/** The block number the page shows (the miner may overshoot the target by a block). */
async function shownBlock(page: Page): Promise<number> {
  return Number(/Block (\d+)/.exec(await page.locator('#servers').innerText())?.[1] ?? -1);
}
async function balance(page: Page): Promise<string> {
  return (await page.locator('.balance .amount').innerText()).replace(/\s*NEMB$/, '').trim();
}

test('create, receive, send, lock, reopen, restore', async ({ page, browser }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  // Create a new wallet and pass the word check.
  await page.goto(PAGE);
  await expect(page.locator('#net')).toContainText('TESTNET');
  await page.getByRole('button', { name: 'Create a new wallet' }).click();
  await understand(page);
  await page.getByRole('button', { name: 'I have paper and a pen' }).click();
  const words = await page.locator('ol.words .w').allInnerTexts();
  await page.getByRole('button', { name: 'Next: words 7 to 12' }).click();
  words.push(...(await page.locator('ol.words .w').allInnerTexts()));
  expect(words).toHaveLength(12);
  await page.getByRole('button', { name: 'Next: check your paper' }).click();
  for (const input of await page.locator('input[id^="w"]').all()) {
    const i = Number((await input.getAttribute('id'))!.slice(1));
    await input.fill(words[i]!);
  }
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.locator('#pw1').fill(PASSWORD);
  await page.locator('#pw2').fill(PASSWORD);
  await page.getByRole('button', { name: 'Save and open' }).click();
  await expect(page.locator('.balance .amount')).toBeVisible();
  expect(await balance(page)).toBe('0');

  // Receive 0.1 NEMB from the node: first shown as waiting, then confirmed.
  await page.getByRole('button', { name: 'Receive', exact: true }).click();
  const addr = (await page.locator('#recv').innerText()).trim();
  expect(addr).toMatch(/^T/);
  const inTxid = cli('sendtoaddress', addr, '0.1');
  await page.getByRole('button', { name: 'Back to the wallet' }).click();
  await expect(page.locator('.balance .pending')).toContainText('+0.1');
  mine(1);
  await expect.poll(() => balance(page), { timeout: 60_000 }).toBe('0.1');
  await page.getByRole('button', { name: 'Receive', exact: true }).click();
  await expect(page.locator('#recv')).not.toHaveText(addr); // a fresh address after use
  await page.getByRole('button', { name: 'Back to the wallet' }).click();

  // Send 0.04 NEMB back to the node.
  const back = cli('getnewaddress');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('#to').fill(back);
  await page.locator('#amt').fill('0.04');
  // A new block updates the balance but leaves the half-filled form alone.
  const h = mine(1);
  await expect.poll(() => shownBlock(page), { timeout: 60_000 }).toBeGreaterThanOrEqual(h);
  await expect(page.locator('#to')).toHaveValue(back);
  await expect(page.locator('#amt')).toHaveValue('0.04');
  await page.getByRole('button', { name: 'Review payment' }).click();
  const review = page.locator('table.review');
  await expect(page.locator('.addr').first()).toHaveText(back);
  await expect(review).toContainText('0.04 NEMB');
  const fee = (await review.locator('tr', { hasText: 'Network fee' }).locator('td').innerText()).replace(' NEMB', '');
  await page.getByRole('button', { name: 'Send now' }).click();
  await expect(page.getByRole('heading', { name: 'Sent' })).toBeVisible();
  const outTxid = (await page.locator('code.address').innerText()).trim();

  // The node has it; after a block it is confirmed and pays exactly what the page said.
  expect(cli('getrawmempool')).toContain(outTxid);
  const h2 = mine(1);
  // The block notification must not replace the Sent screen.
  await expect(page.locator('#balance')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Sent' })).toBeVisible();
  const tx = JSON.parse(cli('getrawtransaction', outTxid, '1'));
  expect(tx.confirmations).toBeGreaterThanOrEqual(1);
  const paid = tx.vout.find((o: any) => o.scriptPubKey.addresses?.[0] === back);
  expect(favils(String(paid.value))).toBe(4_000_000n);
  const left = 10_000_000n - 4_000_000n - favils(fee);
  expect(favils(String(tx.vout.reduce((t: number, o: any) => t + o.value, 0)))).toBe(10_000_000n - favils(fee));

  await page.getByRole('button', { name: 'Back to the wallet' }).click();
  await expect.poll(() => shownBlock(page), { timeout: 60_000 }).toBeGreaterThanOrEqual(h2);
  await expect.poll(async () => favils(await balance(page)), { timeout: 60_000 }).toBe(left);
  // History is the main screen's default panel.
  await expect(page.locator('.txs li')).toHaveCount(2);
  await expect(page.locator('.txs')).toContainText('+0.1');
  expect(await page.locator('.txs li').evaluateAll((c) => c.map((x) => x.getAttribute('data-txid')))).toEqual(
    expect.arrayContaining([inTxid, outTxid]),
  );

  // Lock, wrong password, right password.
  await page.getByRole('button', { name: 'Lock', exact: true }).click();
  await page.locator('#pw').fill(PASSWORD + 'x');
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('#err')).toContainText('Wrong password');
  await page.locator('#pw').fill(PASSWORD);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(async () => favils(await balance(page))).toBe(left);

  // The words alone restore the same wallet in a fresh browser.
  const other = await (await browser.newContext()).newPage();
  await other.goto(PAGE);
  await other.getByRole('button', { name: 'Restore from recovery words' }).click();
  await understand(other);
  await other.locator('#rw0').fill(words.join(' ')); // pasting all words into the first box fills the rest
  await expect(other.locator('#rw11')).toHaveValue(words[11]!);
  await other.getByRole('button', { name: 'Restore the wallet' }).click();
  await other.getByRole('button', { name: /open only this time/ }).click();
  await expect.poll(async () => favils(await balance(other))).toBe(left);

  expect(errors).toEqual([]);
});
