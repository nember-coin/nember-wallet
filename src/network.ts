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
  // Block 9600, checked on 2026-12-08 on two independent mainnet nodes; the
  // frontier was computed from the node's block hashes on 2026-12-09 and its
  // root (90ba6afc…4c10) matched ElectrumX's blockchain.block.header [9600, 9600].
  checkpoint: {
    height: 9600,
    hash: '0000000004e60b22650f814b2b92be59b2561ab0f746a8523559557ebbb41332',
    frontier: [
      { size: 8192, root: 'ead52d00a9a27ea2a02428f3f979d4bf343f30f382a5f6f1829f88d65c3ba21c' },
      { size: 1024, root: '7af1939b9eaa9875bfb7ef831ae97cbe6148e1fdfe79c334c4bbee147c6e1d96' },
      { size: 256, root: '4ea33ca2f56e78631b3f0921bcaefae27442fcf30c59ca47174c68103f253eeb' },
      { size: 128, root: '33e11ddc62ed93f794246e9de448eb10b63536a223eec24b08a30f87db01c248' },
      { size: 1, root: '0000000004e60b22650f814b2b92be59b2561ab0f746a8523559557ebbb41332' },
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
