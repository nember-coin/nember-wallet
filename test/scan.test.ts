import { describe, expect, it } from 'vitest';
import { cameraError, canScan } from '../src/scan.ts';

describe('camera scanner', () => {
  it('explains each camera error in plain words', () => {
    expect(cameraError({ name: 'NotAllowedError' })).toMatch(/blocked/);
    expect(cameraError({ name: 'NotFoundError' })).toMatch(/No camera/);
    expect(cameraError({ name: 'NotReadableError' })).toMatch(/in use/);
    expect(cameraError(new Error('x'))).toMatch(/did not start/);
    expect(cameraError(undefined)).toMatch(/did not start/);
  });

  it('is off where there is no page (no window, no camera)', () => {
    expect(canScan()).toBe(false);
  });
});
