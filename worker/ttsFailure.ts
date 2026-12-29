import type { ErrorDetail } from './http';

const MAX_LOG_LENGTH = 1000;
const MAX_CLIENT_LENGTH = 300;

/** Shortest excerpt of a secret that is redacted; shorter secrets must match whole. */
const MIN_EXCERPT_LENGTH = 12;

/** The ways a secret can appear in an error: as is, or escaped inside (nested) JSON. */
function writtenForms(secret: string): string[] {
  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  const escapeNonAscii = (text: string) =>
    text.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const once = escape(secret);
  return [...new Set([secret, once, escape(once), escapeNonAscii(once)])];
}

/**
 * Removes API keys and the text being spoken, both of which a provider error could echo, including
 * escaped or truncated echoes.
 */
export function redactProviderText(text: string, apiKey: string, spokenText: string): string {
  const forms = [apiKey, spokenText.trim()].filter(Boolean).flatMap(writtenForms);
  let redacted = '';
  let i = 0;
  while (i < text.length) {
    let longest = 0;
    for (const form of forms) {
      let length = Math.min(MIN_EXCERPT_LENGTH, form.length);
      if (i + length > text.length || !form.includes(text.slice(i, i + length))) continue;
      while (i + length < text.length && form.includes(text.slice(i, i + length + 1))) length++;
      longest = Math.max(longest, length);
    }
    redacted += longest ? '[redacted]' : text[i];
    i += longest || 1;
  }
  return redacted.replace(/AIza[\w-]+/g, '[redacted]');
}

/**
 * Logs why speech generation failed (Cloudflare Workers Logs) and returns the matching detail for
 * the UI. `ref` appears in both, so a screenshot is enough to find the log entry.
 */
export function reportTtsFailure(failure: {
  err: unknown;
  timedOut: boolean;
  startedAt: number;
  model: string;
  voice: string;
  apiKey: string;
  spokenText: string;
}): ErrorDetail {
  const { err } = failure;
  const ref = crypto.randomUUID().slice(0, 8);
  const durationMs = Date.now() - failure.startedAt;
  const rawStatus = typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  const rawReason = failure.timedOut
    ? `Timed out after ${Math.round(durationMs / 1000)}s`
    : err instanceof Error ? err.message : String(err);
  // The SDK prefixes messages with the status, which is reported separately.
  const reason = redactProviderText(rawReason, failure.apiKey, failure.spokenText)
    .replace(new RegExp(`^${status} `), '');

  console.error(JSON.stringify({
    event: 'tts_failed',
    ref,
    model: failure.model,
    voice: failure.voice,
    status,
    errorName: err instanceof Error ? err.name : typeof err,
    reason: reason.slice(0, MAX_LOG_LENGTH),
    timedOut: failure.timedOut,
    durationMs,
    textLength: failure.spokenText.length,
  }));

  return { ref, status, reason: reason.slice(0, MAX_CLIENT_LENGTH) };
}
