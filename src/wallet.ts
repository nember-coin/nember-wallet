// Finding the wallet's coins: address scan, transaction checks, balance.
// Copyright (c) 2026 Nember developers. MIT license.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { Transaction } from '@scure/btc-signer';
import {
  AnchorError, type ChainView, ChainError, type Server, headerAt, merkleRootFromProof, strippedSize, txidOf, verifyChain,
} from './chain.ts';
import { ServerError, asFeeRate, asHex, asHistory, asMerkle, asTip, asTxid } from './electrum.ts';
import { type Chain, type Keychain, addressScript } from './keys.ts';
import type { Checkpoint, NemberNetwork } from './network.ts';
import { PaymentError, type Spendable } from './tx.ts';
import { type Parent, feeOf } from './cpfp.ts';

/** Stop looking after this many unused addresses in a row (as Electrum and Nember Core). */
export const GAP_LIMIT = 20;
/** Nember Core: a coinbase output can be spent once it has 101 confirmations. */
export const COINBASE_MATURITY = 100;
/** The fee rate the wallet will follow from a server, at most this many times the minimum. */
const MAX_FEE_FACTOR = 10n;
/** The scan stops after this many addresses per chain (receive, change). */
export const MAX_ADDRESSES = 10_000;
/**
 * "Search deeper": Nember Core hands out addresses from a pool of 1000, so a
 * Core wallet can have a payment after hundreds of unused addresses.
 */
export const DEEP_GAP = 1000;

/**
 * The servers in a random order. The first one does the heavy work (block headers
 * and the address scan) and the others check it, so a fresh order on every
 * connect spreads that work over all servers instead of always the same one.
 */
export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface ScanOptions {
  /** Unused addresses in a row before the scan stops (default GAP_LIMIT). */
  gap?: number;
  /** Always look at least this far (addresses found earlier, e.g. by a deeper search). */
  known?: Partial<Record<Chain, number>>;
  /** Addresses checked so far, both chains together. */
  onAddresses?: (checked: number) => void;
  /** Transactions checked by earlier scans of this session: they are not fetched and proved again. */
  seen?: SeenTxs;
}

/** A transaction whose id was checked, and the block it was proved to be in. */
interface SeenTx {
  tx: Transaction;
  /** Set once its merkle proof was checked. */
  proof?: { height: number; blockHash: string; anchor: { height: number; hash: string } | null };
}
export type SeenTxs = Map<string, SeenTx>;

/**
 * An earlier merkle proof still counts when its block is in the chain checked
 * now: either that very block was read again, or a later block that was built
 * on it (the anchor) is in this chain too. Otherwise it is proved again.
 */
function stillProved(view: ChainView, p: SeenTx['proof'], height: number): boolean {
  if (!p || p.height !== height || height > view.tip) return false;
  const now = view.headers.get(height);
  if (now) return now.hash === p.blockHash;
  const a = p.anchor;
  if (!a || a.height < height) return false;
  return (a.height === view.base.height ? view.base.hash : view.headers.get(a.height)?.hash) === a.hash;
}

export interface Coin {
  txid: string;
  vout: number;
  value: bigint;
  height: number; // 0 = not yet in a block
  chain: Chain;
  index: number;
  coinbase: boolean;
}

export interface TxSummary {
  txid: string;
  height: number; // 0 = not yet in a block
  /** Our coins in minus our coins out, in favils. */
  delta: bigint;
}

export interface WalletState {
  tip: number;
  /** The highest block both servers agree on (or the only server's tip). Payments above it still count as pending. */
  agreed: number;
  /** The checked chain, to start from next time. */
  view: ChainView;
  /** Spendable now: confirmed and mature. */
  confirmed: bigint;
  /** Waiting for a block (incoming), or change from our own unconfirmed payment. */
  pending: bigint;
  /** Mined coins that are not 100 blocks deep yet. */
  immature: bigint;
  coins: Coin[];
  history: TxSummary[];
  nextReceive: number;
  nextChange: number;
  warnings: string[];
  /** Every expected server answered and was compared. Without it the wallet does not send. */
  compared: boolean;
  /** The servers showed different blocks: the wallet must not open or send. */
  disagree: boolean;
}

/** The Electrum "script hash": sha256 of the output script, bytes reversed. */
export function scriptHash(script: Uint8Array): string {
  return bytesToHex(sha256(script).reverse());
}

interface Slot {
  chain: Chain;
  index: number;
  script: string; // hex
}

/**
 * Check the first server's chain, starting from the newest trusted block that
 * works, then compare the second server with it. Confirmations count only up
 * to `agreed`: a block only one server shows could be made up by that server.
 */
export async function checkServers(
  net: NemberNetwork,
  servers: Server[],
  trusted: Checkpoint[] = [],
  onProgress?: (done: number, total: number) => void,
  expected: number = servers.length,
): Promise<{ view: ChainView; agreed: number; warnings: string[]; compared: boolean; disagree: boolean }> {
  if (servers.length === 0) throw new ChainError('no server');
  const first = servers[0]!;
  let view: ChainView | undefined;
  for (const base of [...trusted, net.checkpoint]) {
    try {
      view = await verifyChain(net, first, base, onProgress);
      break;
    } catch (e) {
      if (!(e instanceof AnchorError) || base === net.checkpoint) throw e;
    }
  }
  if (!view) throw new ChainError('no trusted block');
  const warnings: string[] = [];
  let disagree = false;
  let compared = servers.length >= expected;
  // `trusted` must only hold blocks both servers agreed on before: when the
  // servers do not agree now, nothing newer than the starting block is confirmed.
  let agreed = view.tip;
  if (servers.length < expected) {
    warnings.push('Only one server answered, so new payments show as waiting until both servers can be compared.');
    agreed = view.base.height;
  }
  for (const other of servers.slice(1)) {
    let theirTip: number;
    let theirs: string;
    try {
      theirTip = asTip(await other.request('blockchain.headers.subscribe', [])).height;
      theirs = asHex(await other.request('blockchain.block.header', [Math.min(theirTip, view.tip)]), 120);
    } catch {
      warnings.push('Could not reach the second server, so new payments show as waiting until both servers can be compared.');
      agreed = Math.min(agreed, view.base.height);
      compared = false;
      continue;
    }
    const h = Math.min(theirTip, view.tip);
    const ours = await headerAt(net, first, view, h); // an error here is the first server's
    if (bytesToHex(ours.raw) !== theirs) {
      warnings.push('The two servers disagree about the chain. Do not send or accept payments now.');
      disagree = true;
      agreed = Math.min(agreed, view.base.height);
    } else {
      agreed = Math.min(agreed, h);
      if (view.tip - theirTip > 3) warnings.push('The second server is behind.');
    }
  }
  return { view, agreed, warnings, compared, disagree };
}

/** So many blocks may be found during one scan. */
const MOVED_TIP = 10;

/** Find every used address (gap limit), check every transaction, and add up the coins. */
export async function scanWallet(
  net: NemberNetwork,
  servers: Server[],
  keys: Keychain,
  trusted: Checkpoint[] = [],
  onProgress?: (done: number, total: number) => void,
  expected: number = servers.length,
  opts: ScanOptions = {},
): Promise<WalletState> {
  const gap = Math.max(GAP_LIMIT, Math.min(opts.gap ?? GAP_LIMIT, DEEP_GAP));
  let checked = 0;
  const { view, agreed, warnings, compared, disagree } = await checkServers(net, servers, trusted, onProgress, expected);
  const server = servers[0]!;

  // 1. Address scan.
  const slots = new Map<string, Slot>(); // script hex -> slot
  const histories = new Map<string, number>(); // txid -> height as the server says
  const next: Record<Chain, number> = { 0: 0, 1: 0 };
  for (const chain of [0, 1] as const) {
    let unused = 0;
    let index = 0;
    const end = Math.min(Math.max(0, Math.floor(opts.known?.[chain] ?? 0)), MAX_ADDRESSES);
    while (unused < gap || index < end) {
      if (index >= MAX_ADDRESSES) throw new ScanLimitError('too many addresses');
      const batch = Array.from({ length: GAP_LIMIT }, (_, i) => index + i);
      const results = await Promise.all(
        batch.map(async (i) => {
          const script = addressScript(net, keys.address(chain, i));
          slots.set(bytesToHex(script), { chain, index: i, script: bytesToHex(script) });
          return asHistory(await server.request('blockchain.scripthash.get_history', [scriptHash(script)]));
        }),
      );
      checked += batch.length;
      opts.onAddresses?.(checked);
      for (const [k, hist] of results.entries()) {
        if (unused >= gap && batch[k]! >= end) break;
        if (hist.length === 0) {
          unused++;
          continue;
        }
        unused = 0;
        next[chain] = batch[k]! + 1;
        for (const e of hist) histories.set(e.txid, e.height > 0 ? e.height : 0);
      }
      index += GAP_LIMIT;
    }
  }

  // 2. Fetch every transaction; check its id, and its block by merkle proof.
  const txs = new Map<string, { tx: Transaction; height: number }>();
  await Promise.all(
    [...histories].map(async ([txid, named]) => {
      // A block found while the addresses were being checked: until the next scan
      // has its header, the payment waits like one that is not in a block.
      const height = named > view.tip && named <= view.tip + MOVED_TIP ? 0 : named;
      let known = opts.seen?.get(txid);
      if (!known) {
        const raw = hexToBytes(asHex(await server.request('blockchain.transaction.get', [txid])));
        if (strippedSize(raw) === 64) throw new ServerError('suspicious 64-byte transaction'); // merkle tree trick
        if (txidOf(raw) !== txid) throw new ServerError('the server sent a different transaction');
        known = { tx: Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true }) };
      }
      if (height > 0 && !stillProved(view, known.proof, height)) {
        if (height > view.tip) throw new ChainError('transaction in a block above the tip');
        const proof = asMerkle(await server.request('blockchain.transaction.get_merkle', [txid, height]));
        if (proof.blockHeight !== height) throw new ServerError('merkle proof for the wrong block');
        const header = await headerAt(net, server, view, height);
        if (merkleRootFromProof(txid, proof) !== header.merkleRoot) {
          throw new ChainError('a transaction is not in the block the server named');
        }
        known.proof = { height, blockHash: header.hash, anchor: null };
      }
      if (height > 0 && height <= view.next.height) known.proof!.anchor = { height: view.next.height, hash: view.next.hash };
      opts.seen?.set(txid, known);
      txs.set(txid, { tx: known.tx, height });
    }),
  );

  // 3. Our outputs, minus the ones our own transactions spend.
  const outputs = new Map<string, Coin>(); // "txid:vout"
  const spent = new Set<string>();
  const ourIn = new Map<string, bigint>(); // txid -> our coins spent by it (value known later)
  const spends: Array<[string, string]> = []; // [spending txid, "txid:vout"]
  for (const [txid, { tx, height }] of txs) {
    const coinbase = isCoinbase(tx);
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      const slot = o.script ? slots.get(bytesToHex(o.script)) : undefined;
      if (slot && o.amount !== undefined) {
        outputs.set(`${txid}:${i}`, { txid, vout: i, value: o.amount, height, chain: slot.chain, index: slot.index, coinbase });
      }
    }
    if (!coinbase) {
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        const key = `${bytesToHex(inp.txid!)}:${inp.index}`;
        spent.add(key);
        spends.push([txid, key]);
      }
    }
  }
  for (const [txid, key] of spends) {
    const c = outputs.get(key);
    if (c) ourIn.set(txid, (ourIn.get(txid) ?? 0n) + c.value);
  }

  let confirmed = 0n;
  let pending = 0n;
  let immature = 0n;
  const coins: Coin[] = [];
  for (const [key, c] of outputs) {
    if (spent.has(key)) continue;
    coins.push(c);
    if (c.height === 0 || c.height > agreed) pending += c.value;
    else if (c.coinbase && agreed - c.height < COINBASE_MATURITY) immature += c.value;
    else confirmed += c.value;
  }

  const history: TxSummary[] = [...txs].map(([txid, { height }]) => {
    let received = 0n;
    for (const c of outputs.values()) if (c.txid === txid) received += c.value;
    return { txid, height, delta: received - (ourIn.get(txid) ?? 0n) };
  });
  history.sort((a, b) => (a.height === 0 ? -1 : b.height === 0 ? 1 : b.height - a.height));

  return {
    tip: view.tip, agreed, view, confirmed, pending, immature, coins, history,
    nextReceive: next[0], nextChange: next[1], warnings, compared, disagree,
  };
}

/** The wallet has more used addresses than this small wallet scans. */
export class ScanLimitError extends Error {}

function isCoinbase(tx: Transaction): boolean {
  if (tx.inputsLength !== 1) return false;
  const i = tx.getInput(0);
  return i.index === 0xffffffff && !!i.txid && i.txid.every((b) => b === 0);
}

/** Coins that can go into a payment now: confirmed, mature, with their keys and previous transactions. */
export async function spendable(
  net: NemberNetwork,
  server: Server,
  keys: Keychain,
  state: WalletState,
): Promise<Spendable[]> {
  const ready = state.coins.filter(
    (c) => c.height > 0 && c.height <= state.agreed && !(c.coinbase && state.agreed - c.height < COINBASE_MATURITY),
  );
  return Promise.all(
    ready.map(async (c) => {
      const prevTx = hexToBytes(asHex(await server.request('blockchain.transaction.get', [c.txid])));
      if (txidOf(prevTx) !== c.txid) throw new ServerError('the server sent a different transaction');
      return { txid: c.txid, vout: c.vout, value: c.value, prevTx, privateKey: keys.privateKey(c.chain, c.index) };
    }),
  );
}

/**
 * A waiting transaction, ready for "Speed up": its size, the fee it paid
 * (worked out from the previous transactions, each checked against its id)
 * and this wallet's unspent outputs of it.
 */
export async function waitingParent(server: Server, keys: Keychain, state: WalletState, txid: string): Promise<Parent> {
  const mine = state.coins.filter((c) => c.txid === txid && c.height === 0);
  if (!state.history.some((h) => h.txid === txid && h.height === 0)) throw new PaymentError('This payment is already in a block.');
  const fetchTx = async (id: string) => {
    const raw = hexToBytes(asHex(await server.request('blockchain.transaction.get', [id])));
    if (txidOf(raw) !== id) throw new ServerError('the server sent a different transaction');
    return raw;
  };
  const raw = await fetchTx(txid);
  const tx = Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  const prevIds = new Set<string>();
  for (let i = 0; i < tx.inputsLength; i++) prevIds.add(bytesToHex(tx.getInput(i).txid!));
  if (prevIds.size > 600) throw new PaymentError('This payment is too large to speed up here.');
  const prev = new Map<string, Uint8Array>();
  await Promise.all([...prevIds].map(async (id) => prev.set(id, await fetchTx(id))));
  return {
    txid,
    size: raw.length,
    fee: feeOf(raw, prev),
    coins: mine.map((c) => ({ txid, vout: c.vout, value: c.value, prevTx: raw, privateKey: keys.privateKey(c.chain, c.index) })),
  };
}

/** The network minimum, or the server's higher rate up to 10 times the minimum. */
export async function feeRate(net: NemberNetwork, server: Server): Promise<bigint> {
  let rate = net.minFeePerByte;
  try {
    rate = asFeeRate(await server.request('mempool.get_info', []));
  } catch {
    /* use the minimum */
  }
  const max = net.minFeePerByte * MAX_FEE_FACTOR;
  return rate < net.minFeePerByte ? net.minFeePerByte : rate > max ? max : rate;
}

/** Send a signed transaction; the server must answer with the same id. */
export async function broadcast(server: Server, hex: string, txid: string): Promise<void> {
  const answer = asTxid(await server.request('blockchain.transaction.broadcast', [hex]));
  if (answer !== txid) throw new ServerError('the server answered with a different transaction id');
}
