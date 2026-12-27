import { defineConfig, devices } from '@playwright/test';

// Browser tests. browsers.spec.ts runs the web build (dist-web, with the headers
// from _headers) in every engine; passkey.spec.ts needs Chromium's virtual
// authenticator and scan.spec.ts its fake camera; testnet.spec.ts needs a private test network (see e2e/README.md).
const others = /(passkey|scan)\.spec/;
export default defineConfig({
  testDir: 'e2e',
  timeout: 15 * 60_000,
  expect: { timeout: 120_000 },
  workers: 1,
  use: { headless: true, baseURL: 'http://localhost:8651/' },
  webServer: {
    command: 'node scripts/serve-web.mjs dist-web 8651',
    url: 'http://127.0.0.1:8651/',
    reuseExistingServer: false,
  },
  projects: [
    { name: 'edge', use: { channel: process.env.PW_CHANNEL ?? 'msedge' } },
    { name: 'firefox', use: { browserName: 'firefox' }, testIgnore: others },
    { name: 'webkit', use: { browserName: 'webkit' }, testIgnore: others },
    { name: 'iphone', use: { ...devices['iPhone 15'] }, testIgnore: others },
  ],
});
