// "Speed up": child pays for parent (CPFP). Nember nodes do not replace
// transactions (no RBF), but miners pick transactions together with their
// unconfirmed parents by the fee rate of the whole package (miner.cpp,
// addPackageTxs). So a waiting payment that sent coins to this wallet (change,
// or an incoming payment) is sped up by spending those coins back to the
// wallet with a fee high enough for both.
// Copyright (c) 2026 Nember developers. MIT license.
import { bytesToHex } from '@noble/hashes/utils.js';
import { Transaction } from '@scure/btc-signer';
import type { NemberNetwork } from './network.ts';
import { PaymentError, type Signed, type Spendable, buildPayment, estimateSize } from './tx.ts';

export interface Parent {
  txid: string;
  size: number; // bytes
  fee: bigint; // favils
  /** This wallet's unspent outputs of the parent, ready to sign. */
  coins: Spendable[];
}

export interface SpeedUp extends Signed {
  /** Fee rate of parent and child together, favils per byte. */
  packageRate: bigint;
}

/** The fee a transaction paid: its inputs (from their previous transactions) minus its outputs. */
export function feeOf(raw: Uint8Array, prevTxs: ReadonlyMap<string, Uint8Array>): bigint {
  const tx = Transaction.fromRaw(raw, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  let fee = 0n;
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    const id = bytesToHex(inp.txid!); // btc-signer keeps input txids in display order, as wallet.ts relies on
    const prev = prevTxs.get(id);
    if (!prev) throw new PaymentError('missing previous transaction');
    const p = Transaction.fromRaw(prev, { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    if (p.id !== id) throw new PaymentError('previous transaction does not match');
    const o = p.getOutput(inp.index!);
    if (o.amount === undefined) throw new PaymentError('previous output missing');
    fee += o.amount;
  }
  for (let i = 0; i < tx.outputsLength; i++) fee -= tx.getOutput(i).amount!;
  if (fee < 0n) throw new PaymentError('the transaction pays out more than it takes in');
  return fee;
}

/**
 * Spend the parent's coins back to `toAddress` so that parent and child
 * together pay `targetRate` per byte.
 */
export function buildSpeedUp(net: NemberNetwork, parent: Parent, targetRate: bigint, toAddress: string): SpeedUp {
  if (parent.coins.length === 0) throw new PaymentError('This payment sent no coins to this wallet, so it cannot be sped up here.');
  if (targetRate < net.minFeePerByte) throw new PaymentError('fee rate below the network minimum');
  const childSize = estimateSize(parent.coins.length, 1);
  const need = targetRate * (BigInt(parent.size) + childSize) - parent.fee;
  // At least the child's own minimum, rounded up to a whole rate per byte.
  const childRate = maxBig(net.minFeePerByte, (need + childSize - 1n) / childSize);
  if (childRate > net.minFeePerByte * 100n) throw new PaymentError('Speeding this up would cost an unreasonably high fee.');
  const total = parent.coins.reduce((s, c) => s + c.value, 0n);
  if (total <= childSize * childRate) throw new PaymentError('The coins from this payment are too small to pay for speeding it up.');
  const signed = buildPayment(net, parent.coins, { to: toAddress, amount: 0n, sendAll: true, feePerByte: childRate, changeAddress: toAddress });
  if (signed.leftOut.coins > 0) throw new PaymentError('Some coins from this payment are too small to use.');
  const packageRate = (parent.fee + signed.fee) / BigInt(parent.size + signed.size);
  return { ...signed, packageRate };
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
