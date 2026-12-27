// Nember network constants. They come from the node's chainparams.cpp.
// Copyright (c) 2026 Nember developers. MIT license.

export interface NemberNetwork {
  name: 'mainnet' | 'testnet';
  /** btc-signer network object. Nember has no bech32 addresses; the prefix is unused. */
  btc: { bech32: string; pubKeyHash: number; scriptHash: number; wif: number };
  bip32: { public: number; private: number };
  /** SLIP-0044 coin type, as in Nember Core (nExtCoinType). */
  coinType: number;
  genesisHash: string;
  /** Unix time from which headers are 120-byte EmberPow headers (block 1 on). */
  emberpowActivationTime: number;
  /** Smallest fee rate the nodes relay: 0.01 NEMB per 1000 bytes. */
  minFeePerByte: bigint;
  servers: readonly string[];
  /** Highest target a block may have (consensus.powLimit; kawpowLimit is the same). */
  powLimit: bigint;
  /** A block checked by hand against the node. Every header is linked to it. */
  checkpoint: Checkpoint;
}

/**
 * A trusted block, and the Electrum header merkle tree over the hashes of
 * blocks 0..height, kept as its frontier: the roots of the perfect subtrees,
 * largest first (sizes are the binary digits of height + 1). Any older header
 * can then be proven with blockchain.block.header [h, height].
 * Made by scripts/checkpoint-gen.py from a node's block hashes.
 */
export interface Checkpoint {
  height: number;
  hash: string;
  frontier: ReadonlyArray<{ size: number; root: string }>;
}

const POW_LIMIT = BigInt('0x00000fffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');

export const COIN = 100_000_000n;

export const MAINNET: NemberNetwork = {
  name: 'mainnet',
  btc: { bech32: 'nemb', pubKeyHash: 0x35, scriptHash: 0x5c, wif: 0x96 },
  bip32: { public: 0x0488b21e, private: 0x0488ade4 },
  coinType: 1036,
  genesisHash: '00000010b16f7627ed7a7f1459fbffb84426f4aa49f04950940e400309fa2aa1',
  emberpowActivationTime: 1796230801,
  minFeePerByte: 1000n,
  servers: ['wss://electrum.nember.org:50004', 'wss://electrum2.nember.org:50004'],
  powLimit: POW_LIMIT,
  // Block 35000, checked on 2026-12-27: the same hash on four mainnet nodes.
  // The frontier comes from verifying every header after the previous checkpoint
  // (block 9600); its root (f4022cf2…14e2) matched blockchain.block.header
  // [35000, 35000] of both ElectrumX servers.
  checkpoint: {
    height: 35000,
    hash: '0000000007341ecd78e1ab5f539768ddca30998008a6166e254df0912a382aa9',
    frontier: [
      { size: 32768, root: 'dc708ee8882eefc628359536b163f04552a5a4839f64bf391f3292e456ace673' },
      { size: 2048, root: '6350a96fa814a07135f5164154aac580e271d362b927ef9d683b4f583602fc8a' },
      { size: 128, root: '4c38fb5a66146ff3095b9dcd780d57dbebb250f077cbe925d4a6df3e531e004c' },
      { size: 32, root: '5c3b374436fd7bf31dab5096cfe7d494158a0a6c4cceb2e8af1e16a9a57a6d67' },
      { size: 16, root: '502579d2d475f8d9f11c88a1468c0cf2822878f61663c12211b202cbf6076570' },
      { size: 8, root: '8a57820072bb012e3c4de69283b1360d266885523943769ef518da9498307d29' },
      { size: 1, root: '0000000007341ecd78e1ab5f539768ddca30998008a6166e254df0912a382aa9' },
    ],
  },
};

export const TESTNET: NemberNetwork = {
  name: 'testnet',
  btc: { bech32: 'tnemb', pubKeyHash: 0x41, scriptHash: 0x7f, wif: 0xc1 },
  bip32: { public: 0x043587cf, private: 0x04358394 },
  coinType: 1,
  genesisHash: '00000074ff21c81acbf69c542b1c7168c983973c9c540d1d65582ce431345772',
  emberpowActivationTime: 1795737601,
  minFeePerByte: 1000n,
  servers: [],
  powLimit: POW_LIMIT,
  // Test networks are short-lived: only the genesis block is fixed.
  checkpoint: {
    height: 0,
    hash: '00000074ff21c81acbf69c542b1c7168c983973c9c540d1d65582ce431345772',
    frontier: [{ size: 1, root: '00000074ff21c81acbf69c542b1c7168c983973c9c540d1d65582ce431345772' }],
  },
};
