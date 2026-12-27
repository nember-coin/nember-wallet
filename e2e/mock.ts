// Two pretend ElectrumX servers for the browser tests: real mainnet headers
// (e2e/fixtures), made-up payments, and faults on demand. No network is used.
// Copyright (c) 2026 Nember developers. MIT license.
import type { Page, WebSocketRoute } from '@playwright/test';
import { Transaction } from '@scure/btc-signer';
import { bytesToHex } from '@noble/hashes/utils.js';
import { readFileSync } from 'node:fs';
import { txidOf } from '../src/chain.ts';
import { addressScript } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { scriptHash } from '../src/wallet.ts';

const FIRST = 34820;
const headers = readFileSync(new URL('./fixtures/headers-34820.txt', import.meta.url), 'utf8').trim().split(/\s+/);

/** What to do with a request: answer it, refuse it (as a rate limit does, then disconnect), or stay silent. */
export type Fault = 'refuse' | 'limit' | 'silent' | undefined;

export class Servers {
  tip = FIRST + headers.length - 2; // one block is kept back for newBlock()
  /** Called for every request; `server` is 1 or 2. */
  fault: (method: string, server: 1 | 2) => Fault = () => undefined;
  calls: string[] = [];
  private histories = new Map<string, Array<{ tx_hash: string; height: number }>>();
  private txs = new Map<string, string>();
  private open = new Set<WebSocketRoute>();
  private made = 0;

  /** A payment of 1 NEMB to the address, not in a block yet. */
  pay(address: string): void {
    const n = ++this.made;
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    tx.addOutput({ script: addressScript(MAINNET, address), amount: 100_000_000n });
    tx.addInput({ txid: new Uint8Array(32).fill(7), index: n, finalScriptSig: new Uint8Array([1, 1]) });
    const raw = tx.toBytes(true, true);
    const sh = scriptHash(addressScript(MAINNET, address));
    this.txs.set(txidOf(raw), bytesToHex(raw));
    this.histories.set(sh, [...(this.histories.get(sh) ?? []), { tx_hash: txidOf(raw), height: 0 }]);
  }

  newBlock(): void {
    this.tip++;
    for (const ws of this.open) {
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'blockchain.headers.subscribe', params: [this.head()] }));
    }
  }

  async attach(page: Page): Promise<void> {
    await page.routeWebSocket(/wss:\/\/electrum2?\.nember\.org/, (ws) => {
      const server = ws.url().includes('electrum2.') ? 2 : 1;
      this.open.add(ws);
      ws.onClose(() => this.open.delete(ws));
      ws.onMessage((m) => {
        const { id, method, params } = JSON.parse(String(m)) as { id: number; method: string; params: any[] };
        this.calls.push(method);
        const fault = this.fault(method, server);
        if (fault === 'silent') return;
        const result = fault ? undefined : this.answer(method, params);
        ws.send(JSON.stringify(result === undefined
          ? { jsonrpc: '2.0', id, error: { code: -101, message: 'excessive resource usage' } }
          : { jsonrpc: '2.0', id, result }));
        if (fault === 'limit') {
          this.open.delete(ws);
          void ws.close();
        }
      });
    });
  }

  private head = () => ({ height: this.tip, hex: headers[this.tip - FIRST] });

  private answer(method: string, p: any[]): unknown {
    switch (method) {
      case 'server.version': return ['pretend', '1.6'];
      case 'server.features': return { genesis_hash: MAINNET.genesisHash };
      case 'blockchain.headers.subscribe': return this.head();
      case 'blockchain.block.header': return headers[p[0] - FIRST];
      case 'blockchain.block.headers': return { count: p[1], max: 2016, headers: headers.slice(p[0] - FIRST, p[0] - FIRST + p[1]) };
      case 'blockchain.scripthash.get_history': return this.histories.get(p[0]) ?? [];
      case 'blockchain.scripthash.subscribe': return null;
      case 'blockchain.transaction.get': return this.txs.get(p[0]);
      case 'mempool.get_info': return { mempoolminfee: 0.01, minrelaytxfee: 0.01 };
      default: return undefined;
    }
  }
}
