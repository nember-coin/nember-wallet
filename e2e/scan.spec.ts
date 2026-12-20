// The "Scan QR code" button on the Send screen, with a fake camera that shows a
// nember: payment link as a QR code. Chromium only: it is the engine that can
// replace the camera with a video file. Uses the public Nember servers; the
// wallet is new and empty, made for the test only.
import { expect, test, type Page } from '@playwright/test';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { encodeQR } from 'qr';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LINK = 'nember:NV2W65e4NtfqsoqU5XAVhkmuJV6nndX2w8?amount=1.5&label=Test';

/** A still YUV4MPEG2 video (what Chromium's fake camera reads) of `text` as a QR code. */
function qrVideo(text: string): string {
  const W = 640, H = 480, FRAMES = 10;
  const grid = encodeQR(text, 'raw');
  const n = grid.length + 8; // quiet zone of 4 modules on each side
  const s = Math.floor(400 / n);
  const x0 = Math.floor((W - n * s) / 2), y0 = Math.floor((H - n * s) / 2);
  const y = Buffer.alloc(W * H, 235);
  for (let r = 0; r < grid.length; r++)
    for (let c = 0; c < grid.length; c++)
      if (grid[r]![c])
        for (let dy = 0; dy < s; dy++)
          y.fill(16, (y0 + (r + 4) * s + dy) * W + x0 + (c + 4) * s, (y0 + (r + 4) * s + dy) * W + x0 + (c + 5) * s);
  const uv = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, uv]);
  const dir = join(process.cwd(), '.e2e-tmp'); // on the project drive, not C:
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'qr.y4m');
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(FRAMES).fill(frame)]));
  return file;
}

test.use({
  permissions: ['camera'],
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${qrVideo(LINK)}`],
  },
});

const btn = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** "Before you start" comes once per browser before a wallet is made or restored. */
async function understand(page: Page) {
  if (!(await page.getByRole('heading', { name: 'Before you start' }).isVisible())) return;
  await page.getByLabel('I understand. Keeping my words safe is up to me.').check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

test('scan a payment link with the camera', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium has a fake camera');
  const violations: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    const w = window as unknown as { cspViolations: string[] };
    w.cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => w.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.goto('/');
  await btn(page, 'Restore from recovery words').click();
  await understand(page);
  for (const [i, w] of generateMnemonic(wordlist).split(' ').entries()) await page.locator(`#rw${i}`).fill(w);
  await btn(page, 'Restore the wallet').click();
  await page.locator('#pw1').fill('browser-test-password');
  await page.locator('#pw2').fill('browser-test-password');
  await btn(page, 'Save and open').click();
  await expect(btn(page, 'Settings')).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: /^Send/ }).first().click();

  await btn(page, 'Scan QR code').click();
  await expect(page.locator('#to')).toHaveValue('NV2W65e4NtfqsoqU5XAVhkmuJV6nndX2w8', { timeout: 30_000 });
  await expect(page.locator('#amt')).toHaveValue('1.5');
  await expect(page.getByText(/QR code read\. Check the address before you pay\. Its label, written by whoever made the code \(not checked\): "Test"/)).toBeVisible();
  // The camera is off again: the view is hidden and no track is live.
  await expect(page.locator('video.scan-video')).toBeHidden();
  expect(await page.locator('video.scan-video').evaluate((v: HTMLVideoElement) => v.srcObject)).toBeNull();
  await expect(btn(page, 'Scan QR code')).toBeVisible();

  violations.push(...await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations));
  expect(violations).toEqual([]);
  expect(errors).toEqual([]);
});
