// Builds dist/nember-wallet.html: one file, readable (not minified) code,
// a strict Content-Security-Policy, and its SHA256 in dist/SHA256SUMS.
// Usage: node scripts/build.mjs [--network mainnet|testnet] [--dev-servers ws://127.0.0.1:50003,...]
// --dev-servers makes a development build for local test servers: it goes to
// dist-dev/, says DEVELOPMENT BUILD on the page, and is never released.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { FONT_LICENSES, fontBytes, fontCss } from './fonts.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []),
);
const network = args.network ?? 'mainnet';
const servers = args['dev-servers'] ? args['dev-servers'].split(',') : null;
if (!['mainnet', 'testnet'].includes(network)) throw new Error('unknown network');
if (network === 'testnet' && !servers) throw new Error('testnet has no public servers: give --dev-servers');
const out = servers ? `dist-dev/nember-wallet-dev-${network}.html` : 'dist/nember-wallet.html';
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const mainnetServers = ['wss://electrum.nember.org:50004', 'wss://electrum2.nember.org:50004'];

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
  define: { __NETWORK__: JSON.stringify(network), __SERVERS__: JSON.stringify(servers) },
  logLevel: 'warning',
});
const script = result.outputFiles[0].text;
// The brand fonts go inline as data: URIs, with their license (SIL OFL 1.1) in a comment.
// Line ends as the HTML parser leaves them (CR LF becomes LF), or the CSP hash would not match.
const licenses = FONT_LICENSES.map((f) => readFileSync(`assets/fonts/${f}`, 'utf8').replace(/\r\n?/g, '\n')).join('\n');
if (licenses.includes('*/')) throw new Error('comment end inside a font license');
const style = `/* Fonts: Inter and Space Grotesk (Latin subsets).\n${licenses}*/\n` +
  fontCss((f) => `data:font/woff2;base64,${fontBytes(f).toString('base64')}`) + readFileSync('src/style.css', 'utf8');
if (/<\/script/i.test(script) || /<\/style/i.test(style)) throw new Error('closing tag inside inline code');
if (/\r/.test(style) || /\r/.test(script)) throw new Error('CR inside inline code: the CSP hash would not match');
// The network list in the code must be exactly what the CSP allows.
const src = readFileSync('src/network.ts', 'utf8');
for (const s of mainnetServers) if (!src.includes(`'${s}'`)) throw new Error(`server list changed: ${s}`);

const hash = (s) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const connect = servers ?? mainnetServers;
const csp = [
  "default-src 'none'",
  `script-src ${hash(script)}`,
  `style-src ${hash(style)}`,
  'img-src data:',
  'font-src data:',
  `connect-src ${connect.join(' ') || "'none'"}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const logo = 'data:image/svg+xml;base64,' + readFileSync('assets/logo-small.svg').toString('base64');
const coin = 'data:image/svg+xml;base64,' + readFileSync('assets/coin-b1.svg').toString('base64');

const tpl = readFileSync('src/page.html', 'utf8');
const fill = {
  CSP: csp, VERSION: version, LOGO: logo, COIN: coin, HEAD: '',
  STYLE_TAG: `<style>${style}</style>`,
  SCRIPT_TAG: `<script>${script}</script>`,
  FOOTER: 'Open source, MIT license. Build this file yourself from the source: github.com/nember-coin/nember-wallet',
};
// Replace in one pass, so inserted code is never scanned for placeholders again.
const html = tpl.replace(/\{\{(CSP|VERSION|LOGO|COIN|HEAD|STYLE_TAG|SCRIPT_TAG|FOOTER)\}\}/g, (_, k) => fill[k]);
if (/\{\{[A-Z_]+\}\}/.test(tpl.replace(/\{\{(CSP|VERSION|LOGO|COIN|HEAD|STYLE_TAG|SCRIPT_TAG|FOOTER)\}\}/g, ''))) throw new Error('unknown placeholder in page.html');

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
const sum = createHash('sha256').update(html).digest('hex');
if (!servers) writeFileSync(`${dirname(out)}/SHA256SUMS`, `${sum}  ${basename(out)}
`);
console.log(`${out}  ${(html.length / 1024).toFixed(0)} KiB  sha256 ${sum}`);
