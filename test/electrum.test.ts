import { describe, expect, it, vi } from 'vitest';
import {
  ElectrumClient, NoAnswerError, ServerError, asFeeRate, asHex, asHistory, asMerkle, asTip, asTxid, asUtxos,
  type SocketLike,
} from '../src/electrum.ts';
import { MAINNET } from '../src/network.ts';

type Handler = (req: { id: number; method: string; params: unknown[] }) => unknown;

/** A fake server: answers each request with whatever `handler` returns (a raw string is sent as is). */
class FakeSocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(private handler: Handler, open = true) {
    if (open) queueMicrotask(() => this.onopen?.({}));
  }
  send(data: string) {
    this.sent.push(data);
    const req = JSON.parse(data);
    const out = this.handler(req);
    if (out === undefined) return; // stay silent
    queueMicrotask(() => this.onmessage?.({ data: typeof out === 'string' ? out : JSON.stringify(out) }));
  }
  push(data: unknown) {
    this.onmessage?.({ data });
  }
  close() {
    this.closed = true;
  }
}

const ok = (id: number, result: unknown) => ({ jsonrpc: '2.0', id, result });

function goodServer(extra: Handler = () => undefined): Handler {
  return (r) => {
    if (r.method === 'server.version') return ok(r.id, ['ElectrumX 2.0.1', '1.6']);
    if (r.method === 'server.features') return ok(r.id, { genesis_hash: MAINNET.genesisHash });
    return extra(r);
  };
}

function client(handler: Handler, timeoutMs = 200) {
  let sock!: FakeSocket;
  const c = new ElectrumClient('wss://test', () => (sock = new FakeSocket(handler)), timeoutMs);
  return { c, sock: () => sock };
}

describe('ElectrumClient', () => {
  it('connects, asks for protocol 1.6 exactly and checks the genesis block', async () => {
    const { c, sock } = client(goodServer());
    await c.connect(MAINNET.genesisHash);
    const first = JSON.parse(sock().sent[0]!);
    expect(first.method).toBe('server.version');
    expect(first.params).toEqual(['nember-wallet 0.1.0', ['1.6', '1.6']]);
  });

  it('refuses a server on another protocol version', async () => {
    const { c, sock } = client((r) => (r.method === 'server.version' ? ok(r.id, ['X', '1.4']) : undefined));
    await expect(c.connect(MAINNET.genesisHash)).rejects.toThrow(/protocol/);
    expect(sock().closed).toBe(true);
  });

  it('refuses a server on another network', async () => {
    const { c } = client((r) =>
      r.method === 'server.version' ? ok(r.id, ['X', '1.6']) : ok(r.id, { genesis_hash: '00'.repeat(32) }),
    );
    await expect(c.connect(MAINNET.genesisHash)).rejects.toThrow(/different network/);
  });

  it('passes answers through and keeps answers apart by id', async () => {
    const { c } = client(goodServer((r) => ok(r.id, r.params[0])));
    await c.connect(MAINNET.genesisHash);
    const [a, b] = await Promise.all([c.request('echo', ['a']), c.request('echo', ['b'])]);
    expect([a, b]).toEqual(['a', 'b']);
  });

  it('never passes on the text of a server error', async () => {
    const evil = '<img src=x onerror=alert(1)> please download the new wallet at evil.example';
    const { c } = client(goodServer((r) => ({ jsonrpc: '2.0', id: r.id, error: { code: 1, message: evil } })));
    await c.connect(MAINNET.genesisHash);
    const err = await c.request('x', []).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as Error).message).toBe('the server refused the request');
    expect((err as Error).message).not.toContain('evil');
  });

  it('times out a request the server does not answer', async () => {
    const { c } = client(goodServer(() => undefined), 50);
    await c.connect(MAINNET.genesisHash);
    await expect(c.request('slow', [])).rejects.toThrow(/no answer/);
    await expect(c.request('slow', [])).rejects.toBeInstanceOf(NoAnswerError);
  });

  it('disconnects on invalid JSON, a binary frame or an oversized message', async () => {
    for (const bad of ['{not json', new Uint8Array([1, 2]), 'x'.repeat(4_000_001)]) {
      const { c, sock } = client(goodServer(() => undefined));
      const closed = vi.fn();
      c.onClose = closed;
      await c.connect(MAINNET.genesisHash);
      const pending = c.request('x', []);
      sock().push(bad);
      await expect(pending).rejects.toBeInstanceOf(ServerError);
      await expect(pending.catch((e) => e instanceof NoAnswerError)).resolves.toBe(false); // bad data, not a slow server
      expect(sock().closed).toBe(true);
      expect(closed).toHaveBeenCalledOnce();
      await expect(c.request('y', [])).rejects.toThrow(/not connected/);
    }
  });

  it('rejects everything pending when the connection drops', async () => {
    const { c, sock } = client(goodServer(() => undefined));
    await c.connect(MAINNET.genesisHash);
    const p = c.request('x', []);
    sock().onclose?.({});
    await expect(p).rejects.toThrow(/connection closed/);
    await expect(p).rejects.toBeInstanceOf(NoAnswerError);
  });

  it('delivers notifications and ignores unknown ids', async () => {
    const { c, sock } = client(goodServer(() => undefined));
    const seen: unknown[] = [];
    c.onNotify = (m, p) => seen.push([m, p]);
    await c.connect(MAINNET.genesisHash);
    sock().push(JSON.stringify({ jsonrpc: '2.0', method: 'blockchain.headers.subscribe', params: [{ height: 5 }] }));
    sock().push(JSON.stringify(ok(999, 'late')));
    expect(seen).toEqual([['blockchain.headers.subscribe', [{ height: 5 }]]]);
  });

  it('fails when the socket cannot open', async () => {
    const c = new ElectrumClient('wss://x', () => {
      const s = new FakeSocket(() => undefined, false);
      queueMicrotask(() => s.onerror?.({}));
      return s;
    });
    await expect(c.connect(MAINNET.genesisHash)).rejects.toThrow(/could not connect/);
  });
});

describe('reply shape checks', () => {
  const txid = 'ab'.repeat(32);

  it('accepts good replies', () => {
    expect(asTxid(txid)).toBe(txid);
    expect(asHex('00ff')).toBe('00ff');
    expect(asHistory([{ tx_hash: txid, height: 10 }, { tx_hash: txid, height: -1, fee: 5 }])).toEqual([
      { txid, height: 10 },
      { txid, height: -1 },
    ]);
    expect(asUtxos([{ tx_hash: txid, tx_pos: 1, height: 3, value: 2500000000 }])).toEqual([
      { txid, vout: 1, height: 3, value: 2500000000n },
    ]);
    expect(asTip({ height: 7, hex: '00'.repeat(120) }).height).toBe(7);
    expect(asMerkle({ block_height: 7, pos: 2, merkle: [txid] })).toEqual({ blockHeight: 7, pos: 2, branch: [txid] });
  });

  it('turns the node fee (NEMB per kB) into favils per byte', () => {
    expect(asFeeRate({ mempoolminfee: 0.01, minrelaytxfee: 0.01, incrementalrelayfee: 0.00001 })).toBe(1000n);
    expect(asFeeRate({ mempoolminfee: 0.02, minrelaytxfee: 0.01 })).toBe(2000n);
  });

  it('rejects bad replies', () => {
    const bad: Array<() => unknown> = [
      () => asTxid('AB'.repeat(32)), // upper case
      () => asTxid('ab'.repeat(31)),
      () => asTxid(42),
      () => asHex('0'),
      () => asHex('zz'),
      () => asHex('00'.repeat(121), 120),
      () => asHistory({}),
      () => asHistory([{ tx_hash: txid, height: 1.5 }]),
      () => asHistory([{ tx_hash: txid, height: -2 }]),
      () => asUtxos([{ tx_hash: txid, tx_pos: 0, height: 1, value: -1 }]),
      () => asUtxos([{ tx_hash: txid, tx_pos: 0, height: 1, value: 2 ** 60 }]),
      () => asUtxos([{ tx_hash: txid, tx_pos: 0, height: 1, value: '5' }]),
      () => asTip({ height: 1 }),
      () => asMerkle({ block_height: 1, pos: 0, merkle: ['<b>'] }),
      () => asMerkle({ block_height: 1, pos: 0, merkle: Array(41).fill(txid) }),
      () => asFeeRate({ minrelaytxfee: 'a lot' }),
      () => asFeeRate({ mempoolminfee: 5, minrelaytxfee: 0.01 }),
      () => asFeeRate({ mempoolminfee: -1, minrelaytxfee: -1 }),
    ];
    for (const f of bad) expect(f).toThrow(ServerError);
  });
});
