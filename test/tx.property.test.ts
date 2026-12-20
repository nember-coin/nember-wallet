// Property tests for building a payment. fast-check makes up
// thousands of wallets (coin values, amounts, fee rates) and every payment
// built from them must keep the rules below; when building fails, it must be
// a PaymentError with a true reason, never anything else.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Transaction } from '@scure/btc-signer';
import { Keychain, addressScript } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { DUST, PaymentError, buildPayment, estimateSize, formatAmount, parseAmount, type Spendable } from '../src/tx.ts';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const kc = new Keychain(MAINNET, WORDS);
const NEMB = 100_000_000n;
const TO = 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y'; // receive 3 of the public test words
const CHANGE = kc.address(1, 0);
const KEYS = Array.from({ length: 4 }, (_, i) => ({ address: kc.address(0, i), key: kc.privateKey(0, i) }));
const RUNS = { numRuns: 300 };

/** A made-up earlier transaction paying `value` to one of our addresses. */
function coin(n: number, value: bigint): Spendable {
  const k = KEYS[n % KEYS.length]!;
  const prev = new Transaction({ version: 2, allowUnknownInputs: true });
  prev.addOutputAddress(k.address, value, MAINNET.btc);
  prev.addInput({ txid: new Uint8Array(32).fill((n % 250) + 1), index: n, finalScriptSig: new Uint8Array([0x51]) });
  return { txid: prev.id, vout: 0, value, prevTx: prev.toBytes(true, false), privateKey: k.key };
}

const value = fc.oneof(fc.bigInt(1n, 200_000n), fc.bigInt(200_000n, 50n * NEMB), fc.bigInt(50n * NEMB, 100_000n * NEMB));
const wallet = fc.array(value, { minLength: 1, maxLength: 12 }).map((vs) => vs.map((v, i) => coin(i, v)));
const payment = fc.record({
  amount: fc.oneof(fc.bigInt(0n, 10_000n), fc.bigInt(DUST, 500n * NEMB), fc.bigInt(0n, 2_000_000n * NEMB)),
  sendAll: fc.boolean(),
  feePerByte: fc.oneof(fc.constant(MAINNET.minFeePerByte), fc.bigInt(MAINNET.minFeePerByte, MAINNET.minFeePerByte * 100n)),
});
const total = (cs: Spendable[]) => cs.reduce((s, c) => s + c.value, 0n);

describe('buildPayment properties', () => {
  it('in = out + fee, the amount goes to the payee, change comes back to us, no dust, fee within bounds', () => {
    fc.assert(
      fc.property(wallet, payment, (coins, p) => {
        let r;
        try {
          r = buildPayment(MAINNET, coins, { ...p, to: TO, changeAddress: CHANGE });
        } catch (e) {
          expect(e).toBeInstanceOf(PaymentError);
          // A refusal must be true: not enough coins for even the smallest possible payment.
          if (p.sendAll) {
            const worth = coins.filter((c) => c.value > 148n * p.feePerByte);
            expect(total(worth) - estimateSize(worth.length, 1) * p.feePerByte).toBeLessThan(DUST);
          } else {
            expect(p.amount < DUST || total(coins) < p.amount + estimateSize(Math.min(coins.length, 600), 1) * p.feePerByte
              || coins.length > 600).toBe(true);
          }
          return;
        }
        const tx = Transaction.fromRaw(hexToBytes(r.hex));
        const byId = new Map(coins.map((c) => [c.txid, c]));
        let inSum = 0n;
        for (let i = 0; i < tx.inputsLength; i++) {
          const c = byId.get(bytesToHex(tx.getInput(i).txid!));
          expect(c).toBeDefined();
          inSum += c!.value;
        }
        const outs = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i));
        const outSum = outs.reduce((s, o) => s + o.amount!, 0n);
        expect(inSum).toBe(outSum + r.fee);
        expect(r.fee).toBe(inSum - outSum);
        // Payee first, with exactly the amount; anything else is our change.
        expect(bytesToHex(outs[0]!.script!)).toBe(bytesToHex(addressScript(MAINNET, TO)));
        expect(outs[0]!.amount).toBe(r.amount);
        if (!p.sendAll) expect(r.amount).toBe(p.amount);
        else expect(outs).toHaveLength(1);
        if (outs.length === 2) {
          expect(bytesToHex(outs[1]!.script!)).toBe(bytesToHex(addressScript(MAINNET, CHANGE)));
          expect(outs[1]!.amount).toBe(r.change);
        } else expect(r.change).toBe(0n);
        expect(outs.length).toBeLessThanOrEqual(2);
        for (const o of outs) expect(o.amount!).toBeGreaterThanOrEqual(DUST);
        // Fee: at least the network minimum for the real size, at most the
        // asked rate for the estimate plus change too small to keep.
        const size = BigInt(r.size);
        expect(r.fee).toBeGreaterThanOrEqual(size * MAINNET.minFeePerByte);
        const floor = DUST > 148n * p.feePerByte ? DUST : 148n * p.feePerByte;
        expect(r.fee).toBeLessThan(estimateSize(tx.inputsLength, 2) * p.feePerByte + floor);
        // Every input is one of our coins, used once.
        expect(new Set(Array.from({ length: tx.inputsLength }, (_, i) => bytesToHex(tx.getInput(i).txid!))).size).toBe(tx.inputsLength);
      }),
      RUNS,
    );
  });

  it('serialises and reads back to the same transaction and id', () => {
    fc.assert(
      fc.property(wallet, payment, (coins, p) => {
        let r;
        try {
          r = buildPayment(MAINNET, coins, { ...p, to: TO, changeAddress: CHANGE });
        } catch {
          return;
        }
        const back = Transaction.fromRaw(hexToBytes(r.hex));
        expect(back.hex).toBe(r.hex);
        expect(back.id).toBe(r.txid);
        expect(r.hex.length / 2).toBe(r.size);
      }),
      { numRuns: 150 },
    );
  });

  it('a payment that fits is never refused, and the fee for it never goes above 100 times the minimum', () => {
    fc.assert(
      // Every coin is at least 1 NEMB, so an amount up to 0.99 NEMB always leaves room for the fee
      // (6 inputs and change cost under 0.01 NEMB at the minimum rate). Found by this test: 1 NEMB minus
      // 191 999 favils is rightly refused, as the fee for it is 192 000.
      fc.property(fc.array(fc.bigInt(NEMB, 1000n * NEMB), { minLength: 1, maxLength: 6 }), fc.bigInt(DUST, NEMB - NEMB / 100n), (vs, amount) => {
        const coins = vs.map((v, i) => coin(i, v));
        const r = buildPayment(MAINNET, coins, { to: TO, amount, sendAll: false, feePerByte: MAINNET.minFeePerByte, changeAddress: CHANGE });
        expect(r.amount).toBe(amount);
        expect(r.fee).toBeLessThanOrEqual(BigInt(r.size) * MAINNET.minFeePerByte * 100n);
      }),
      { numRuns: 150 },
    );
  });

  it('a fee rate outside the minimum to 100 times the minimum is refused', () => {
    fc.assert(
      fc.property(fc.oneof(fc.bigInt(0n, MAINNET.minFeePerByte - 1n), fc.bigInt(MAINNET.minFeePerByte * 100n + 1n, 10n ** 12n)), (rate) => {
        expect(() => buildPayment(MAINNET, [coin(0, 10n * NEMB)], { to: TO, amount: NEMB, sendAll: false, feePerByte: rate, changeAddress: CHANGE }))
          .toThrow(PaymentError);
      }),
      { numRuns: 100 },
    );
  });
});

describe('amount text properties', () => {
  it('format then parse gives the same amount, for every amount the wallet can show', () => {
    fc.assert(fc.property(fc.bigInt(0n, 999_999_999n * NEMB + NEMB - 1n), (a) => {
      expect(parseAmount(formatAmount(a))).toBe(a);
    }), { numRuns: 2000 });
  });
  it('any other text is either a clean amount or refused with a PaymentError', () => {
    fc.assert(fc.property(fc.string({ maxLength: 24 }), (t) => {
      try {
        const a = parseAmount(t);
        expect(a).toBeGreaterThanOrEqual(0n);
        expect(formatAmount(a)).toBe(formatAmount(parseAmount(formatAmount(a))));
      } catch (e) {
        expect(e).toBeInstanceOf(PaymentError);
      }
    }), { numRuns: 2000 });
  });
});
