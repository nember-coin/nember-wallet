#!/bin/bash
# Ask Nember Core (no network) which addresses it derives from the public BIP39
# test words. The wallet's tests must give the same addresses and key paths.
# Usage: core-vectors.sh [mainnet|testnet]
set -e
IMG=nember-node:4.8.5-9f1736a
W="abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
NETARG=""; [ "${1:-mainnet}" = testnet ] && NETARG="-testnet"
docker rm -f wallet-vectors >/dev/null 2>&1 || true
docker run -d --name wallet-vectors --network none $IMG $NETARG -mnemonic="$W" -connect=0 -listen=0 >/dev/null
CLI="docker exec wallet-vectors nember-cli -datadir=/data $NETARG"
for i in $(seq 1 30); do $CLI getwalletinfo >/dev/null 2>&1 && break; sleep 1; done
for i in 0 1 2 3 4; do
  a=$($CLI getnewaddress)
  echo "receive $a $($CLI validateaddress $a | sed -n 's/.*"hdkeypath": "\(.*\)".*/\1/p') $($CLI dumpprivkey $a)"
done
for i in 0 1; do
  a=$($CLI getrawchangeaddress)
  echo "change $a $($CLI validateaddress $a | sed -n 's/.*"hdkeypath": "\(.*\)".*/\1/p')"
done
docker rm -f wallet-vectors >/dev/null
