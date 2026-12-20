// nember: payment links (BIP21 style), e.g. nember:N...?amount=1.5&label=Shop
// The same text goes into the QR code. Exchanges and shops can use it as is.
// Copyright (c) 2026 Nember developers. MIT license.
import { isAddress } from './keys.ts';
import type { NemberNetwork } from './network.ts';
import { PaymentError, formatAmount, parseAmount } from './tx.ts';

export const URI_SCHEME = 'nember';

export interface PaymentRequest {
  address: string;
  amount?: bigint; // favils
  label?: string;
  message?: string;
}

/** Make a link. Amount 0 or missing means "any amount". */
export function makePaymentUri(r: PaymentRequest): string {
  const q: string[] = [];
  if (r.amount && r.amount > 0n) q.push(`amount=${formatAmount(r.amount)}`);
  if (r.label) q.push(`label=${encodeURIComponent(r.label)}`);
  if (r.message) q.push(`message=${encodeURIComponent(r.message)}`);
  return `${URI_SCHEME}:${r.address}${q.length ? '?' + q.join('&') : ''}`;
}

/**
 * Read a pasted link or a bare address. Throws PaymentError on anything that
 * is not a payment for this network, or that asks for something we do not
 * understand (a "req-" parameter, as BIP21 requires).
 */
export function parsePaymentUri(net: NemberNetwork, text: string): PaymentRequest {
  const t = text.trim();
  if (t.length > 2000) throw new PaymentError('This link is too long.');
  const colon = t.indexOf(':');
  if (colon < 0) {
    if (!isAddress(net, t)) throw new PaymentError('This is not a Nember address. Nember addresses start with N.');
    return { address: t };
  }
  if (t.slice(0, colon).toLowerCase() !== URI_SCHEME) throw new PaymentError('This is not a Nember payment link.');
  const rest = t.slice(colon + 1).replace(/^\/\//, '');
  const qm = rest.indexOf('?');
  const address = qm < 0 ? rest : rest.slice(0, qm);
  if (!isAddress(net, address)) throw new PaymentError('The link has no valid Nember address.');
  const out: PaymentRequest = { address };
  const seen = new Set<string>();
  for (const part of qm < 0 ? [] : rest.slice(qm + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = (eq < 0 ? part : part.slice(0, eq)).toLowerCase();
    let value: string;
    try {
      value = decodeURIComponent((eq < 0 ? '' : part.slice(eq + 1)).replace(/\+/g, ' '));
    } catch {
      throw new PaymentError('The link is damaged.');
    }
    if (seen.has(key)) throw new PaymentError(`The link gives "${key}" twice.`);
    seen.add(key);
    if (key === 'amount') {
      const a = parseAmount(value);
      if (a > 0n) out.amount = a;
    } else if (key === 'label') out.label = value.slice(0, 200);
    else if (key === 'message') out.message = value.slice(0, 500);
    else if (key.startsWith('req-')) throw new PaymentError('The link asks for something this wallet does not support.');
  }
  return out;
}
