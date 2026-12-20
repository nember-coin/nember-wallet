import { describe, expect, it } from 'vitest';
import { REMIND_DAYS, parseChecked, pickWords, wordsCheckDue, wordsMatch } from '../src/reminder.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19);
const WORDS = 'abandon ability able about above absent absorb abstract absurd abuse access accident';

describe('recovery words reminder', () => {
  it('is due after 90 days, not before', () => {
    expect(wordsCheckDue(NOW - (REMIND_DAYS - 1) * DAY, NOW)).toBe(false);
    expect(wordsCheckDue(NOW - REMIND_DAYS * DAY, NOW)).toBe(true);
  });

  it('a missing, damaged or future date starts the clock now', () => {
    expect(parseChecked(null, NOW)).toBe(NOW);
    expect(parseChecked('soon', NOW)).toBe(NOW);
    expect(parseChecked(String(NOW + DAY), NOW)).toBe(NOW);
    expect(parseChecked('-5', NOW)).toBe(NOW);
    expect(parseChecked(String(NOW - 3 * DAY), NOW)).toBe(NOW - 3 * DAY);
  });

  it('picks one word from each third, for 12 and 24 words', () => {
    expect(pickWords(12, Uint8Array.of(0, 5, 255))).toEqual([0, 5, 11]);
    for (const n of [12, 24]) {
      for (let r = 0; r < 256; r += 17) {
        const p = pickWords(n, Uint8Array.of(r, r, r));
        p.forEach((x, i) => {
          expect(x).toBeGreaterThanOrEqual((i * n) / 3);
          expect(x).toBeLessThan(((i + 1) * n) / 3);
        });
      }
    }
  });

  it('compares what was typed, ignoring case and spaces', () => {
    expect(wordsMatch(WORDS, [0, 5, 11], ['Abandon ', ' absent', 'ACCIDENT'])).toBe(true);
    expect(wordsMatch(WORDS, [0, 5, 11], ['abandon', 'absorb', 'accident'])).toBe(false);
    expect(wordsMatch(WORDS, [0, 5, 11], ['abandon', 'absent'])).toBe(false);
    expect(wordsMatch(WORDS, [], [])).toBe(false);
  });
});
