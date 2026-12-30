/**
 * Pool of <audio> elements that are allowed to play without a user gesture.
 *
 * iOS (every browser there is WebKit) grants audible playback per element: an element may only be
 * played from script once play() was called on *that same element* inside a user gesture.
 * Unlocking a throwaway element, or resuming an AudioContext, does nothing for other elements.
 * The permission survives changing `src`.
 *
 * So we create elements during the taps that start a turn, unlock them with a silent clip, and later
 * mount those same elements in the message bubbles when the AI reply arrives.
 */

/** Enough for a multi-character turn, where each reply bubble needs its own element. */
export const AUDIO_POOL_SIZE = 6;

const pool: HTMLAudioElement[] = [];
const unlockedElements = new WeakSet<HTMLAudioElement>();
let silentClipUrl: string | null = null;

/** 50 ms of 8-bit mono silence as a WAV data URL. */
function getSilentClipUrl(): string {
  if (silentClipUrl) return silentClipUrl;
  const sampleRate = 8000;
  const sampleCount = 400;
  const bytes = new Uint8Array(44 + sampleCount).fill(0x80); // 0x80 is silence in 8-bit PCM
  const view = new DataView(bytes.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + sampleCount, true);
  writeAscii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, sampleCount, true);
  silentClipUrl = `data:audio/wav;base64,${btoa(String.fromCharCode(...bytes))}`;
  return silentClipUrl;
}

/**
 * Tops the pool up with unlocked elements. Call it synchronously from a click handler, before any
 * `await`, otherwise the browser no longer treats it as part of the gesture.
 */
export function unlockAudioPlayback(): void {
  while (pool.length < AUDIO_POOL_SIZE) {
    const audio = new Audio(getSilentClipUrl());
    // Not muted: iOS always allows muted playback, so it would not unlock audible playback.
    unlockedElements.add(audio);
    pool.push(audio);
    audio.play()?.catch(err => {
      // Any other rejection is harmless: claiming the element mid-clip aborts this play().
      if (err?.name !== 'NotAllowedError') return;
      // Not unlocked after all, so make room for another attempt on the next tap.
      unlockedElements.delete(audio);
      const index = pool.indexOf(audio);
      if (index !== -1) pool.splice(index, 1);
    });
  }
}

/** Takes an unlocked element, or a plain one if the pool is empty (its controls still work). */
export function claimAudioElement(): HTMLAudioElement {
  return pool.pop() ?? new Audio();
}

/** Stops and detaches an element; an unlocked one is kept for reuse when the pool has room. */
export function releaseAudioElement(audio: HTMLAudioElement): void {
  audio.pause();
  audio.remove();
  audio.removeAttribute('src');
  audio.load(); // drop the loaded media
  // The user may have changed these with the native controls; the next bubble must be audible.
  audio.muted = false;
  audio.volume = 1;
  if (unlockedElements.has(audio) && pool.length < AUDIO_POOL_SIZE) pool.push(audio);
}
