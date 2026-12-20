// When to lock the wallet by itself. Kept apart from the page so it can be tested.
// Phones stop timers while a page is in the background, so the time of the last
// use is also checked when the page comes back.
// Copyright (c) 2026 Nember developers. MIT license.

/** The delays a user can pick, in minutes. */
export const LOCK_CHOICES = [1, 5, 15, 30] as const;
export type LockMinutes = (typeof LOCK_CHOICES)[number];
export const DEFAULT_LOCK: LockMinutes = 5;

/** A saved choice, or the default when it is missing or not one of the choices. */
export function parseLockMinutes(saved: string | null): LockMinutes {
  const n = Number(saved);
  return (LOCK_CHOICES as readonly number[]).includes(n) ? (n as LockMinutes) : DEFAULT_LOCK;
}

/** True when the wallet has been left alone for the whole delay (or the clock went backwards). */
export function shouldLock(lastUse: number, now: number, minutes: LockMinutes): boolean {
  return now < lastUse || now - lastUse >= minutes * 60_000;
}
