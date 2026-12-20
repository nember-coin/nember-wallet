import { describe, expect, it } from 'vitest';
import { Transaction } from '@scure/btc-signer';
import { hex } from '@scure/base';
import { Keychain } from '../src/keys.ts';
import { MAINNET, TESTNET } from '../src/network.ts';
import { DUST, PaymentError, buildPayment, estimateSize, formatAmount, parseAmount, type Spendable } from '../src/tx.ts';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const kc = new Keychain(MAINNET, WORDS);

/** A made-up earlier transaction that pays `value` to receive address `index`. */
function coin(index: number, value: bigint, seed = index): Spendable {
  const prev = new Transaction({ version: 2, allowUnknownInputs: true });
  prev.addOutputAddress(kc.address(0, index), value, MAINNET.btc);
  prev.addInput({ txid: new Uint8Array(32).fill(seed + 1), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = prev.toBytes(true, false);
  return { txid: prev.id, vout: 0, value, prevTx: raw, privateKey: kc.privateKey(0, index) };
}

const NEMB = 100_000_000n;
const to = 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y';
const change = kc.address(1, 0);

describe('amounts', () => {
  it('parses and formats', () => {
    expect(parseAmount('1')).toBe(NEMB);
    expect(parseAmount(' 12.5 ')).toBe(1_250_000_000n);
    expect(parseAmount('0.00000001')).toBe(1n);
    expect(formatAmount(1_250_000_000n)).toBe('12.5');
    expect(formatAmount(1n)).toBe('0.00000001');
    expect(formatAmount(25n * NEMB)).toBe('25');
    for (const bad of ['', '-1', '1e5', '1,5', '0.000000001', '.5', '1.', 'NaN', '1234567890']) {
      expect(() => parseAmount(bad), bad).toThrow(PaymentError);
    }
  });
});

describe('buildPayment', () => {
  const base = { to, amount: 10n * NEMB, sendAll: false, feePerByte: 1000n, changeAddress: change };

  it('pays the amount, returns change and pays at least the minimum fee', () => {
    const s = buildPayment(MAINNET, [coin(0, 25n * NEMB)], base);
    const tx = Transaction.fromRaw(hex.decode(s.hex));
    expect(tx.version).toBe(2);
    expect(tx.inputsLength).toBe(1);
    expect(tx.outputsLength).toBe(2);
    expect(tx.getOutput(0).amount).toBe(10n * NEMB);
    expect(tx.getOutput(1).amount).toBe(s.change);
    expect(s.amount + s.change + s.fee).toBe(25n * NEMB);
    expect(s.fee).toBeGreaterThanOrEqual(BigInt(s.size) * 1000n);
    expect(s.fee).toBe(estimateSize(1, 2) * 1000n);
    expect(s.txid).toBe(tx.id);
  });

  it('takes the largest coins first and only as many as needed', () => {
    const coins = [coin(0, 1n * NEMB), coin(1, 30n * NEMB), coin(2, 5n * NEMB)];
    const s = buildPayment(MAINNET, coins, { ...base, amount: 32n * NEMB });
    const tx = Transaction.fromRaw(hex.decode(s.hex));
    expect(tx.inputsLength).toBe(2);
    expect(hex.encode(tx.getInput(0).txid!)).toBe(coins[1]!.txid);
    expect(hex.encode(tx.getInput(1).txid!)).toBe(coins[2]!.txid);
  });

  it('sends everything with one output when asked', () => {
    const s = buildPayment(MAINNET, [coin(0, 3n * NEMB), coin(1, 2n * NEMB)], { ...base, sendAll: true });
    expect(s.change).toBe(0n);
    expect(s.amount + s.fee).toBe(5n * NEMB);
    expect(Transaction.fromRaw(hex.decode(s.hex)).outputsLength).toBe(1);
    expect(s.leftOut).toEqual({ coins: 0, value: 0n });
  });

  it('send everything leaves out coins worth less than their fee, and says so', () => {
    const s = buildPayment(MAINNET, [coin(0, 3n * NEMB), coin(1, 100_000n), coin(2, 148_000n)], { ...base, sendAll: true });
    expect(Transaction.fromRaw(hex.decode(s.hex)).inputsLength).toBe(1);
    expect(s.amount + s.fee).toBe(3n * NEMB);
    expect(s.leftOut).toEqual({ coins: 2, value: 248_000n });
  });

  it('gives tiny change to the fee instead of making dust', () => {
    const fee2 = estimateSize(1, 2) * 1000n;
    const s = buildPayment(MAINNET, [coin(0, 10n * NEMB + fee2 + 100n)], base);
    expect(s.change).toBe(0n);
    expect(s.fee).toBe(fee2 + 100n);
    expect(Transaction.fromRaw(hex.decode(s.hex)).outputsLength).toBe(1);
  });

  it('refuses what it cannot do safely', () => {
    const one = [coin(0, 25n * NEMB)];
    const cases: Array<[string, () => unknown]> = [
      ['not enough', () => buildPayment(MAINNET, one, { ...base, amount: 25n * NEMB })],
      ['dust', () => buildPayment(MAINNET, one, { ...base, amount: DUST - 1n })],
      ['fee too low', () => buildPayment(MAINNET, one, { ...base, feePerByte: 999n })],
      ['fee too high', () => buildPayment(MAINNET, one, { ...base, feePerByte: 100_001n })],
      ['bitcoin address', () => buildPayment(MAINNET, one, { ...base, to: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' })],
      ['testnet address', () => buildPayment(MAINNET, one, { ...base, to: new Keychain(TESTNET, WORDS).address(0, 0) })],
      ['no coins', () => buildPayment(MAINNET, [], base)],
      ['balance too small to send all', () => buildPayment(MAINNET, [coin(0, 1000n)], { ...base, sendAll: true })],
    ];
    for (const [name, f] of cases) expect(f, name).toThrow();
  });

  it('signs every input so that the signature checks out', () => {
    const coins = [coin(0, 2n * NEMB), coin(3, 2n * NEMB, 9)];
    const s = buildPayment(MAINNET, coins, { ...base, amount: 3n * NEMB });
    const tx = Transaction.fromRaw(hex.decode(s.hex), { disableScriptCheck: false });
    for (let i = 0; i < tx.inputsLength; i++) {
      const sig = tx.getInput(i).finalScriptSig!;
      // <sig ~71-73 bytes with SIGHASH_ALL> <33-byte compressed key>
      const sigLen = sig[0]!;
      expect(sig[sigLen]).toBe(0x01);
      expect(sig[sigLen + 1]).toBe(33);
    }
  });
});
