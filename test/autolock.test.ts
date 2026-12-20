import { describe, expect, it } from 'vitest';
import { DEFAULT_LOCK, LOCK_CHOICES, parseLockMinutes, shouldLock } from '../src/autolock.ts';

describe('auto-lock', () => {
  it('defaults to 5 minutes', () => {
    expect(DEFAULT_LOCK).toBe(5);
    expect(parseLockMinutes(null)).toBe(5);
    expect(parseLockMinutes('')).toBe(5);
    expect(parseLockMinutes('7')).toBe(5);
    expect(parseLockMinutes('0')).toBe(5);
    expect(parseLockMinutes('-1')).toBe(5);
    expect(parseLockMinutes('1e3')).toBe(5);
  });

  it('keeps a valid saved choice', () => {
    for (const m of LOCK_CHOICES) expect(parseLockMinutes(String(m))).toBe(m);
  });

  it('locks only after the whole delay', () => {
    const t = 1_000_000;
    expect(shouldLock(t, t, 5)).toBe(false);
    expect(shouldLock(t, t + 5 * 60_000 - 1, 5)).toBe(false);
    expect(shouldLock(t, t + 5 * 60_000, 5)).toBe(true);
    expect(shouldLock(t, t + 60_000, 1)).toBe(true);
  });

  it('locks when the clock goes backwards', () => {
    expect(shouldLock(2_000_000, 1_000_000, 30)).toBe(true);
  });
});
