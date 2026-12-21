// Builds dist-web/: the hosted wallet (wallet.nember.org), the same code as the
// single-file wallet. Plain static files: index.html, one script, one style
// sheet (both with SRI), a web app manifest, icons, and _headers with the
// security headers for Cloudflare. SHA256SUMS lists every file, so anyone can
// compare the live site with the release.
// No service worker: a bad one would stay in browsers after a fix.
// Usage: node scripts/build-web.mjs [--dev-servers ws://127.0.0.1:50003,...]
// --dev-servers makes a development build in dist-web-dev/ (never released).
// Copyright (c) 2026 Nember developers. MIT license.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { FONT_LICENSES, FONTS, fontBytes, fontCss } from './fonts.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []),
);
const servers = args['dev-servers'] ? args['dev-servers'].split(',') : null;
const outDir = servers ? 'dist-web-dev' : 'dist-web';
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const mainnetServers = ['wss://electrum.nember.org:50004', 'wss://electrum2.nember.org:50004'];

// The network list in the code must be exactly what the CSP allows.
const netSrc = readFileSync('src/network.ts', 'utf8');
for (const s of mainnetServers) if (!netSrc.includes(`'${s}'`)) throw new Error(`server list changed: ${s}`);

const result = await build({
  entryPoints: ['src/ui.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  platform: 'browser',
  minify: false,
  write: false,
  charset: 'utf8',
  legalComments: 'inline',
  define: { __NETWORK__: JSON.stringify('mainnet'), __SERVERS__: JSON.stringify(servers) },
  logLevel: 'warning',
});
const script = result.outputFiles[0].text;
const sha = (alg, data, enc) => createHash(alg).update(data).digest(enc);
const short = (data) => sha('sha256', data, 'hex').slice(0, 12);
const sri = (data) => `sha384-${sha('sha384', data, 'base64')}`;
// Names carry the content hash, so a browser never mixes an old file with a new page.
const jsName = `app.${short(script)}.js`;
// The brand fonts are files of their own (font-<name>.<hash>.woff2); their licenses sit next to them.
const fontFiles = Object.fromEntries(FONTS.map((f) => [`font-${f.file.replace('.woff2', '')}.${short(fontBytes(f))}.woff2`, fontBytes(f)]));
const fontName = (f) => Object.keys(fontFiles)[FONTS.indexOf(f)];
const style = '/* Fonts: Inter and Space Grotesk (Latin subsets), SIL OFL 1.1: see /OFL-Inter.txt and /OFL-SpaceGrotesk.txt */\n' +
  fontCss((f) => `/${fontName(f)}`) + readFileSync('src/style.css', 'utf8');
const cssName = `style.${short(style)}.css`;

const connect = servers ?? mainnetServers;
const cspCommon = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  `connect-src ${connect.join(' ')}`,
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
];
// The page also carries the policy in a meta tag, in case the host ever drops
// the headers. frame-ancestors only works as a header.
const cspHeader = [...cspCommon, "frame-ancestors 'none'", 'upgrade-insecure-requests'].join('; ');
const cspMeta = cspCommon.join('; ');

const head = [
  '<meta name="theme-color" content="#14161A">',
  '<meta name="apple-mobile-web-app-title" content="Nember">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<link rel="manifest" href="/manifest.webmanifest">',
  '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">',
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
  '',
].join('\n');

const logo = 'data:image/svg+xml;base64,' + readFileSync('assets/logo-small.svg').toString('base64');
const coin = 'data:image/svg+xml;base64,' + readFileSync('assets/coin-b1.svg').toString('base64');
const tpl = readFileSync('src/page.html', 'utf8');
const keys = /\{\{(CSP|VERSION|LOGO|COIN|HEAD|STYLE_TAG|SCRIPT_TAG|FOOTER)\}\}/g;
if (/\{\{[A-Z_]+\}\}/.test(tpl.replace(keys, ''))) throw new Error('unknown placeholder in page.html');
const fill = {
  CSP: cspMeta,
  VERSION: version,
  LOGO: logo, COIN: coin,
  HEAD: head,
  STYLE_TAG: `<link rel="stylesheet" href="/${cssName}" integrity="${sri(style)}">`,
  SCRIPT_TAG: `<script src="/${jsName}" integrity="${sri(script)}"></script>`,
  FOOTER: 'Open source, MIT license. Compare this site with the SHA256 list of the release before use: github.com/nember-coin/nember-wallet/releases',
};
// Replace in one pass, so inserted text is never scanned for placeholders again.
const html = tpl.replace(keys, (_, k) => fill[k]);

const manifest = JSON.stringify({
  name: 'Nember Wallet',
  short_name: 'Nember',
  description: 'Nember (NEMB) wallet. Your keys stay on your device.',
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#14161A',
  theme_color: '#14161A',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}, null, 2) + '\n';

const headers = `/*
  Content-Security-Policy: ${cspHeader}
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  Strict-Transport-Security: max-age=63072000; includeSubDomains
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Permissions-Policy: camera=(self), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), clipboard-read=(), browsing-topics=()
/
  Cache-Control: no-cache
/index.html
  Cache-Control: no-cache
/manifest.webmanifest
  Cache-Control: no-cache
/app.*
  Cache-Control: public, max-age=31536000, immutable
/style.*
  Cache-Control: public, max-age=31536000, immutable
/font-*
  Cache-Control: public, max-age=31536000, immutable
`;
if (headers.split('\n').some((l) => l.length > 2000)) throw new Error('a header line is longer than Cloudflare allows');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const files = {
  'index.html': html,
  [jsName]: script,
  [cssName]: style,
  'manifest.webmanifest': manifest,
  _headers: headers,
  ...fontFiles,
};
for (const [name, data] of Object.entries(files)) writeFileSync(`${outDir}/${name}`, data);
// RFC 9116 contact file. Expires is fixed (not the build time) so builds stay reproducible: renew it each year.
mkdirSync(`${outDir}/.well-known`, { recursive: true });
writeFileSync(`${outDir}/.well-known/security.txt`, [
  'Contact: https://github.com/nember-coin/nember-wallet/security/advisories/new',
  'Expires: 2027-12-21T00:00:00.000Z',
  'Policy: https://github.com/nember-coin/nember-wallet/blob/main/SECURITY.md',
  'Preferred-Languages: en',
  'Canonical: https://wallet.nember.org/.well-known/security.txt',
  '',
].join('\n'));
for (const f of readdirSync('assets/web')) copyFileSync(`assets/web/${f}`, `${outDir}/${f}`);
// Line endings as in git (LF), whatever the checkout made of them, so every machine builds the same bytes.
for (const f of FONT_LICENSES) writeFileSync(`${outDir}/${f}`, readFileSync(`assets/fonts/${f}`, 'utf8').replace(/\r\n?/g, '\n'));

const names = readdirSync(outDir, { recursive: true })
  .map((f) => f.replace(/\\/g, '/'))
  .filter((f) => f !== 'SHA256SUMS' && f !== '.well-known')
  .sort();
const sums = names.map((f) => `${sha('sha256', readFileSync(`${outDir}/${f}`), 'hex')}  ${f}`).join('\n') + '\n';
writeFileSync(`${outDir}/SHA256SUMS`, sums);
process.stdout.write(sums);
console.log(`${outDir}/  ${names.length} files  SHA256SUMS sha256 ${sha('sha256', sums, 'hex')}`);
