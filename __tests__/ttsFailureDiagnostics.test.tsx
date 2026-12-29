import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const create = vi.fn();
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    interactions = { create };
  },
}));

import { COOKIE_NAME } from '../worker/constants';
import { redactProviderText } from '../worker/ttsFailure';
import { handleTts } from '../worker/routes/ai';
import { handleCreateSession } from '../worker/routes/session';
import { speechToWav } from '../services/audioUtils';
import { generateCharacterSpeech } from '../services/geminiService';
import { isAbortLikeError } from '../utils/isAbortLikeError';
import { describeSpeechError } from '../utils/describeSpeechError';
import { ConversationHistory } from '../components/ConversationHistory';

const KEY = 'AIza-test-key-123456';
const env = { API_KEY_COOKIE_SECRET: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' } as Env;
const post = (path: string, body: unknown, cookie = '', signal?: AbortSignal) =>
  new Request(`http://localhost:8787${path}`, {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
    signal,
  });

let cookie: string;
let log: ReturnType<typeof vi.spyOn>;
const speak = (signal?: AbortSignal) =>
  handleTts(post('/api/tts', { text: 'Bonjour Marie', voiceName: 'Aoede' }, cookie, signal), env);
const providerError = (status: number, message: string) =>
  Object.assign(new Error(`${status} ${message}`), { status, name: 'ProviderError' });

describe('speech failure diagnostics', () => {
  beforeEach(async () => {
    create.mockReset();
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const session = await handleCreateSession(post('/api/session', { geminiApiKey: KEY }), env);
    cookie = (session.headers.get('Set-Cookie') ?? '').match(new RegExp(`${COOKIE_NAME}=[^;]+`))![0];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('logs and returns the provider error under one ref, without the key or spoken text', async () => {
    create.mockRejectedValue(providerError(404, `model not found for ${KEY}: Bonjour Marie`));
    const response = await speak();
    const body = await response.json() as { error: string; detail: { ref: string; status: number; reason: string } };

    expect(response.status).toBe(502);
    expect(body.error).toBe('UPSTREAM_ERROR');
    expect(body.detail).toMatchObject({
      status: 404,
      reason: 'model not found for [redacted]: [redacted]',
    });
    const line = log.mock.calls[0][0] as string;
    expect(JSON.parse(line)).toMatchObject({ event: 'tts_failed', ref: body.detail.ref, status: 404, voice: 'aoede' });
    expect(line).not.toContain(KEY);
    expect(line).not.toContain('Marie');
  });

  it.each([
    ['escaped in JSON', (t: string) => JSON.stringify({ error: { message: `bad input: ${t}` } })],
    ['escaped twice', (t: string) => JSON.stringify(JSON.stringify({ message: t }))],
    ['truncated', (t: string) => `bad input: ${t.slice(0, 30)}...`],
    ['ASCII-escaped', (t: string) => JSON.stringify(t).replace(/é/g, '\\u00e9')],
  ])('redacts spoken text that is %s', (_name, echo) => {
    const text = 'Il a dit "bonjour" à Marie.\nPuis il est allé au marché.';
    const redacted = redactProviderText(echo(text), KEY, text);
    expect(redacted).toContain('[redacted]');
    expect(redacted).not.toMatch(/dit|bonjour|Marie|Puis|march/);
  });

  it('leaves an unrelated provider message readable', () => {
    const message = 'You exceeded your current quota, please check your plan.';
    expect(redactProviderText(message, KEY, 'Oui, bien sûr !')).toBe(message);
  });

  it('sends the text verbatim, the style as metadata, and does not let the SDK retry', async () => {
    create.mockResolvedValue({ id: 'x', output_audio: { data: 'UklGRg==', mime_type: 'audio/wav' } });
    expect((await speak()).status).toBe(200);
    const [params, options] = create.mock.calls[0];
    expect(params.input).toEqual([{
      type: 'text',
      text: 'Bonjour Marie',
      annotations: [{ type: 'speech_metadata', style: expect.any(String) }],
    }]);
    expect(options.maxRetries).toBe(0);
  });

  it('keeps a WAV reply as is and adds a header to raw PCM', () => {
    const wav = new Uint8Array(60);
    wav.set([...'RIFF'].map((c) => c.charCodeAt(0)));
    expect(speechToWav(wav).size).toBe(60);
    expect(speechToWav(new Uint8Array(60)).size).toBe(104);
  });

  it('reports a response that contains no audio', async () => {
    create.mockResolvedValue({ id: 'x', steps: [] });
    const body = await (await speak()).json() as { detail: { reason: string } };
    expect(body.detail.reason).toBe('No audio data received from TTS model');
  });

  it('says so when the provider timed out', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    create.mockRejectedValue(new DOMException('signal is aborted', 'AbortError'));
    const response = await speak();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const err = await generateCharacterSpeech('Bonjour', 'aoede').catch((e) => e);
    expect(isAbortLikeError(err)).toBe(false); // the app must not treat it as a user cancel
    expect(describeSpeechError(err)).toMatch(/^TTS · 504 · Timed out after \d+s · ref /);
  });

  it('does not log a request the client cancelled', async () => {
    const controller = new AbortController();
    create.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    await speak(controller.signal);
    expect(log).not.toHaveBeenCalled();
  });

  it('carries the Worker error to one line in the app', async () => {
    create.mockRejectedValue(providerError(429, 'Quota exceeded'));
    const response = await speak();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const err = await generateCharacterSpeech('Bonjour', 'aoede').catch((e) => e);
    expect(describeSpeechError(err)).toMatch(/^TTS · 429 · Quota exceeded · ref [0-9a-f]{8}$/);
  });

  it('describes failures that never reached the provider', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Load failed')));
    const network = await generateCharacterSpeech('Bonjour', 'aoede').catch((e) => e);
    expect(describeSpeechError(network)).toBe('TTS · 502 · UPSTREAM_ERROR: Network error');
    expect(describeSpeechError(new RangeError('bad data'))).toBe('TTS · app · RangeError: bad data');
  });

  it('shows the detail under "Audio unavailable"', () => {
    Element.prototype.scrollIntoView ??= () => {};
    render(
      <ConversationHistory
        messages={[{ role: 'model', text: 'Salut', timestamp: 1, audioUrl: '', audioGenerationFailed: true, audioErrorDetail: 'TTS · 429 · ref abc' }]}
        onClear={() => {}}
        playbackSpeed={1}
      />
    );
    expect(screen.getByText(/Audio unavailable/)).toBeInTheDocument();
    expect(screen.getByText('TTS · 429 · ref abc')).toBeInTheDocument();
  });
});
