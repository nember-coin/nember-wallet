#!/usr/bin/env python3
"""Make the wallet's checkpoint from a Nember node, without the wallet's own code.

Usage: checkpoint-gen.py <node container> <height> [electrumx host:port]

Asks the node (JSON-RPC inside its Docker network) for the block hashes 0..height
and prints the checkpoint for src/network.ts: the hash at `height` and the
"frontier" of the Electrum header merkle tree over hashes 0..height. With an
ElectrumX address it also asks blockchain.block.header [height, height] and
checks that the server's root equals the one computed here.
Read-only: nothing is sent to the network.
"""
import base64, hashlib, json, socket, subprocess, sys, urllib.request

container, height = sys.argv[1], int(sys.argv[2])
ex = sys.argv[3] if len(sys.argv) > 3 else None

conf = subprocess.run(['docker', 'exec', container, 'cat', '/data/nember.conf'],
                      check=True, capture_output=True, text=True).stdout
kv = dict(l.split('=', 1) for l in conf.splitlines() if '=' in l)
ip = subprocess.run(['docker', 'inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', container],
                    check=True, capture_output=True, text=True).stdout.split()[0]
auth = base64.b64encode(f"{kv['rpcuser']}:{kv['rpcpassword']}".encode()).decode()

def rpc_batch(calls):
    body = json.dumps([{'jsonrpc': '1.0', 'id': i, 'method': m, 'params': p} for i, (m, p) in enumerate(calls)])
    req = urllib.request.Request(f'http://{ip}:{kv.get("rpcport", "6361")}/', body.encode(),
                                 {'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json'})
    out = json.load(urllib.request.urlopen(req, timeout=120))
    out.sort(key=lambda r: r['id'])
    for r in out:
        if r['error']:
            raise SystemExit(f"node error: {r['error']}")
    return [r['result'] for r in out]

hashes = []
for start in range(0, height + 1, 1000):
    hashes += rpc_batch([('getblockhash', [h]) for h in range(start, min(start + 1000, height + 1))])
leaves = [bytes.fromhex(h)[::-1] for h in hashes]  # internal byte order

d2 = lambda b: hashlib.sha256(hashlib.sha256(b).digest()).digest()

def root(level):
    while len(level) > 1:
        if len(level) & 1:
            level = level + [level[-1]]
        level = [d2(level[i] + level[i + 1]) for i in range(0, len(level), 2)]
    return level[0]

# Frontier: roots of the perfect subtrees that make up 0..height, largest first.
frontier, pos, n = [], 0, len(leaves)
for k in range(n.bit_length() - 1, -1, -1):
    if n >> k & 1:
        frontier.append({'size': 1 << k, 'root': root(leaves[pos:pos + (1 << k)])[::-1].hex()})
        pos += 1 << k

r = root(leaves)[::-1].hex()
print(json.dumps({'height': height, 'hash': hashes[height], 'headersRoot': r, 'frontier': frontier}, indent=2))

if ex:
    host, port = ex.rsplit(':', 1)
    s = socket.create_connection((host, int(port)), timeout=30)
    f = s.makefile('rw')
    for i, (m, p) in enumerate([('server.version', ['checkpoint-gen', '1.6']), ('blockchain.block.header', [height, height])]):
        f.write(json.dumps({'jsonrpc': '2.0', 'id': i, 'method': m, 'params': p}) + '\n')
        f.flush()
        ans = json.loads(f.readline())
    got = ans['result']['root']
    print(('ok   ' if got == r else 'FAIL ') + f'ElectrumX root at {height}: {got}', file=sys.stderr)
    sys.exit(0 if got == r else 1)
