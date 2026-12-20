// Makes signed test payments for scripts/node-check.sh (no network, made-up coins).
import { Transaction } from '@scure/btc-signer';
import { Keychain } from '../src/keys.ts';
import { MAINNET } from '../src/network.ts';
import { buildPayment, type Spendable } from '../src/tx.ts';
import { hex } from '@scure/base';

const kc = new Keychain(MAINNET, 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
function coin(index: number, value: bigint, seed: number): Spendable & { script: string } {
  const prev = new Transaction({ version: 2, allowUnknownInputs: true });
  prev.addOutputAddress(kc.address(0, index), value, MAINNET.btc);
  prev.addInput({ txid: new Uint8Array(32).fill(seed), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  return { txid: prev.id, vout: 0, value, prevTx: prev.toBytes(true, false), privateKey: kc.privateKey(0, index),
    script: hex.encode(prev.getOutput(0).script!) };
}
const coins = [coin(0, 300_000_000n, 1), coin(2, 200_000_000n, 2), coin(4, 50_000_000n, 3)];
const s = buildPayment(MAINNET, coins, { to: kc.address(0, 7), amount: 420_000_000n, sendAll: false, feePerByte: 1000n, changeAddress: kc.address(1, 0) });
console.log(JSON.stringify({
  hex: s.hex, txid: s.txid, fee: s.fee.toString(), amount: s.amount.toString(), change: s.change.toString(),
  to: kc.address(0, 7), changeAddress: kc.address(1, 0),
  prevtxs: coins.map((c) => ({ txid: c.txid, vout: 0, scriptPubKey: c.script, amount: Number(c.value) / 1e8 })),
}));
