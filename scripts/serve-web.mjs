// Local test server for dist-web/: serves the files with the headers from
// _headers, the way Cloudflare does, so the strict policy is tested before
// anything is uploaded. For local testing only (binds 127.0.0.1).
// Usage: node scripts/serve-web.mjs [dir] [port]
// Copyright (c) 2026 Nember developers. MIT license.
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const dir = process.argv[2] ?? 'dist-web';
const port = Number(process.argv[3] ?? 8650);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '': 'text/plain; charset=utf-8',
};

/** _headers: a path line, then indented "Name: value" lines. "*" matches anything. */
function rules() {
  const out = [];
  for (const line of readFileSync(join(dir, '_headers'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) out.push({ re: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`), h: [] });
    else {
      const i = line.indexOf(':');
      out.at(-1).h.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return out;
}

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = normalize(path === '/' ? '/index.html' : path).replace(/^[/\\]+/, '');
  const file = join(dir, rel);
  if (rel.startsWith('..') || rel === '_headers' || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  // This server speaks plain http on 127.0.0.1 only. WebKit applies
  // upgrade-insecure-requests even to localhost, so every script would be
  // fetched over https and fail; drop just that one directive here. The real
  // site is https, where it stays.
  for (const r of rules()) if (r.re.test(path)) for (const [k, v] of r.h)
    res.setHeader(k, k.toLowerCase() === 'content-security-policy' ? v.replace(/;\s*upgrade-insecure-requests\b/, '') : v);
  res.setHeader('content-type', types[extname(file)] ?? 'application/octet-stream');
  res.end(readFileSync(file));
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/  (${dir})`));
