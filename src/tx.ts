// Building and signing a payment. Plain P2PKH, like Nember Core.
// Copyright (c) 2026 Nember developers. MIT license.
import { Transaction } from '@scure/btc-signer';
import { COIN, type NemberNetwork } from './network.ts';
import { addressScript } from './keys.ts';

/** Node policy (policy.h): an output below this is "dust" and not relayed. */
export const DUST = 546n;
const P2PKH_INPUT = 148n; // bytes, signature at its largest
const P2PKH_OUTPUT = 34n;
const TX_OVERHEAD = 10n;
/** Above this many inputs the transaction may grow past what nodes relay. */
const MAX_INPUTS = 600;

export interface Spendable {
  txid: string;
  vout: number;
  value: bigint;
  /** The whole previous transaction: legacy signing needs it. */
  prevTx: Uint8Array;
  privateKey: Uint8Array;
}

export interface Payment {
  to: string;
  amount: bigint; // favils; ignored when sendAll
  sendAll: boolean;
  feePerByte: bigint;
  changeAddress: string;
}

export interface Signed {
  hex: string;
  txid: string;
  amount: bigint;
  fee: bigint;
  change: bigint;
  size: number;
  /** Send everything only: coins left out (worth less than their fee, or past the input limit). */
  leftOut: { coins: number; value: bigint };
}

export class PaymentError extends Error {}

export function estimateSize(inputs: number, outputs: number): bigint {
  return TX_OVERHEAD + P2PKH_INPUT * BigInt(inputs) + P2PKH_OUTPUT * BigInt(outputs);
}

/** "1.5" → 150000000n. At most 8 decimals; no signs, exponents or separators. */
export function parseAmount(text: string): bigint {
  const t = text.trim();
  const m = /^(\d{1,9})(?:\.(\d{1,8}))?$/.exec(t);
  if (!m) throw new PaymentError('Enter an amount like 12.5 (at most 8 decimals).');
  return BigInt(m[1]!) * COIN + BigInt((m[2] ?? '').padEnd(8, '0'));
}

export function formatAmount(favils: bigint): string {
  const neg = favils < 0n;
  const a = neg ? -favils : favils;
  const frac = (a % COIN).toString().padStart(8, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / COIN}${frac ? '.' + frac : ''}`;
}

/** Pick coins (largest first), work out fee and change, sign. */
export function buildPayment(net: NemberNetwork, coins: Spendable[], p: Payment): Signed {
  if (p.feePerByte < net.minFeePerByte) throw new PaymentError('fee rate below the network minimum');
  if (p.feePerByte > net.minFeePerByte * 100n) throw new PaymentError('fee rate is unreasonably high');
  addressScript(net, p.to); // throws on a wrong address
  addressScript(net, p.changeAddress);

  const sorted = [...coins].sort((a, b) => (a.value === b.value ? 0 : a.value > b.value ? -1 : 1));
  let chosen: Spendable[];
  let amount: bigint;
  let fee: bigint;
  let change = 0n;
  let leftOut = { coins: 0, value: 0n };

  if (p.sendAll) {
    // A coin that costs more in fee than it is worth is left where it is.
    const worth = sorted.filter((c) => c.value > P2PKH_INPUT * p.feePerByte);
    chosen = worth.slice(0, MAX_INPUTS);
    const rest = sorted.slice(chosen.length);
    leftOut = { coins: rest.length, value: sum(rest) };
    const total = sum(chosen);
    fee = estimateSize(chosen.length, 1) * p.feePerByte;
    amount = total - fee;
    if (amount < DUST) throw new PaymentError('The balance is too small to cover the fee.');
  } else {
    amount = p.amount;
    if (amount < DUST) throw new PaymentError('The amount is too small to send.');
    chosen = [];
    for (const c of sorted) {
      if (chosen.length >= MAX_INPUTS) break;
      chosen.push(c);
      if (sum(chosen) >= amount + estimateSize(chosen.length, 2) * p.feePerByte) break;
    }
    const total = sum(chosen);
    fee = estimateSize(chosen.length, 2) * p.feePerByte;
    change = total - amount - fee;
    if (change < 0n) {
      const feeOne = estimateSize(chosen.length, 1) * p.feePerByte;
      if (total - amount - feeOne < 0n) throw new PaymentError('Not enough coins for this amount and the fee.');
      change = total - amount - feeOne;
      fee = feeOne;
    }
    // Change too small to be worth spending later goes to the fee instead.
    const changeFloor = maxBig(DUST, P2PKH_INPUT * p.feePerByte);
    if (change > 0n && change < changeFloor) {
      fee += change;
      change = 0n;
    }
    if (change === 0n) fee = total - amount;
  }

  const tx = new Transaction({ version: 2, lockTime: 0 });
  for (const c of chosen) {
    tx.addInput({ txid: c.txid, index: c.vout, nonWitnessUtxo: c.prevTx, sequence: 0xffffffff });
  }
  tx.addOutputAddress(p.to, amount, net.btc);
  if (change > 0n) tx.addOutputAddress(p.changeAddress, change, net.btc);
  chosen.forEach((c, i) => tx.signIdx(c.privateKey, i));
  tx.finalize();

  // Re-check the result: what goes out must equal what came in.
  const outTotal = amount + change;
  if (sum(chosen) !== outTotal + fee) throw new PaymentError('internal error: amounts do not add up');
  if (fee > BigInt(tx.extract().length) * p.feePerByte * 3n) throw new PaymentError('internal error: fee too high');
  if (fee < BigInt(tx.extract().length) * net.minFeePerByte) throw new PaymentError('internal error: fee too low');

  return { hex: tx.hex, txid: tx.id, amount, fee, change, size: tx.extract().length, leftOut };
}

function sum(cs: Spendable[]): bigint {
  return cs.reduce((s, c) => s + c.value, 0n);
}
function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
