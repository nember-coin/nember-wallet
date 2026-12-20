# Wallet browser test on a private test network

Runs the real wallet page (a development build for testnet) in a browser and
pays coins in and out through a local ElectrumX. Nothing touches mainnet.

Needs, on the same machine:

- a Nember testnet node with a funded wallet (block rewards at least 100 blocks deep),
- ElectrumX (`NET=testnet`) reading that node, with a `ws://` service,
- a way to mine blocks on demand.

Environment:

| Variable | Meaning |
| --- | --- |
| `NEMBER_TN_CLI` | Command that runs `nember-cli` for the test node, e.g. `docker exec tn-a nember-cli -datadir=/data` (words separated by spaces) |
| `NEMBER_TN_MINE` | Command that mines until the height given as its last argument, e.g. a script around your miner |
| `NEMBER_TN_WS` | ElectrumX websocket, e.g. `ws://127.0.0.1:51003` |

```
node scripts/build.mjs --network testnet --dev-servers $NEMBER_TN_WS
npx playwright test
```
