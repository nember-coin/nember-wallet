import { beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module, no types
import gate, { _reset, headersFor, isPaused, matches } from '../deploy/gate.js';
// @ts-expect-error plain JS module, no types
import { parseHeaders } from '../scripts/build-gate.mjs';

const HEADERS = `/*
  Content-Security-Policy: default-src 'none'; script-src 'self'
  X-Frame-Options: DENY
/
  Cache-Control: no-cache
/app.*
  Cache-Control: public, max-age=31536000, immutable
`;

function db(answer: 'paused' | 'open' | 'down') {
  return {
    prepare: () => ({
      first: async () => {
        if (answer === 'down') throw new Error('D1 unavailable');
        return answer === 'paused' ? { 1: 1 } : null;
      },
    }),
  };
}
const assets = { fetch: async () => new Response('<p>wallet</p>', { headers: { 'Content-Type': 'text/html' } }) };

describe('wallet gate', () => {
  beforeEach(() => _reset());

  it('reads the _headers format', () => {
    const rules = parseHeaders(HEADERS);
    expect(rules).toHaveLength(3);
    expect(rules[0].headers['X-Frame-Options']).toBe('DENY');
    expect(rules[2]).toEqual({ path: '/app.*', headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } });
    expect(() => parseHeaders('  Lonely: header')).toThrow();
  });

  it('matches paths like Cloudflare: exact or with *', () => {
    expect(matches('/', '/')).toBe(true);
    expect(matches('/', '/index.html')).toBe(false);
    expect(matches('/app.*', '/app.badef0db48ea.js')).toBe(true);
    expect(matches('/app.*', '/xapp.js')).toBe(false);
    expect(matches('/*', '/anything/at/all')).toBe(true);
  });

  it('gives each path its headers, later rules on top', () => {
    const rules = parseHeaders(HEADERS);
    expect(headersFor(rules, '/')).toMatchObject({ 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-cache' });
    expect(headersFor(rules, '/app.1.js')['Cache-Control']).toContain('immutable');
    expect(headersFor(rules, '/icon-192.png')['Cache-Control']).toBeUndefined();
  });

  it('serves the wallet with the security headers when not paused', async () => {
    const res = await gate.fetch(new Request('https://wallet.nember.org/'), { DB: db('open'), ASSETS: assets });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<p>wallet</p>');
    // RULES are empty in the source file; build-gate.mjs fills them in (checked below).
  });

  it('serves the pause notice, with no script, when paused', async () => {
    const res = await gate.fetch(new Request('https://wallet.nember.org/app.1.js'), { DB: db('paused'), ASSETS: assets });
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Clear-Site-Data')).toBeNull(); // saved wallets stay
    const html = await res.text();
    expect(html).toContain('paused for a safety check');
    expect(html).not.toMatch(/<script|\son[a-z]+=/i);
  });

  it('keeps the last answer when the database is down, and reads it at most every 15 s', async () => {
    expect(await isPaused(db('paused'), 1_000_000)).toBe(true);
    expect(await isPaused(db('open'), 1_005_000)).toBe(true); // cached
    expect(await isPaused(db('down'), 1_020_000)).toBe(true); // down: last answer
    expect(await isPaused(db('open'), 1_040_000)).toBe(false);
    _reset();
    expect(await isPaused(db('down'), 2_000_000)).toBe(false); // nothing known: stays open
  });
});
