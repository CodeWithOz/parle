import React, { useRef, useEffect, useLayoutEffect, useCallback, useState } from 'react';
import { Message } from '../types';
import { claimAudioElement, releaseAudioElement } from '../utils/unlockedAudioPool';

interface ConversationHistoryProps {
  messages: Message[];
  onClear: () => void;
  playbackSpeed: number;
  autoPlayMessageId?: number | null;
  onRetryAudio?: (messageTimestamp: number) => void;
  retryingMessageTimestamps?: Set<number>;
  showUserAudioToggle?: boolean;
  /** Timestamp of the last model bubble in the latest turn — shows Regenerate on that bubble only. */
  regeneratableMessageTimestamp?: number | null;
  onRegenerateResponse?: () => void;
  isRegenerating?: boolean;
  /** When true, Regenerate stays visible but cannot be clicked (recording / processing). */
  regenerateDisabled?: boolean;
}

interface MessageItemProps {
  message: Message;
  playbackSpeed: number;
  autoPlay: boolean;
  onAudioRef: (audio: HTMLAudioElement | null, messageId: number) => void;
  onAudioEnded?: () => void;
  onRetryAudio?: (messageTimestamp: number) => void;
  isRetrying?: boolean;
  showUserAudioToggle?: boolean;
  showRegenerate?: boolean;
  onRegenerateResponse?: () => void;
  isRegenerating?: boolean;
  regenerateDisabled?: boolean;
}

const MessageItem: React.FC<MessageItemProps> = ({
  message,
  playbackSpeed,
  autoPlay,
  onAudioRef,
  onAudioEnded,
  onRetryAudio,
  isRetrying,
  showUserAudioToggle,
  showRegenerate,
  onRegenerateResponse,
  isRegenerating,
  regenerateDisabled,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioHostRef = useRef<HTMLDivElement>(null);
  const [isUserAudioVisible, setIsUserAudioVisible] = useState(false);
  const modelAudioUrl =
    message.role === 'model' && typeof message.audioUrl === 'string' ? message.audioUrl : '';

  // Mount a pooled <audio> instead of rendering one: iOS only auto-plays the exact elements that
  // were unlocked during a user gesture (see utils/unlockedAudioPool.ts).
  useLayoutEffect(() => {
    const host = audioHostRef.current;
    if (!host || !modelAudioUrl) return;

    const audio = claimAudioElement();
    audio.controls = true;
    audio.className = 'w-full mt-3';
    audio.src = modelAudioUrl;
    host.appendChild(audio);
    audioRef.current = audio;
    onAudioRef(audio, message.timestamp);

    return () => {
      audioRef.current = null;
      onAudioRef(null, message.timestamp);
      releaseAudioElement(audio);
    };
  }, [modelAudioUrl, onAudioRef, message.timestamp]);

  // Update playback rate when speed changes. Loading media resets playbackRate to
  // defaultPlaybackRate, so both are set.
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.defaultPlaybackRate = playbackSpeed;
      audioRef.current.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed, modelAudioUrl]);

  // Auto-play when this message should auto-play. play() is called right away rather than on
  // canplay/loadeddata: iOS may not load any media data until play() is called.
  useEffect(() => {
    const audio = audioRef.current;
    if (!autoPlay || !audio || !modelAudioUrl) return;

    audio.play()?.catch(err => {
      // Paused or replaced before playback started
      if (err?.name === 'AbortError') return;
      console.error("Error auto-playing audio:", err);
    });
  }, [autoPlay, modelAudioUrl]);

  // Add ended event listener to trigger next message
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !onAudioEnded) {
      return;
    }

    const handleEnded = () => {
      onAudioEnded();
    };

    audio.addEventListener('ended', handleEnded);

    return () => {
      audio.removeEventListener('ended', handleEnded);
    };
  }, [onAudioEnded, modelAudioUrl]);

  return (
    <div
      className={`flex flex-col animate-slide-up ${message.role === 'user' ? 'items-end' : 'items-start'}`}
    >
      <div
        className={`max-w-[85%] min-w-[60%] px-4 py-3 rounded-2xl border ${
          message.role === 'user'
            ? 'bg-parle-blue-100 text-parle-navy-900 border-parle-blue-300 rounded-br-md'
            : 'bg-white text-parle-navy-900 border-parle-navy-100 rounded-bl-md'
        }`}
      >
        {/* Character name for model messages */}
        {message.role === 'model' && message.characterName && (
          <div className="text-xs text-parle-navy-500 font-medium mb-2 flex items-center gap-1">
            <div className="w-1.5 h-1.5 bg-parle-blue-500 rounded-full"></div>
            {message.characterName}
          </div>
        )}

        <p className="text-sm leading-relaxed whitespace-pre-wrap">{message.text}</p>

        {/* Audio controls or retry button */}
        {message.role === 'model' && (
          <>
            {modelAudioUrl ? (
              <div ref={audioHostRef} />
            ) : message.audioGenerationFailed ? (
              <div className="mt-3 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-parle-red-500">⚠️ Audio unavailable</span>
                  {onRetryAudio && (
                    <button
                      onClick={() => onRetryAudio(message.timestamp)}
                      disabled={isRetrying}
                      className={`px-2 py-1 rounded text-parle-navy-700 transition-colors flex items-center gap-1 ${
                        isRetrying
                          ? 'bg-parle-navy-50 cursor-not-allowed opacity-60'
                          : 'bg-parle-navy-100 hover:bg-parle-navy-200'
                      }`}
                    >
                      <span>{isRetrying ? '⏳' : '🔄'}</span>
                      <span>{isRetrying ? 'Retrying...' : 'Retry'}</span>
                    </button>
                  )}
                </div>
                {message.audioErrorDetail && (
                  <p className="mt-1 text-parle-navy-500 break-words select-text">{message.audioErrorDetail}</p>
                )}
              </div>
            ) : null}

            {showRegenerate && onRegenerateResponse && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={onRegenerateResponse}
                  disabled={regenerateDisabled || isRegenerating}
                  title="Generate a different AI reply for this turn"
                  className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs text-parle-navy-700 transition-colors ${
                    regenerateDisabled || isRegenerating
                      ? 'bg-parle-navy-50 cursor-not-allowed opacity-60'
                      : 'bg-parle-navy-100 hover:bg-parle-navy-200'
                  }`}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                    className={`h-3.5 w-3.5 ${isRegenerating ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <span>{isRegenerating ? 'Regenerating...' : 'Regenerate'}</span>
                </button>
              </div>
            )}
          </>
        )}

        {message.role === 'user' && showUserAudioToggle && message.audioUrl && typeof message.audioUrl === 'string' && (
          <div className="mt-3">
            <button
              type="button"
              onClick={() => setIsUserAudioVisible((visible) => !visible)}
              aria-expanded={isUserAudioVisible}
              className="inline-flex items-center gap-2 text-xs text-parle-blue-700 hover:text-parle-navy-900 transition-colors"
            >
              <span
                className={`inline-block transition-transform ${isUserAudioVisible ? 'rotate-180' : ''}`}
                aria-hidden="true"
              >
                ▾
              </span>
              <span>{isUserAudioVisible ? 'Hide recording' : 'Show recording'}</span>
            </button>

            {isUserAudioVisible && (
              <audio
                controls
                src={message.audioUrl}
                className="w-full mt-3"
              />
            )}
          </div>
        )}
      </div>
      <span className={`text-xs text-parle-navy-300 mt-1 ${message.role === 'user' ? 'mr-1' : 'ml-1'}`}>
        {message.role === 'user' ? 'You' : (message.characterName || 'AI')}
      </span>
    </div>
  );
};

export const ConversationHistory: React.FC<ConversationHistoryProps> = ({
  messages,
  onClear,
  playbackSpeed,
  autoPlayMessageId,
  onRetryAudio,
  retryingMessageTimestamps,
  showUserAudioToggle = false,
  regeneratableMessageTimestamp = null,
  onRegenerateResponse,
  isRegenerating = false,
  regenerateDisabled = false,
}) => {
  const audioElementsRef = useRef<Map<number, HTMLAudioElement>>(new Map());
  const bottomRef = useRef<HTMLDivElement>(null);
  const [currentAutoPlayId, setCurrentAutoPlayId] = React.useState<number | null>(null);

  // Sync currentAutoPlayId with prop
  useEffect(() => {
    setCurrentAutoPlayId(autoPlayMessageId ?? null);
  }, [autoPlayMessageId]);

  const handleAudioRef = useCallback((audio: HTMLAudioElement | null, messageId: number) => {
    if (audio) {
      audioElementsRef.current.set(messageId, audio);
    } else {
      audioElementsRef.current.delete(messageId);
    }
  }, []);

  // Handle audio ended - trigger next message if it exists
  const handleAudioEnded = useCallback((messageTimestamp: number) => {
    // Find the message that just ended
    const currentIndex = messages.findIndex(m => m.timestamp === messageTimestamp);
    if (currentIndex === -1) return;

    // Check if next message exists and is a model message
    if (currentIndex + 1 < messages.length) {
      const nextMessage = messages[currentIndex + 1];
      // Only auto-play if next message is from model and has consecutive timestamp
      if (nextMessage.role === 'model' && nextMessage.timestamp === messageTimestamp + 1) {
        setCurrentAutoPlayId(nextMessage.timestamp);
      }
    }
  }, [messages]);

  // Pause all audio except the one that should auto-play
  useEffect(() => {
    audioElementsRef.current.forEach((audio, messageId) => {
      if (messageId !== currentAutoPlayId && !audio.paused) {
        audio.pause();
      }
    });
  }, [currentAutoPlayId]);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    if (bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length]);

  if (messages.length === 0) {
    return null;
  }

  // Messages are now in chronological order (oldest first, newest last)
  return (
    <div className="flex flex-col w-full flex-grow min-h-0">
      {/* Clear button header */}
      <div className="flex items-center justify-between px-4 py-2 flex-shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-2 h-2 bg-parle-blue-500 rounded-full"></div>
          <span className="text-parle-navy-300 text-xs font-medium uppercase tracking-widest">Conversation</span>
        </div>
        <button
          onClick={onClear}
          className="text-parle-navy-300 hover:text-parle-navy-700 text-xs font-medium transition-colors px-2 py-1 rounded hover:bg-parle-blue-50"
          title="Clear conversation history"
        >
          Clear
        </button>
      </div>

      {/* Messages - scrollable area */}
      <div className="flex-grow overflow-y-auto px-4 pb-4 chat-scrollbar">
        <div className="flex flex-col gap-4">
          {messages.map((message, index) => (
            <MessageItem
              key={message.timestamp + '-' + index}
              message={message}
              playbackSpeed={playbackSpeed}
              autoPlay={currentAutoPlayId === message.timestamp}
              onAudioRef={handleAudioRef}
              onAudioEnded={() => handleAudioEnded(message.timestamp)}
              onRetryAudio={onRetryAudio}
              isRetrying={retryingMessageTimestamps?.has(message.timestamp) || false}
              showUserAudioToggle={showUserAudioToggle}
              showRegenerate={
                regeneratableMessageTimestamp != null &&
                message.timestamp === regeneratableMessageTimestamp
              }
              onRegenerateResponse={onRegenerateResponse}
              isRegenerating={isRegenerating}
              regenerateDisabled={regenerateDisabled}
            />
          ))}
          <div ref={bottomRef} />
        </div>
      </div>
    </div>
  );
};
