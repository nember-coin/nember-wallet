// The server order: a fresh random order on each connect spreads the scan over the servers.
import { describe, expect, it } from 'vitest';
import { shuffled } from '../src/wallet.ts';

describe('shuffled', () => {
  it('keeps every server exactly once and leaves the input alone', () => {
    const input = ['wss://a', 'wss://b'] as const;
    for (let k = 0; k < 50; k++) {
      const out = shuffled(input);
      expect([...out].sort()).toEqual([...input]);
    }
    expect(input).toEqual(['wss://a', 'wss://b']);
  });

  it('puts either server first', () => {
    expect(shuffled(['a', 'b'], () => 0.9)[0]).toBe('a');
    expect(shuffled(['a', 'b'], () => 0.1)[0]).toBe('b');
    const firsts = new Set(Array.from({ length: 200 }, () => shuffled(['a', 'b'])[0]));
    expect(firsts).toEqual(new Set(['a', 'b']));
  });

  it('handles one server and none', () => {
    expect(shuffled(['a'])).toEqual(['a']);
    expect(shuffled([])).toEqual([]);
  });
});
