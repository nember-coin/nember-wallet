// Gate in front of the web wallet's static files (Cloudflare Workers Static Assets,
// run_worker_first). It does two things:
//  1. adds the security headers from dist-web/_headers (with run_worker_first the
//     platform does not apply that file, so the rules are copied in at build time:
//     scripts/build-gate.mjs writes dist-gate/worker.js from this file);
//  2. serves a short notice, with no script at all, while the wallet is paused.
//     The status checker pauses it when the live files differ from the release
//     (row 'wallet_pause' in its D1 database, bound here as DB, read only).
// It never clears site data: saved wallets stay in the browser, encrypted.
// Copyright (c) 2026 Nember developers. MIT license.

const RULES = /*RULES*/[];

const PAUSE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nember web wallet paused</title></head>
<body>
<h1>The web wallet is paused for a safety check</h1>
<p>Your coins are safe on the chain. Nothing is lost.</p>
<p>Do not type your recovery words into any page while the wallet is paused.</p>
<p>If you need your coins now, restore your recovery words in Nember Core or the Nember Android wallet.</p>
<p>News: <a href="https://nember.org">nember.org</a> and <a href="https://status.nember.org">status.nember.org</a>.</p>
</body></html>
`;

const PAUSE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Retry-After': '600',
};

/** _headers path patterns: exact, or with * standing for any characters. */
export function matches(pattern, path) {
  const re = new RegExp('^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(path);
}

/** The headers _headers gives a path: later rules add to, and override, earlier ones. */
export function headersFor(rules, path) {
  const out = {};
  for (const r of rules) if (matches(r.path, path)) Object.assign(out, r.headers);
  return out;
}

// The pause flag is read at most every 15 s per server, not on every request.
let flag = { t: 0, paused: false };

export async function isPaused(db, now = Date.now()) {
  if (now - flag.t < 15_000) return flag.paused;
  try {
    flag = { t: now, paused: !!(await db.prepare("SELECT 1 FROM snap WHERE k = 'wallet_pause'").first()) };
  } catch {
    // Database not reachable: keep the last answer. The wallet holds no coins
    // and asks no server for secrets, so a D1 outage must not take it down.
    flag = { t: now, paused: flag.paused };
  }
  return flag.paused;
}

export default {
  async fetch(req, env) {
    if (await isPaused(env.DB)) return new Response(PAUSE_HTML, { status: 503, headers: PAUSE_HEADERS });
    const res = await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(headersFor(RULES, new URL(req.url).pathname))) out.headers.set(k, v);
    return out;
  },
};

/** For tests: forget the cached flag. */
export function _reset() { flag = { t: 0, paused: false }; }
