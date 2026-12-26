// Keeps full chunks of block headers between browser tests, so a test run does
// not download the same megabytes from the public servers once per test.
// Everything else goes to the real servers, and the wallet checks every header
// exactly as usual. Copyright (c) 2026 Nember developers. MIT license.
import type { Page } from '@playwright/test';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const DIR = '.e2e-tmp/headers';
const FULL = 2016; // only full chunks: the last, short one changes with every block

export async function cacheHeaders(page: Page): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  await page.routeWebSocket(/wss:\/\/electrum2?\.nember\.org/, (ws) => {
    const server = ws.connectToServer();
    const asked = new Map<number, string>();
    ws.onMessage((m) => {
      const r = JSON.parse(String(m));
      if (r.method === 'blockchain.block.headers' && r.params[1] === FULL) {
        const file = `${DIR}/${r.params[0]}.json`;
        try {
          const result = JSON.parse(readFileSync(file, 'utf8'));
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
          return;
        } catch {
          asked.set(r.id, file); // not kept yet: ask the server
        }
      }
      server.send(m);
    });
    server.onMessage((m) => {
      ws.send(m);
      const r = JSON.parse(String(m));
      const file = asked.get(r.id);
      if (!file || r.result?.count !== FULL) return;
      const tmp = `${file}.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(r.result));
      renameSync(tmp, file);
    });
  });
}
