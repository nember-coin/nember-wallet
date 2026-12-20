import { describe, expect, it } from 'vitest';
import { Transaction } from '@scure/btc-signer';
import { hex } from '@scure/base';
import { Keychain } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { buildSpeedUp, feeOf, type Parent } from '../src/cpfp.ts';
import { PaymentError, buildPayment, type Spendable } from '../src/tx.ts';
import { waitingParent, type WalletState } from '../src/wallet.ts';

const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const kc = new Keychain(MAINNET, WORDS);
const NEMB = 100_000_000n;
const MIN = MAINNET.minFeePerByte;

/** A made-up earlier transaction that pays `value` to receive address `index`. */
function coin(index: number, value: bigint): Spendable {
  const prev = new Transaction({ version: 2, allowUnknownInputs: true });
  prev.addOutputAddress(kc.address(0, index), value, MAINNET.btc);
  prev.addInput({ txid: new Uint8Array(32).fill(index + 1), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  return { txid: prev.id, vout: 0, value, prevTx: prev.toBytes(true, false), privateKey: kc.privateKey(0, index) };
}

/** Our payment at the minimum fee, with change back to change address 0. */
function waiting(): { parent: Parent; paidFee: bigint } {
  const c = coin(0, 25n * NEMB);
  const s = buildPayment(MAINNET, [c], {
    to: 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y', amount: 10n * NEMB, sendAll: false, feePerByte: MIN, changeAddress: kc.address(1, 0),
  });
  const raw = hex.decode(s.hex);
  const fee = feeOf(raw, new Map([[c.txid, c.prevTx]]));
  expect(fee).toBe(s.fee);
  return {
    paidFee: s.fee,
    parent: { txid: s.txid, size: s.size, fee, coins: [{ txid: s.txid, vout: 1, value: s.change, prevTx: raw, privateKey: kc.privateKey(1, 0) }] },
  };
}

describe('speed up (child pays for parent)', () => {
  it('spends the change back to the wallet so the pair pays the target rate', () => {
    const { parent } = waiting();
    const target = 3n * MIN;
    const s = buildSpeedUp(MAINNET, parent, target, kc.address(1, 1));
    const tx = Transaction.fromRaw(hex.decode(s.hex));
    expect(tx.inputsLength).toBe(1);
    expect(hex.encode(tx.getInput(0).txid!)).toBe(parent.txid);
    expect(tx.outputsLength).toBe(1);
    expect(s.amount + s.fee).toBe(parent.coins[0]!.value); // nothing leaves the wallet but the fee
    expect(s.packageRate).toBeGreaterThanOrEqual(target);
    expect((parent.fee + s.fee) / BigInt(parent.size + s.size)).toBeLessThan(target * 2n); // not wildly more
  });

  it('refuses when there is nothing of ours to spend, or the coins are too small, or the fee would be absurd', () => {
    const { parent } = waiting();
    expect(() => buildSpeedUp(MAINNET, { ...parent, coins: [] }, 3n * MIN, kc.address(1, 1))).toThrow(/no coins to this wallet/);
    const tiny = { ...parent, coins: [{ ...parent.coins[0]!, value: 1000n }] };
    expect(() => buildSpeedUp(MAINNET, tiny, 3n * MIN, kc.address(1, 1))).toThrow(PaymentError);
    expect(() => buildSpeedUp(MAINNET, parent, 500n * MIN, kc.address(1, 1))).toThrow(/unreasonably high/);
    expect(() => buildSpeedUp(MAINNET, parent, MIN - 1n, kc.address(1, 1))).toThrow(/minimum/);
  });

  it('works out a fee only from matching previous transactions', () => {
    const c = coin(0, 25n * NEMB);
    const s = buildPayment(MAINNET, [c], {
      to: 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y', amount: NEMB, sendAll: false, feePerByte: MIN, changeAddress: kc.address(1, 0),
    });
    const raw = hex.decode(s.hex);
    expect(() => feeOf(raw, new Map())).toThrow(/missing/);
    expect(() => feeOf(raw, new Map([[c.txid, coin(1, NEMB).prevTx]]))).toThrow(/does not match/);
  });

  it('reads a waiting payment from the server, checking every transaction against its id', async () => {
    const c = coin(0, 25n * NEMB);
    const s = buildPayment(MAINNET, [c], {
      to: 'NcTc4LrAGBq8GxHMQZPBCi3Bmb6AhXMX6y', amount: NEMB, sendAll: false, feePerByte: MIN, changeAddress: kc.address(1, 0),
    });
    const txs: Record<string, string> = { [s.txid]: s.hex, [c.txid]: hex.encode(c.prevTx) };
    const server = { request: async (_m: string, p: unknown[]) => txs[p[0] as string] };
    const state = {
      coins: [{ txid: s.txid, vout: 1, value: s.change, height: 0, chain: 1, index: 0, coinbase: false }],
      history: [{ txid: s.txid, height: 0, delta: -(NEMB + s.fee) }],
    } as unknown as WalletState;
    const p = await waitingParent(server, kc, state, s.txid);
    expect(p.fee).toBe(s.fee);
    expect(p.size).toBe(s.size);
    expect(p.coins.map((x) => x.value)).toEqual([s.change]);
    expect(buildSpeedUp(MAINNET, p, 3n * MIN, kc.address(1, 1)).packageRate).toBeGreaterThanOrEqual(3n * MIN);

    txs[c.txid] = hex.encode(coin(1, NEMB).prevTx); // a lying server
    await expect(waitingParent(server, kc, state, s.txid)).rejects.toThrow(/different transaction/);
    const confirmed = { ...state, history: [{ txid: s.txid, height: 25000, delta: 0n }] } as WalletState;
    await expect(waitingParent(server, kc, confirmed, s.txid)).rejects.toThrow(/already in a block/);
  });
});
