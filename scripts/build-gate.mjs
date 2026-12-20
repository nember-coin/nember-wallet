// Write dist-gate/worker.js: deploy/gate.js with the rules of dist-web/_headers
// copied in, so the gate sends exactly the headers the web build defines.
// Run after `npm run build:web`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

/** Parse the _headers format: a path line, then indented "Name: value" lines. */
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rules.push({ path: line.trim(), headers: {} }); continue; }
    const i = line.indexOf(':');
    if (i < 0 || rules.length === 0) throw new Error(`_headers: cannot read "${line.trim()}"`);
    rules.at(-1).headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return rules;
}

if (process.argv[1]?.endsWith('build-gate.mjs')) {
  const rules = parseHeaders(readFileSync('dist-web/_headers', 'utf8'));
  const src = readFileSync('deploy/gate.js', 'utf8');
  if (!src.includes('/*RULES*/[]')) throw new Error('deploy/gate.js: RULES marker missing');
  const out = src.replace('/*RULES*/[]', JSON.stringify(rules, null, 2));
  mkdirSync('dist-gate', { recursive: true });
  writeFileSync('dist-gate/worker.js', out);
  console.log(`dist-gate/worker.js  ${rules.length} header rules`);
}
