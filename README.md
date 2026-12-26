# Nember Wallet (web)

A small wallet for **Nember (NEMB)**, the GPU-mineable proof-of-work coin
built for the graphics cards people almost threw away.
*Old cards. Warm homes. Nothing wasted.*

It runs in the browser and keeps your keys on your own device. You can also
build it yourself as one HTML file that opens from disk (see below).

> **Write your recovery words on paper and keep them offline.** Anyone who
> has them can spend your coins. Nobody from Nember will ever ask for them.

- **Open it:** <https://wallet.nember.org>. This is the only official
  address: bookmark it. On a phone, add it to the home screen.
- **About it:** <https://nember.org/wallet>: how it keeps your keys safe,
  the current version and the SHA-256 of its file list.
- **Checksums:** the
  [release](https://github.com/nember-coin/nember-wallet/releases/latest)
  lists the SHA-256 of every file the site serves. There is no ready-made
  file to download.

## What it does

- One coin only: NEMB. BIP39 words (12 new, 12 or 24 to restore, optional
  extra passphrase), BIP44 path `m/44'/1036'/0'` (SLIP-0044 coin type 1036).
  The same words give the same addresses as Nember Core and the Android
  wallet.
- Receive with an address, a QR code or a `nember:` payment link; send by
  typing, pasting or scanning a QR code with the camera.
- Mined coins are spendable after 100 confirmations, as on the node.
  A waiting incoming payment can be sped up (child pays for parent).
- Address book with a warning before the first payment to a new address
  and a check for look-alike addresses.
- Sign a message to prove that an address is yours.
- Key for a shop: an extended public key (`xpub`) that lets a checkout such as
  Bitcart make a new address for every order. It cannot spend, but it shows
  all payments of the wallet, so use a separate wallet for a shop, and never
  give out a private key of it (with the xpub it opens the whole wallet).
- Encrypted backup file (words and address book).

## The server is not trusted

The wallet talks to the public ElectrumX servers `electrum.nember.org` and
`electrum2.nember.org` (WebSocket over TLS). It does not take their word for
anything that matters:

- Every block header is checked from a built-in checkpoint: chain links,
  EmberPow hash, difficulty (DGW) and median-time rules.
- Every transaction is proved with a merkle proof against a checked header,
  and its txid is computed from its own bytes.
- Both servers are asked and compared. Coins count as confirmed only as far
  as both agree; if one is missing or they disagree, sending stops.
- A server on another chain (wrong genesis) is refused.
- The fee rate is capped, the signed payment's amounts are checked to add
  up, and every payment is shown in full (address, amount and fee) before it
  is sent.
- Server text is shown only as plain text, never as links or markup.

## In the browser

- The words are stored only encrypted: scrypt (N = 2^17) and AES-GCM, with a
  password of at least 10 characters. A passkey (fingerprint, face, Windows
  Hello or a security key) can open the wallet too, through WebAuthn PRF.
- The wallet locks itself after a few minutes without use. Showing the words,
  the key for a shop or making a backup file asks for the password again (not
  in a wallet opened without saving, which has no password).
- A strict Content-Security-Policy with Trusted Types, no inline code, no
  third-party scripts, fonts or trackers. Every script and style sheet has a
  Subresource Integrity hash.
- No accounts, no analytics, no data about you on any server: the servers
  only see the addresses the wallet asks about, as with any light wallet.

## Build and check it yourself

Needs Node.js 24.

```
npm ci
npm run typecheck
npm test
npm run build       # dist/nember-wallet.html (one file) + dist/SHA256SUMS
npm run build:web   # dist-web/ (the web version) + dist-web/SHA256SUMS
```

Dependencies are pinned to exact versions, install scripts are turned off
(`.npmrc`), and the code is not minified, so it can be read.

**The build is reproducible:** the same commit gives byte-for-byte the same
files on every machine. `scripts/repro-docker.sh` builds the committed code
in a clean Linux container with a pinned Node image, runs the tests, and
compares every SHA-256 with your own build (or with the `SHA256SUMS` of a
release). For the web version, compare the SHA-256 of `dist-web/SHA256SUMS`
with the one on <https://nember.org/wallet>.

Browser tests (Chromium, Firefox, WebKit and a phone profile) use
Playwright: `npx playwright install` once, then `npx playwright test`.
`e2e/README.md` describes the test that pays coins in and out on a private
test network.

## Layout

| Folder | What is there |
| --- | --- |
| `src/` | The wallet: keys, vault, payments, Electrum client, header checks, EmberPow, user interface |
| `test/` | Unit and property tests, official BIP39/BIP32 and EmberPow vectors, recorded mainnet answers |
| `e2e/` | Browser tests |
| `scripts/` | Builds, the reproducible build check, and read-only tools that compare the wallet with a Nember node |
| `deploy/` | The small edge script that serves the web version with its security headers |
| `assets/` | Logo, icons and fonts (Inter and Space Grotesk, SIL Open Font License) |

## Reporting a security problem

Please report it privately, not in a public issue: see
[SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE). The fonts keep their own license
(`assets/fonts/OFL-*.txt`).
