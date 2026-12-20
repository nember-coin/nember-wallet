// A reminder to check the recovery words on paper now and then: paper gets
// lost, wet or thrown away, and a wrong word is only found out when it is too
// late. Kept apart from the page so it can be tested.
// Copyright (c) 2026 Nember developers. MIT license.
import { normaliseWords } from './keys.ts';

export const REMIND_DAYS = 90;
const DAY = 86_400_000;

/** The saved time of the last check; missing, damaged or in the future counts as now (the clock starts). */
export function parseChecked(saved: string | null, now: number): number {
  const t = Number(saved);
  return saved !== null && Number.isFinite(t) && t > 0 && t <= now ? t : now;
}

export function wordsCheckDue(lastCheck: number, now: number, days = REMIND_DAYS): boolean {
  return now - lastCheck >= days * DAY;
}

/** Three positions, one from each third of the words, from random bytes. */
export function pickWords(count: number, random: Uint8Array): number[] {
  const third = Math.floor(count / 3);
  return [0, 1, 2].map((i) => (random[i]! % third) + i * third);
}

export function wordsMatch(words: string, picks: number[], typed: string[]): boolean {
  const all = normaliseWords(words).split(' ');
  return picks.length > 0 && picks.every((p, i) => normaliseWords(typed[i] ?? '') === all[p]);
}
