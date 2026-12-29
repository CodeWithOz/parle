import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import type { Message } from '../types';

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

/**
 * Simulates iOS: play() from script is refused unless play() was already called on that same
 * element during a user gesture, and no media events fire before play().
 */
let inGesture = false;
let unlocked: WeakSet<HTMLMediaElement>;
let played: string[];

const reply = (timestamp: number): Message => ({
  role: 'model',
  text: `Réponse ${timestamp}`,
  timestamp,
  audioUrl: `blob:http://localhost/reply-${timestamp}`,
});

async function setup() {
  vi.resetModules(); // the pool is module state
  const pool = await import('../utils/unlockedAudioPool');
  const { ConversationHistory } = await import('../components/ConversationHistory');
  const ui = (messages: Message[], autoPlayMessageId: number | null, playbackSpeed = 1) => (
    <ConversationHistory
      messages={messages}
      onClear={() => {}}
      playbackSpeed={playbackSpeed}
      autoPlayMessageId={autoPlayMessageId}
    />
  );
  const tap = () => {
    inGesture = true;
    pool.unlockAudioPlayback();
    inGesture = false;
  };
  return { pool, ui, tap };
}

describe('auto-play under the iOS per-element policy', () => {
  beforeEach(() => {
    unlocked = new WeakSet();
    played = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      if (inGesture && !this.muted) unlocked.add(this);
      if (!unlocked.has(this)) {
        return Promise.reject(new DOMException('blocked', 'NotAllowedError'));
      }
      if (this.src.startsWith('blob:')) played.push(this.src);
      return Promise.resolve();
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('plays a reply that arrives after the tap, in the element shown in its bubble', async () => {
    const { ui, tap } = await setup();
    tap();
    const { container } = render(ui([reply(1)], 1, 0.75));

    expect(played).toEqual(['blob:http://localhost/reply-1']);
    const audio = container.querySelector('audio')!;
    expect(audio.src).toBe('blob:http://localhost/reply-1');
    expect(audio.controls).toBe(true);
    expect(audio.playbackRate).toBe(0.75);
  });

  it('plays the replies of a multi-character turn one after the other', async () => {
    const { ui, tap } = await setup();
    tap();
    const { container } = render(ui([reply(1), reply(2)], 1));
    expect(played).toHaveLength(1);

    fireEvent.ended(container.querySelectorAll('audio')[0]);
    expect(played).toEqual(['blob:http://localhost/reply-1', 'blob:http://localhost/reply-2']);
  });

  it('keeps auto-playing over many turns', async () => {
    const { ui, tap } = await setup();
    const messages: Message[] = [];
    const { rerender } = render(ui(messages, null));
    for (let turn = 1; turn <= 20; turn++) {
      tap();
      messages.push(reply(turn * 10));
      rerender(ui([...messages], turn * 10));
    }
    expect(played).toHaveLength(20);
  });

  it('plays audio regenerated for a message whose speech had failed', async () => {
    const { ui, tap } = await setup();
    const failed: Message = { ...reply(1), audioUrl: '', audioGenerationFailed: true };
    const { rerender, container } = render(ui([failed], 1));
    expect(container.querySelector('audio')).toBeNull();
    tap();
    rerender(ui([reply(1)], 1));
    expect(played).toEqual(['blob:http://localhost/reply-1']);
  });

  it('still shows a playable element when nothing was unlocked', async () => {
    const { ui } = await setup();
    const { container } = render(ui([reply(1)], 1));
    await act(async () => {});
    expect(played).toEqual([]);
    expect(container.querySelector('audio')!.controls).toBe(true);
  });

  it('does not pass a muted bubble on to a later reply', async () => {
    const { ui, tap } = await setup();
    tap();
    const { rerender, container } = render(ui([reply(1)], 1));
    const first = container.querySelector('audio')!;
    first.muted = true;
    first.volume = 0.1;
    rerender(ui([], null)); // Clear
    rerender(ui([reply(2)], 2));
    const next = container.querySelector('audio')!;
    expect(next).toBe(first); // reused
    expect(next.muted).toBe(false);
    expect(next.volume).toBe(1);
  });

  it('drops elements the browser refused to unlock so the next tap retries', async () => {
    const { pool, ui, tap } = await setup();
    pool.unlockAudioPlayback(); // outside a gesture
    await act(async () => {});
    tap();
    render(ui([reply(1)], 1));
    expect(played).toHaveLength(1);
  });
});
