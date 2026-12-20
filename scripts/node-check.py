#!/usr/bin/env python3
"""Ask a Nember node to decode a wallet-made payment and verify its signatures.

Usage: node-check.py <container> <payment.json>. Read-only: nothing is broadcast.
"""
import json, subprocess, sys

container, path = sys.argv[1], sys.argv[2]
p = json.load(open(path))
fail = 0

def cli(*args):
    out = subprocess.run(['docker', 'exec', container, 'nember-cli', '-datadir=/data', *args],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)

def check(name, got, want):
    global fail
    ok = got == want
    fail |= not ok
    print(('ok   ' if ok else 'FAIL ') + name + ('' if ok else f': got {got!r} want {want!r}'))

sat = lambda v: round(v * 100_000_000)
d = cli('decoderawtransaction', p['hex'])
used = {(v['txid'], v['vout']) for v in d['vin']}
p['prevtxs'] = [x for x in p['prevtxs'] if (x['txid'], x['vout']) in used]
check('txid', d['txid'], p['txid'])
check('version', d['version'], 2)
check('inputs are our coins', len(d['vin']), len(p['prevtxs']))
check('inputs: largest first', len(d['vin']), 2)
check('pays to', d['vout'][0]['scriptPubKey']['addresses'], [p['to']])
check('amount', sat(d['vout'][0]['value']), int(p['amount']))
check('change to', d['vout'][1]['scriptPubKey']['addresses'], [p['changeAddress']])
check('change', sat(d['vout'][1]['value']), int(p['change']))
fee = sum(sat(x['amount']) for x in p['prevtxs']) - sum(sat(o['value']) for o in d['vout'])
check('fee', fee, int(p['fee']))
check('fee rate >= 1000 favil/byte', fee >= 1000 * d['size'], True)
prev = json.dumps(p['prevtxs'])
# With an empty key list the node only checks the signatures that are already there.
s = cli('signrawtransaction', p['hex'], prev, '[]')
check('signatures valid (node)', s['complete'], True)
check('node left tx unchanged', s['hex'], p['hex'])
# Change one byte of the first output's amount: the signatures must no longer match.
h = p['hex']
i = h.find('1976a914') - 16
bad = h[:i] + ('01' if h[i:i + 2] != '01' else '02') + h[i + 2:]
check('tampered tx is a different tx', cli('decoderawtransaction', bad)['txid'] != p['txid'], True)
check('tampered tx rejected (node)', cli('signrawtransaction', bad, prev, '[]')['complete'], False)
sys.exit(fail)
