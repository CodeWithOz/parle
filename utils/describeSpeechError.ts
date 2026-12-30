import { BffError } from '../services/bffClient';

/** One line for the "Audio unavailable" notice, readable from a phone screenshot. */
export function describeSpeechError(err: unknown): string {
  if (err instanceof BffError) {
    const { detail } = err;
    return [
      'TTS',
      detail?.status ?? err.httpStatus,
      detail?.reason || (err.message === err.code ? err.code : `${err.code}: ${err.message}`),
      detail?.ref && `ref ${detail.ref}`,
    ].filter(Boolean).join(' · ');
  }
  // Failed in the browser, after the Worker answered
  return `TTS · app · ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
}
