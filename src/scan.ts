// Camera QR scanner for the Send screen. Uses the decoder of the `qr` package
// (pure JS, already a dependency), so no WASM and no new code to trust.
// Copyright (c) 2026 Nember developers. MIT license.
import { QRCanvas, frameLoop, rearCamera } from 'qr/dom.js';

/** True where a page may open the camera: a secure context with getUserMedia. */
export function canScan(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}

/** Plain words for the errors getUserMedia gives. */
export function cameraError(e: unknown): string {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The camera is blocked. Allow it for this site in the browser settings, or paste the address.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera found. Paste the address instead.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The camera is in use by another app. Close it and try again.';
  return 'The camera did not start. Paste the address instead.';
}

/**
 * Start the camera into `video` and call `onText` once with the first QR code read.
 * Returns a stop function. The camera also stops by itself when `video` leaves the
 * page (another screen, the wallet locks), so it is never left running.
 */
export async function startScan(video: HTMLVideoElement, onText: (text: string) => void): Promise<() => void> {
  const camera = await rearCamera(video);
  const canvas = new QRCanvas({}, { cropToSquare: true });
  let done = false;
  let busy = false;
  const stop = () => {
    if (done) return;
    done = true;
    cancel();
    camera.stop();
    video.srcObject = null;
  };
  const cancel = frameLoop(() => {
    if (done) return;
    if (!video.isConnected) return stop();
    if (busy) return;
    busy = true;
    camera.readFrame(canvas).then((r) => {
      busy = false;
      if (done || r === undefined) return;
      const text = typeof r === 'string' ? r : r.find((x): x is string => typeof x === 'string');
      if (text === undefined) return;
      stop();
      onText(text);
    }, () => { busy = false; });
  });
  return stop;
}
