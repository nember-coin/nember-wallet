#!/usr/bin/env python3
"""Record real ElectrumX answers for the wallet's replay tests.

Runs next to a mainnet ElectrumX and its node. Picks a few addresses with a
short history (one that received mined coins), saves every answer the wallet
asks for, and the node's own view of the balance as the expected result.
Usage: record-fixture.py --electrum HOST --node-url URL --out FILE
"""
import argparse, asyncio, base64, hashlib, json, urllib.request
from aiorpcx import connect_rs

B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

def b58decode(s):
    n = 0
    for c in s:
        n = n * 58 + B58.index(c)
    raw = n.to_bytes(25, 'big')
    assert hashlib.sha256(hashlib.sha256(raw[:21]).digest()).digest()[:4] == raw[21:]
    return raw[:21]

def scripthash(addr):
    v = b58decode(addr)
    assert v[0] == 0x35, addr
    script = bytes([0x76, 0xa9, 0x14]) + v[1:] + bytes([0x88, 0xac])
    return hashlib.sha256(script).digest()[::-1].hex()

class Node:
    def __init__(self, url):
        from urllib.parse import urlsplit
        u = urlsplit(url)
        self.url = f'{u.scheme}://{u.hostname}:{u.port}/'
        self.auth = base64.b64encode(f'{u.username}:{u.password}'.encode()).decode()
    def __call__(self, method, *params):
        req = urllib.request.Request(self.url, json.dumps({'id': 1, 'method': method, 'params': list(params)}).encode(),
                                     {'Authorization': 'Basic ' + self.auth, 'Content-Type': 'application/json'})
        r = json.load(urllib.request.urlopen(req))
        if r.get('error'):
            raise RuntimeError(r['error'])
        return r['result']

def pick_addresses(node, tip):
    """A miner with a block in the last 100 (immature coins) and the shortest history,
    plus an ordinary address with a short history."""
    recent, others = set(), set()
    for h in range(tip, max(tip - 3000, 1), -1):
        blk = node('getblock', node('getblockhash', h), 2)
        for i, tx in enumerate(blk['tx']):
            for o in tx['vout']:
                a = o['scriptPubKey'].get('addresses', [None])[0]
                if a and a.startswith('N'):
                    if i == 0 and tip - h < 100:
                        recent.add(a)
                    elif i > 0:
                        others.add(a)
    count = lambda a: len(node('getaddresstxids', {'addresses': [a]}))
    miner = min(recent, key=count)
    other = min((a for a in others - {miner} if count(a) >= 2), key=count)
    return miner, other

async def main():
    p = argparse.ArgumentParser()
    p.add_argument('--electrum', default='localhost')
    p.add_argument('--port', type=int, default=50001)
    p.add_argument('--node-url', required=True)
    p.add_argument('--out', required=True)
    args = p.parse_args()
    node = Node(args.node_url)
    answers = {}
    async with connect_rs(args.electrum, args.port) as s:
        async def ask(method, *params):
            r = await s.send_request(method, list(params))
            answers[json.dumps([method, list(params)])] = r
            return r
        await ask('server.version', 'recorder', ['1.6', '1.6'])
        tip = await ask('blockchain.headers.subscribe')
        th = tip['height']
        addrs = pick_addresses(node, th)
        start = 9600
        while start <= th:
            n = min(2016, th - start + 1)
            await ask('blockchain.block.headers', start, n)
            start += n
        await ask('mempool.get_info')
        expected = {'tip': th, 'addresses': list(addrs)}
        heights = set()
        for a in addrs:
            hist = await ask('blockchain.scripthash.get_history', scripthash(a))
            for e in hist:
                await ask('blockchain.transaction.get', e['tx_hash'])
                if e['height'] > 0:
                    await ask('blockchain.transaction.get_merkle', e['tx_hash'], e['height'])
                    heights.add(e['height'])
        for h in heights:
            await ask('blockchain.block.header', h)
        # The node's own view, as the expected answer.
        confirmed = immature = 0
        utxos = node('getaddressutxos', {'addresses': list(addrs)})
        for u in utxos:
            tx = node('getrawtransaction', u['txid'], 1)
            cb = 'coinbase' in tx['vin'][0]
            if cb and th - u['height'] < 100:
                immature += u['satoshis']
            else:
                confirmed += u['satoshis']
        mem = node('getaddressmempool', {'addresses': list(addrs)})
        txids = set(node('getaddresstxids', {'addresses': list(addrs)}))
        expected.update(confirmed=str(confirmed), immature=str(immature), mempool_entries=len(mem),
                        tx_count=len(txids), utxo_count=len(utxos), node_tip=node('getblockcount'))
    json.dump({'source': 'ElectrumX 2.0.1 (Nember) and Nember 4.8.5 mainnet', 'expected': expected,
               'answers': answers}, open(args.out, 'w'), indent=0)
    print(json.dumps(expected))

asyncio.run(main())
