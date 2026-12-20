// Minimal ElectrumX client over WebSocket (Electrum protocol 1.6).
// Every reply is untrusted: its shape is checked before use, and nothing a
// server sends is ever shown as HTML.
// Copyright (c) 2026 Nember developers. MIT license.

export const CLIENT_NAME = 'nember-wallet 0.1.0';
export const PROTOCOL = '1.6';
const MAX_MESSAGE = 4_000_000; // bytes; a reply of 2016 headers is about 0.5 MB

/** The part of the browser WebSocket API the client uses; tests pass a fake. */
export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}
export type SocketFactory = (url: string) => SocketLike;

export class ServerError extends Error {}
/** The server answered the request with an error (its text is not kept). */
export class RefusedError extends ServerError {}
/** The server did not answer in time, or the connection is gone: nothing wrong was received. */
export class NoAnswerError extends ServerError {}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class ElectrumClient {
  private sock: SocketLike | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private closed = false;
  onNotify: (method: string, params: unknown[]) => void = () => {};
  onClose: (reason: string) => void = () => {};

  constructor(
    readonly url: string,
    private readonly factory: SocketFactory = (u) => new WebSocket(u) as unknown as SocketLike,
    private readonly timeoutMs = 20_000,
  ) {}

  /** Open the connection and agree on protocol 1.6. Checks the server's genesis block. */
  async connect(genesisHash: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const s = this.factory(this.url);
      this.sock = s;
      const t = setTimeout(() => reject(new NoAnswerError('connection timed out')), this.timeoutMs);
      s.onopen = () => {
        clearTimeout(t);
        resolve();
      };
      s.onerror = () => {
        clearTimeout(t);
        reject(new NoAnswerError('could not connect'));
      };
      s.onclose = () => this.fail('connection closed', NoAnswerError);
      s.onmessage = (ev) => this.receive(ev.data);
    });
    const ver = await this.request('server.version', [CLIENT_NAME, [PROTOCOL, PROTOCOL]]);
    if (!Array.isArray(ver) || ver.length !== 2 || typeof ver[0] !== 'string' || ver[1] !== PROTOCOL) {
      throw this.fail('server does not speak protocol ' + PROTOCOL);
    }
    const features = await this.request('server.features', []);
    if (!isObject(features) || features.genesis_hash !== genesisHash) {
      throw this.fail('server is on a different network');
    }
  }

  request(method: string, params: unknown[]): Promise<unknown> {
    if (!this.sock || this.closed) return Promise.reject(new NoAnswerError('not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NoAnswerError(`no answer to ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sock!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close(): void {
    this.fail('closed');
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE) {
      this.fail('server sent an oversized or binary message');
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      this.fail('server sent invalid JSON');
      return;
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) this.handle(m);
  }

  private handle(m: unknown): void {
    if (!isObject(m)) {
      this.fail('server sent a malformed message');
      return;
    }
    if (typeof m.method === 'string' && m.id === undefined) {
      this.onNotify(m.method, Array.isArray(m.params) ? m.params : []);
      return;
    }
    const p = typeof m.id === 'number' ? this.pending.get(m.id) : undefined;
    if (!p) return; // an answer nobody waits for (late after a timeout): ignore
    this.pending.delete(m.id as number);
    clearTimeout(p.timer);
    if (m.error !== undefined && m.error !== null) {
      // The server's text is kept out of the page: only a fixed message is used.
      p.reject(new RefusedError('the server refused the request'));
    } else if (!('result' in m)) {
      p.reject(new ServerError('malformed answer'));
    } else {
      p.resolve(m.result);
    }
  }

  private fail(reason: string, Kind: typeof ServerError = ServerError): ServerError {
    const err = new Kind(reason);
    if (this.closed) return err;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    try {
      this.sock?.close();
    } catch {
      /* already closed */
    }
    this.onClose(reason);
    return err;
  }
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---- Shape checks for the replies the wallet uses ----

const HEX64 = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})+$/;

export function asHex(v: unknown, maxBytes = 2_000_000): string {
  if (typeof v !== 'string' || v.length > 2 * maxBytes || !HEX.test(v)) throw new ServerError('bad hex');
  return v;
}

export function asTxid(v: unknown): string {
  if (typeof v !== 'string' || !HEX64.test(v)) throw new ServerError('bad transaction id');
  return v;
}

function asInt(v: unknown, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new ServerError('bad number');
  return v;
}
export const asHeight = (v: unknown) => asInt(v, 0, 100_000_000);

export interface HistoryItem {
  txid: string;
  height: number; // 0 or -1: in the mempool
}

export function asHistory(v: unknown): HistoryItem[] {
  if (!Array.isArray(v) || v.length > 100_000) throw new ServerError('bad history');
  return v.map((e) => {
    if (!isObject(e)) throw new ServerError('bad history');
    return { txid: asTxid(e.tx_hash), height: asInt(e.height, -1, 100_000_000) };
  });
}

export interface Utxo {
  txid: string;
  vout: number;
  height: number;
  value: bigint; // from the server; the wallet re-reads it from the raw transaction
}

export function asUtxos(v: unknown): Utxo[] {
  if (!Array.isArray(v) || v.length > 100_000) throw new ServerError('bad unspent list');
  return v.map((e) => {
    if (!isObject(e)) throw new ServerError('bad unspent list');
    return {
      txid: asTxid(e.tx_hash),
      vout: asInt(e.tx_pos, 0, 1_000_000),
      height: asInt(e.height, 0, 100_000_000),
      value: BigInt(asInt(e.value, 0, Number.MAX_SAFE_INTEGER)),
    };
  });
}

export interface TipHeader {
  height: number;
  hex: string;
}

export function asTip(v: unknown): TipHeader {
  if (!isObject(v)) throw new ServerError('bad tip');
  return { height: asHeight(v.height), hex: asHex(v.hex, 120) };
}

export interface Merkle {
  blockHeight: number;
  pos: number;
  branch: string[];
}

export function asMerkle(v: unknown): Merkle {
  if (!isObject(v) || !Array.isArray(v.merkle) || v.merkle.length > 40) throw new ServerError('bad merkle proof');
  return {
    blockHeight: asHeight(v.block_height),
    pos: asInt(v.pos, 0, 10_000_000),
    branch: v.merkle.map(asTxid),
  };
}

/** Fee rate in favils per byte from mempool.get_info (values are NEMB per 1000 bytes). */
export function asFeeRate(v: unknown): bigint {
  if (!isObject(v)) throw new ServerError('bad mempool info');
  // Only real numbers: text, true or [0.5] would otherwise turn into one.
  const num = (x: unknown) => (typeof x === 'number' ? x : Number.NaN);
  const rate = Math.max(num(v.mempoolminfee), num(v.minrelaytxfee));
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new ServerError('bad fee rate');
  return BigInt(Math.ceil((rate * 1e8) / 1000));
}
