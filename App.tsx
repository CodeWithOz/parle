import React, { useState, useEffect, useCallback, useRef } from 'react';
import { AppState, Message, ScenarioMode, Scenario, AudioData, Character, TefAdMode, TefQuestioningMode, TefReview, TefSavedAd, TefTopicSuggestion, ScenarioStandardizationReview } from './types';
import { useAudio } from './hooks/useAudio';
import { describeSpeechError } from './utils/describeSpeechError';
import { unlockAudioPlayback } from './utils/unlockedAudioPool';
import { useDocumentHead } from './hooks/useDocumentHead';
import { useConversationTimer } from './hooks/useConversationTimer';
import { initializeSession, sendVoiceMessage, resetSession, resetSessionWithUserAudioHistory, setScenario, transcribeAndCleanupAudio, generateCharacterSpeech, PIPELINE_MAX_MS } from './services/geminiService';
import { processScenarioDescriptionOpenAI } from './services/openaiService';
import { clearHistory, getConversationHistory, setHistory } from './services/conversationHistory';
import { BffError } from './services/bffClient';
import {
  clearLegacyLocalStorageKeys,
  hasApiKeyOrEnv,
  refreshSessionStatus,
} from './services/apiKeyService';
import { assignVoicesToCharacters } from './services/voiceService';
import {
  generateId,
  generateTefAdSystemInstruction,
  generateTefQuestioningSystemInstruction,
  getScenarioSteps,
  seedRoadmapStepsFromSummary,
} from './services/scenarioService';
import { advanceRoadmapStep } from './utils/roadmapStepStatus';
import {
  buildPersuasionPhaseContext,
  findLastAssistantTurn,
  nextRepeatCountAfterRegenerate,
  persuasionPhaseTurnNumber,
  replaceLastAssistantTurnMessages,
} from './utils/regenerateLastResponse';
import { generateTefReview } from './services/tefReviewService';
import { generateScenarioStandardizationReview } from './services/scenarioStandardizationReviewService';
import {
  createSavedAdId,
  deleteSavedAd,
  getLatestTopicArchive,
  initializeDurableData,
  saveTopicArchive,
  touchSavedAdLastUsed,
  upsertSavedAd,
} from './services/tefArchiveService';
import { Orb } from './components/Orb';
import { Controls } from './components/Controls';
import { ConversationHistory } from './components/ConversationHistory';
import { ScenarioSetup } from './components/ScenarioSetup';
import { AdPersuasionSetup } from './components/AdPersuasionSetup';
import { AdQuestioningSetup } from './components/AdQuestioningSetup';
import { PersuasionTimer } from './components/PersuasionTimer';
import { QuestioningTimer } from './components/QuestioningTimer';
import { TefQuestioningSummary } from './components/TefQuestioningSummary';
import { TefAdSummary } from './components/TefAdSummary';
import { ScenarioReviewSummary } from './components/ScenarioReviewSummary';
import { AdThumbnail } from './components/AdThumbnail';
import { ImageLightbox } from './components/ImageLightbox';
import { ApiKeySetup } from './components/ApiKeySetup';
import { ModalPresence } from './components/ModalPresence';
import { ConversationHint } from './components/ConversationHint';
import {
  isConversationHintVisible,
  shouldSetHintFromResponse,
} from './utils/conversationHintVisibility';
import { PracticeGuidePanel } from './components/PracticeGuidePanel';
import { PracticeModeSheet } from './components/PracticeModeSheet';
import { TefTopicHistorySheet } from './components/TefTopicHistorySheet';
import { combineAbortSignals } from './utils/combineAbortSignals';
import { isAbortLikeError } from './utils/isAbortLikeError';
import { NavRail, NavMode } from './components/NavRail';
import { TopBar } from './components/TopBar';
import { ScenarioRoadmap } from './components/ScenarioRoadmap';
import { Drawer } from 'vaul';

const App: React.FC = () => {
  // SEO metadata - similar to Next.js metadata export
  useDocumentHead({
    title: 'Parle - Practice Speaking French with AI',
    description: 'Practice French conversation with AI using voice interaction. Learn real-world French with personalized scenarios and receive instant feedback.',
    ogTitle: 'Parle - Practice Speaking French with AI',
    ogDescription: 'Practice French conversation with AI using voice interaction. Learn real-world French with personalized scenarios and receive instant feedback.',
    ogType: 'website',
  });

  const [appState, setAppState] = useState<AppState>(AppState.IDLE);
  const appStateRef = useRef(appState);
  appStateRef.current = appState;
  const [playbackSpeed, setPlaybackSpeed] = useState(1.0);
  const [hasStarted, setHasStarted] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef<Message[]>(messages);
  messagesRef.current = messages;
  const [autoPlayMessageId, setAutoPlayMessageId] = useState<number | null>(null);
  const [currentHint, setCurrentHint] = useState<string | null>(null);

  // Scenario mode state
  const [scenarioMode, setScenarioMode] = useState<ScenarioMode>('none');
  const [activeScenario, setActiveScenario] = useState<Scenario | null>(null);
  const [scenarioDescription, setScenarioDescription] = useState('');
  const [scenarioName, setScenarioName] = useState('');
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [isProcessingScenario, setIsProcessingScenario] = useState(false);
  const [isRecordingDescription, setIsRecordingDescription] = useState(false);
  const [isTranscribingDescription, setIsTranscribingDescription] = useState(false);
  const [showTranscriptOptions, setShowTranscriptOptions] = useState(false);
  const [rawTranscript, setRawTranscript] = useState<string | null>(null);
  const [cleanedTranscript, setCleanedTranscript] = useState<string | null>(null);
  const [scenarioCharacters, setScenarioCharacters] = useState<Character[]>([]); // NEW: Characters for scenario
  // Scenario roadmap: editable step texts (setup flow) and AI auto-advanced current index (practice)
  const [roadmapSteps, setRoadmapSteps] = useState<string[]>([]);
  const [currentRoadmapStepIndex, setCurrentRoadmapStepIndex] = useState<number | undefined>(undefined);
  // When set, the roadmap-editor confirm screen is regenerating a roadmap for
  // this EXISTING saved scenario (id/createdAt preserved on save) rather than
  // creating a brand new one — see handleRegenerateRoadmapForScenario.
  const [regeneratingScenario, setRegeneratingScenario] = useState<Scenario | null>(null);
  const [draftScenarioId, setDraftScenarioId] = useState<string | null>(null);
  const [showRoadmapDrawer, setShowRoadmapDrawer] = useState(false);
  const [showScenarioSummary, setShowScenarioSummary] = useState(false);
  const [scenarioReviews, setScenarioReviews] = useState<ScenarioStandardizationReview[]>([]);
  const [scenarioReviewIndex, setScenarioReviewIndex] = useState(0);
  const [scenarioReviewLoading, setScenarioReviewLoading] = useState(false);
  const [scenarioReviewError, setScenarioReviewError] = useState<string | null>(null);

  // TEF Ad state
  const [tefAdMode, setTefAdMode] = useState<TefAdMode>('none');
  const [tefAdImage, setTefAdImage] = useState<string | null>(null);
  const [showLightbox, setShowLightbox] = useState(false);
  const [tefTimedUp, setTefTimedUp] = useState(false);
  const [tefAdTurnCount, setTefAdTurnCount] = useState(0);
  const [tefAdIsFirstMessage, setTefAdIsFirstMessage] = useState(true);
  /** Must be declared before `useConversationTimer` below — that hook reads `showTefAdSummary` for `isActive`. */
  const [showTefAdSummary, setShowTefAdSummary] = useState(false);

  // TEF Ad conversation timer
  const { elapsed: tefElapsed, reset: resetTefTimer } = useConversationTimer(
    appState,
    tefAdMode === 'practice' && !showTefAdSummary,
    () => setTefTimedUp(true)
  );

  // TEF Questioning state
  const [tefQuestioningMode, setTefQuestioningMode] = useState<TefQuestioningMode>('none');
  const [tefQuestioningImage, setTefQuestioningImage] = useState<string | null>(null);
  const [tefQuestioningTimedUp, setTefQuestioningTimedUp] = useState(false);
  const [tefQuestioningQuestionCount, setTefQuestioningQuestionCount] = useState(0);
  const [tefQuestioningRepeatCount, setTefQuestioningRepeatCount] = useState(0);
  const [tefQuestioningIsFirstMessage, setTefQuestioningIsFirstMessage] = useState(true);
  const [showTefQuestioningSummary, setShowTefQuestioningSummary] = useState(false);

  // Review state — arrays to support carousel/regenerate
  const [tefQuestioningReviews, setTefQuestioningReviews] = useState<TefReview[]>([]);
  const [tefQuestioningReviewIndex, setTefQuestioningReviewIndex] = useState(0);
  const [tefQuestioningReviewLoading, setTefQuestioningReviewLoading] = useState(false);
  const [tefQuestioningReviewError, setTefQuestioningReviewError] = useState<string | null>(null);

  const [tefAdReviews, setTefAdReviews] = useState<TefReview[]>([]);
  const [tefAdReviewIndex, setTefAdReviewIndex] = useState(0);
  const [tefAdReviewLoading, setTefAdReviewLoading] = useState(false);
  const [tefAdReviewError, setTefAdReviewError] = useState<string | null>(null);

  const [practiceGuide, setPracticeGuide] = useState<TefTopicSuggestion[] | null>(null);
  const [showTopicHistory, setShowTopicHistory] = useState(false);
  const [topicHistoryFilterAdId, setTopicHistoryFilterAdId] = useState<string | null>(null);
  const [topicHistoryInitialArchiveId, setTopicHistoryInitialArchiveId] = useState<string | null>(null);
  const [recentAdsRefreshToken, setRecentAdsRefreshToken] = useState(0);
  const [tefAdTopicArchiveSaved, setTefAdTopicArchiveSaved] = useState(false);
  const [tefQuestioningTopicArchiveSaved, setTefQuestioningTopicArchiveSaved] = useState(false);
  const currentTefAdIdRef = useRef<string | null>(null);
  const practiceGuideRequestIdRef = useRef(0);
  const openTopicsRequestIdRef = useRef(0);

  // Snapshot refs for retry/regenerate after messages state is cleared
  const tefQuestioningMessagesSnapshotRef = useRef<Message[]>([]);
  const tefAdMessagesSnapshotRef = useRef<Message[]>([]);
  const scenarioMessagesSnapshotRef = useRef<Message[]>([]);

  // Abort + stale guarding for post-exercise review requests (same pattern as scenario description).
  const tefAdReviewAbortControllerRef = useRef<AbortController | null>(null);
  const tefAdReviewRequestIdRef = useRef(0);
  const tefQuestioningReviewAbortControllerRef = useRef<AbortController | null>(null);
  const tefQuestioningReviewRequestIdRef = useRef(0);

  // Refs to keep handleTefQuestioningTimeUp (useCallback with []) in sync with current state.
  // Sync assignments (.current = ...) happen after tefQuestioningElapsed is declared below.
  const tefQuestioningElapsedRef = useRef(0);
  const activeScenarioRef = useRef<Scenario | null>(null);
  activeScenarioRef.current = activeScenario;
  const invalidatePracticeGuideRequest = useCallback(() => {
    practiceGuideRequestIdRef.current += 1;
  }, []);
  const loadPracticeGuideForAd = useCallback(async (adId: string) => {
    const requestId = ++practiceGuideRequestIdRef.current;
    try {
      const latest = await getLatestTopicArchive(adId);
      if (requestId !== practiceGuideRequestIdRef.current) return;
      setPracticeGuide(latest?.topicSuggestions ?? null);
    } catch (error) {
      if (requestId !== practiceGuideRequestIdRef.current) return;
      console.error('Failed to load practice guide:', error);
      setPracticeGuide(null);
    }
  }, []);

  const openTopicHistory = useCallback(
    (filterAdId: string | null = null, options?: { archiveId?: string | null }) => {
      // Direct navigation supersedes any pending saved-ad latest-archive lookup.
      openTopicsRequestIdRef.current += 1;
      setTopicHistoryFilterAdId(filterAdId);
      setTopicHistoryInitialArchiveId(options?.archiveId ?? null);
      setShowTopicHistory(true);
    },
    []
  );

  const openTopicsForSavedAd = useCallback(
    async (ad: TefSavedAd) => {
      const requestId = ++openTopicsRequestIdRef.current;
      try {
        const latest = await getLatestTopicArchive(ad.id);
        if (requestId !== openTopicsRequestIdRef.current) return;
        openTopicHistory(ad.id, { archiveId: latest?.id ?? null });
      } catch (error) {
        if (requestId !== openTopicsRequestIdRef.current) return;
        console.error('Failed to select latest topic archive:', error);
        openTopicHistory(ad.id);
      }
    },
    [openTopicHistory]
  );

  const closeTopicHistory = useCallback(() => {
    openTopicsRequestIdRef.current += 1;
    setShowTopicHistory(false);
    setTopicHistoryFilterAdId(null);
    setTopicHistoryInitialArchiveId(null);
  }, []);

  const persistReviewTopics = useCallback(
    async (adId: string, exerciseType: 'persuasion' | 'questioning', review: TefReview): Promise<boolean> => {
      if (!adId || review.topicSuggestions.length === 0) return false;
      try {
        await saveTopicArchive({
          adId,
          exerciseType,
          topicSuggestions: review.topicSuggestions,
        });
        return true;
      } catch (err) {
        console.error('Failed to persist topic archive:', err);
        return false;
      }
    },
    []
  );

  // AbortController for cancelling in-flight requests (declared here so timer callback can use it)
  const abortControllerRef = useRef<AbortController | null>(null);
  const scenarioReviewAbortControllerRef = useRef<AbortController | null>(null);
  const scenarioReviewRequestIdRef = useRef(0);

  const startScenarioReview = (snapshot: Message[]) => {
    const scenario = activeScenarioRef.current;
    scenarioReviewAbortControllerRef.current?.abort();
    const abortController = new AbortController();
    scenarioReviewAbortControllerRef.current = abortController;
    const currentRequestId = ++scenarioReviewRequestIdRef.current;
    setScenarioReviews([]);
    setScenarioReviewIndex(0);
    setScenarioReviewError(null);
    setScenarioReviewLoading(true);
    generateScenarioStandardizationReview({
      messages: snapshot,
      scenarioName: scenario?.name,
      scenarioDescription: scenario?.aiSummary || scenario?.description,
      threadId: scenario?.id,
      signal: abortController.signal,
    })
      .then((review) => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        if (review) {
          setScenarioReviews([review]);
          setScenarioReviewIndex(0);
        }
      })
      .catch((error) => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        setScenarioReviewError(error instanceof Error ? error.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        if (scenarioReviewAbortControllerRef.current === abortController) {
          scenarioReviewAbortControllerRef.current = null;
        }
        setScenarioReviewLoading(false);
      });
  };

  const regenerateScenarioReview = (snapshot: Message[]) => {
    const scenario = activeScenarioRef.current;
    scenarioReviewAbortControllerRef.current?.abort();
    const abortController = new AbortController();
    scenarioReviewAbortControllerRef.current = abortController;
    const currentRequestId = ++scenarioReviewRequestIdRef.current;
    setScenarioReviewError(null);
    setScenarioReviewLoading(true);
    generateScenarioStandardizationReview({
      messages: snapshot,
      scenarioName: scenario?.name,
      scenarioDescription: scenario?.aiSummary || scenario?.description,
      threadId: scenario?.id,
      signal: abortController.signal,
    })
      .then((review) => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        if (review) {
          setScenarioReviews((prev) => {
            const next = [...prev, review];
            setScenarioReviewIndex(next.length - 1);
            return next;
          });
        }
      })
      .catch((error) => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        setScenarioReviewError(error instanceof Error ? error.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId !== scenarioReviewRequestIdRef.current) {
          return;
        }
        if (scenarioReviewAbortControllerRef.current === abortController) {
          scenarioReviewAbortControllerRef.current = null;
        }
        setScenarioReviewLoading(false);
      });
  };

  // ---------------------------------------------------------------------------
  // TEF Questioning review helpers
  // ---------------------------------------------------------------------------

  const abortTefQuestioningReview = useCallback(() => {
    if (tefQuestioningReviewAbortControllerRef.current) {
      tefQuestioningReviewAbortControllerRef.current.abort();
      tefQuestioningReviewAbortControllerRef.current = null;
    }
  }, []);

  const invalidateTefQuestioningReview = useCallback(() => {
    tefQuestioningReviewRequestIdRef.current += 1;
    abortTefQuestioningReview();
  }, [abortTefQuestioningReview]);

  const startTefQuestioningReview = (snapshot: Message[]) => {
    const adId = currentTefAdIdRef.current;
    const adSummary = activeScenarioRef.current?.aiSummary;
    const currentRequestId = ++tefQuestioningReviewRequestIdRef.current;

    abortTefQuestioningReview();
    const abortController = new AbortController();
    tefQuestioningReviewAbortControllerRef.current = abortController;

    setTefQuestioningReviews([]);
    setTefQuestioningReviewIndex(0);
    setTefQuestioningReviewError(null);
    setTefQuestioningReviewLoading(true);
    generateTefReview({
      exerciseType: 'questioning',
      messages: snapshot,
      adSummary,
      elapsedSeconds: tefQuestioningElapsedRef.current,
      signal: abortController.signal,
    })
      .then(async (r) => {
        if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
        if (r) {
          setTefQuestioningReviews([r]);
          setTefQuestioningReviewIndex(0);
          if (adId && await persistReviewTopics(adId, 'questioning', r)) {
            if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
            setTefQuestioningTopicArchiveSaved(true);
            await loadPracticeGuideForAd(adId);
          }
        }
      })
      .catch((e) => {
        if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
        if (isAbortLikeError(e)) return;
        setTefQuestioningReviewError(e instanceof Error ? e.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId === tefQuestioningReviewRequestIdRef.current) {
          setTefQuestioningReviewLoading(false);
        }
        if (tefQuestioningReviewAbortControllerRef.current === abortController) {
          tefQuestioningReviewAbortControllerRef.current = null;
        }
      });
  };

  const regenerateTefQuestioningReview = (snapshot: Message[]) => {
    const adId = currentTefAdIdRef.current;
    const adSummary = activeScenarioRef.current?.aiSummary;
    const currentRequestId = ++tefQuestioningReviewRequestIdRef.current;

    abortTefQuestioningReview();
    const abortController = new AbortController();
    tefQuestioningReviewAbortControllerRef.current = abortController;

    setTefQuestioningReviewError(null);
    setTefQuestioningReviewLoading(true);
    generateTefReview({
      exerciseType: 'questioning',
      messages: snapshot,
      adSummary,
      elapsedSeconds: tefQuestioningElapsedRef.current,
      signal: abortController.signal,
    })
      .then(async (r) => {
        if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
        if (r) {
          const nextReviewIndex = tefQuestioningReviews.length;
          setTefQuestioningReviews((prev) => [...prev, r]);
          setTefQuestioningReviewIndex(nextReviewIndex);
          if (adId && await persistReviewTopics(adId, 'questioning', r)) {
            if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
            setTefQuestioningTopicArchiveSaved(true);
            await loadPracticeGuideForAd(adId);
          }
        }
      })
      .catch((e) => {
        if (currentRequestId !== tefQuestioningReviewRequestIdRef.current) return;
        if (isAbortLikeError(e)) return;
        setTefQuestioningReviewError(e instanceof Error ? e.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId === tefQuestioningReviewRequestIdRef.current) {
          setTefQuestioningReviewLoading(false);
        }
        if (tefQuestioningReviewAbortControllerRef.current === abortController) {
          tefQuestioningReviewAbortControllerRef.current = null;
        }
      });
  };

  // ---------------------------------------------------------------------------
  // TEF Ad review helpers
  // ---------------------------------------------------------------------------

  const abortTefAdReview = useCallback(() => {
    if (tefAdReviewAbortControllerRef.current) {
      tefAdReviewAbortControllerRef.current.abort();
      tefAdReviewAbortControllerRef.current = null;
    }
  }, []);

  const invalidateTefAdReview = useCallback(() => {
    tefAdReviewRequestIdRef.current += 1;
    abortTefAdReview();
  }, [abortTefAdReview]);

  const startTefAdReview = (snapshot: Message[]) => {
    const adId = currentTefAdIdRef.current;
    const adSummary = activeScenario?.aiSummary;
    const currentRequestId = ++tefAdReviewRequestIdRef.current;

    abortTefAdReview();
    const abortController = new AbortController();
    tefAdReviewAbortControllerRef.current = abortController;

    setTefAdReviews([]);
    setTefAdReviewIndex(0);
    setTefAdReviewError(null);
    setTefAdReviewLoading(true);
    generateTefReview({
      exerciseType: 'persuasion',
      messages: snapshot,
      adSummary,
      elapsedSeconds: tefElapsed,
      signal: abortController.signal,
    })
      .then(async (r) => {
        if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
        if (r) {
          setTefAdReviews([r]);
          setTefAdReviewIndex(0);
          if (adId && await persistReviewTopics(adId, 'persuasion', r)) {
            if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
            setTefAdTopicArchiveSaved(true);
            await loadPracticeGuideForAd(adId);
          }
        }
      })
      .catch((e) => {
        if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
        if (isAbortLikeError(e)) return;
        setTefAdReviewError(e instanceof Error ? e.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId === tefAdReviewRequestIdRef.current) {
          setTefAdReviewLoading(false);
        }
        if (tefAdReviewAbortControllerRef.current === abortController) {
          tefAdReviewAbortControllerRef.current = null;
        }
      });
  };

  const regenerateTefAdReview = (snapshot: Message[]) => {
    const adId = currentTefAdIdRef.current;
    const adSummary = activeScenario?.aiSummary;
    const currentRequestId = ++tefAdReviewRequestIdRef.current;

    abortTefAdReview();
    const abortController = new AbortController();
    tefAdReviewAbortControllerRef.current = abortController;

    setTefAdReviewError(null);
    setTefAdReviewLoading(true);
    generateTefReview({
      exerciseType: 'persuasion',
      messages: snapshot,
      adSummary,
      elapsedSeconds: tefElapsed,
      signal: abortController.signal,
    })
      .then(async (r) => {
        if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
        if (r) {
          const nextReviewIndex = tefAdReviews.length;
          setTefAdReviews((prev) => [...prev, r]);
          setTefAdReviewIndex(nextReviewIndex);
          if (adId && await persistReviewTopics(adId, 'persuasion', r)) {
            if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
            setTefAdTopicArchiveSaved(true);
            await loadPracticeGuideForAd(adId);
          }
        }
      })
      .catch((e) => {
        if (currentRequestId !== tefAdReviewRequestIdRef.current) return;
        if (isAbortLikeError(e)) return;
        setTefAdReviewError(e instanceof Error ? e.message : 'Review failed');
      })
      .finally(() => {
        if (currentRequestId === tefAdReviewRequestIdRef.current) {
          setTefAdReviewLoading(false);
        }
        if (tefAdReviewAbortControllerRef.current === abortController) {
          tefAdReviewAbortControllerRef.current = null;
        }
      });
  };

  // TEF Questioning conversation timer (5-minute limit)
  const cancelRecordingRef = useRef<(() => void) | null>(null);

  const handleTefQuestioningTimeUp = useCallback(() => {
    // Treat this as an intentional abort so processAudioMessage doesn't
    // fall through into ERROR UI on AbortError.
    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appStateRef.current === AppState.RECORDING) {
      cancelRecordingRef.current?.();
    }
    setTefQuestioningTimedUp(true);
    invalidateTefQuestioningReview();
    setShowTefQuestioningSummary(true);
    const snapshot = messagesRef.current;
    tefQuestioningMessagesSnapshotRef.current = snapshot;
    startTefQuestioningReview(snapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { elapsed: tefQuestioningElapsed, reset: resetTefQuestioningTimer } = useConversationTimer(
    appState,
    tefQuestioningMode === 'practice' && !showTefQuestioningSummary,
    handleTefQuestioningTimeUp,
    300
  );
  // Keep ref in sync so the memoized handleTefQuestioningTimeUp always reads the latest value
  tefQuestioningElapsedRef.current = tefQuestioningElapsed;

  // Audio retry state - stores last recorded audio for retry on failure
  // and for regenerating the last successful AI reply.
  const [lastChatAudio, setLastChatAudio] = useState<AudioData | null>(null);
  const [lastDescriptionAudio, setLastDescriptionAudio] = useState<AudioData | null>(null);
  const [canRetryChatAudio, setCanRetryChatAudio] = useState(false);
  const [canRetryDescriptionAudio, setCanRetryDescriptionAudio] = useState(false);
  const [retryingMessageTimestamps, setRetryingMessageTimestamps] = useState<Set<number>>(new Set());
  /** Distinguishes footer Retry after a failed regenerate vs a failed new turn. */
  const chatRetryModeRef = useRef<'append' | 'regenerate'>('append');
  /** Snapshot of shared history before a regenerate attempt, restored on failure. */
  const regenerateHistorySnapshotRef = useRef<ReturnType<typeof getConversationHistory> | null>(null);

  // Practice mode sheet state
  const [showModeSheet, setShowModeSheet] = useState(false);

  // API Key management state
  const [showApiKeyModal, setShowApiKeyModal] = useState(false);
  const [apiKeyModalError, setApiKeyModalError] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [apiKeyCheckDone, setApiKeyCheckDone] = useState(false);

  // Ref to track if we're recording for scenario description
  const scenarioRecordingRef = useRef(false);
  const scenarioSetupOpenRef = useRef(false);

  // Abort + stale guarding for scenario description transcription requests.
  const scenarioDescriptionAbortControllerRef = useRef<AbortController | null>(null);
  const scenarioDescriptionRequestIdRef = useRef(0);

  // Abort + stale guarding for scenario-planning (roadmap generation)
  // requests — distinct from the transcription refs above. Without this,
  // clicking "Start" twice in a row (e.g. going back and retrying) fires two
  // concurrent AI planning requests, and whichever settles last silently
  // overwrites the other's data regardless of which one the user actually
  // meant to keep.
  const scenarioPlanningAbortControllerRef = useRef<AbortController | null>(null);
  const scenarioPlanningRequestIdRef = useRef(0);

  // Ref to track if processing was aborted by the user
  const processingAbortedRef = useRef(false);
  /** Set before abort for user cancel (orb) or pipeline deadline; cleared in processAudioMessage finally/catch. */
  const pipelineFailureKindRef = useRef<'timeout' | 'user_cancel' | null>(null);
  // Request ID counter to detect stale responses from previous requests
  const requestIdRef = useRef(0);

  // Error flash state
  const [errorFlashVisible, setErrorFlashVisible] = useState(false);
  const [errorFlashMessage, setErrorFlashMessage] = useState<string>('');
  /** Persistent copy for ERROR status line (aligned with flash on pipeline failures). */
  const [chatProcessingErrorMessage, setChatProcessingErrorMessage] = useState('');

  const hasMessages = messages.length > 0;
  void sessionEpoch;
  const geminiKeyMissing = apiKeyCheckDone && !hasApiKeyOrEnv('gemini');

  /**
   * Shows an error flash message that auto-dismisses after 3 seconds
   */
  const showErrorFlash = useCallback((message?: string) => {
    const errorMsg = message || 'An error occurred. Please try again.';
    setErrorFlashMessage(errorMsg);
    setErrorFlashVisible(true);
    setTimeout(() => {
      setErrorFlashVisible(false);
      setErrorFlashMessage('');
    }, 3000);
  }, []);

  const {
    isRecording,
    isPlaying,
    volume,
    startRecording,
    stopRecording,
    cancelRecording,
    getAudioContext,
    checkMicrophonePermission,
    requestMicrophonePermission
  } = useAudio();
  cancelRecordingRef.current = cancelRecording;

  // Check for API keys on mount; never show modal on load so user can see the app first
  useEffect(() => {
    const checkApiKeys = async () => {
      try {
        await initializeDurableData();
      } catch (error) {
        console.error('Failed to initialize durable local data:', error);
      }
      clearLegacyLocalStorageKeys();
      await refreshSessionStatus();
      setSessionEpoch((value) => value + 1);
      setApiKeyCheckDone(true);
      if (hasApiKeyOrEnv('gemini')) {
        try {
          await initializeSession();
        } catch (error) {
          console.error('Failed to initialize Gemini session:', error);
        }
      }
    };
    checkApiKeys();
  }, []);

  // Handle API key save - re-initialize services if needed
  const handleApiKeySave = async () => {
    setSessionEpoch((value) => value + 1);
    if (hasApiKeyOrEnv('gemini')) {
      try {
        await initializeSession();
      } catch (error) {
        console.error('Failed to re-initialize Gemini session:', error);
      }
    }
    setApiKeyCheckDone(true);
  };

  const openApiKeyModal = (message?: string) => {
    setApiKeyModalError(message ?? null);
    setShowApiKeyModal(true);
  };

  // Handle API key modal close
  const handleApiKeyModalClose = () => {
    setShowApiKeyModal(false);
    setApiKeyModalError(null);
    setApiKeyCheckDone(true);
  };

  const handleCancelRecording = useCallback(() => {
    if (appState === AppState.RECORDING) {
      cancelRecording();
      setAppState(AppState.IDLE);
    }
  }, [appState, cancelRecording]);

  // Handle Escape key to cancel recording
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && appState === AppState.RECORDING) {
        handleCancelRecording();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [appState, handleCancelRecording]);

  // Handle Playback Speed updates
  const handleSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
  };

  const handleStartInteraction = async () => {
    // Boilerplate to ensure AudioContext is resumed on user gesture
    getAudioContext();
    setHasStarted(true);
  };

  /**
   * Check microphone permission and request if necessary.
   * Returns true if permission is granted, false otherwise.
   */
  const ensureMicrophonePermission = useCallback(async (): Promise<boolean> => {
    const permissionState = await checkMicrophonePermission();

    if (permissionState === 'granted') {
      return true;
    }

    if (permissionState === 'denied') {
      alert('Microphone access has been denied. Please enable microphone access in your browser settings to use voice recording.');
      return false;
    }

    // For 'prompt' or 'unsupported' states, request permission
    const granted = await requestMicrophonePermission();
    if (!granted) {
      alert('Microphone access is required for voice recording. Please allow microphone access and try again.');
      return false;
    }

    return true;
  }, [checkMicrophonePermission, requestMicrophonePermission]);

  const handleStartRecording = async () => {
    if (!hasApiKeyOrEnv('gemini')) {
      openApiKeyModal();
      return;
    }
    if (!hasStarted) await handleStartInteraction();

    // Check and request microphone permission before starting
    const hasPermission = await ensureMicrophonePermission();
    if (!hasPermission) {
      return;
    }

    // Clear ERROR retry UI when starting a new recording, but keep lastChatAudio
    // so the Regenerate button can stay on the previous AI reply (disabled) until
    // a new assistant message replaces that turn.
    setCanRetryChatAudio(false);
    setChatProcessingErrorMessage('');
    chatRetryModeRef.current = 'append';
    regenerateHistorySnapshotRef.current = null;

    setAppState(AppState.RECORDING);
    await startRecording();
  };

  /**
   * Processes audio data (from recording, error retry, or regenerate) and sends it to the AI.
   * When `regenerate` is true, rolls back the last shared-history turn, replaces the last
   * assistant UI bubbles on success, and does not re-increment TEF counters. PROCESSING
   * pauses TEF timers the same way as a normal reply.
   */
  const processAudioMessage = async (
    audioData: AudioData,
    options?: { regenerate?: boolean }
  ) => {
    const isRegenerate = options?.regenerate === true;
    processingAbortedRef.current = false;
    const userAbort = new AbortController();
    abortControllerRef.current = userAbort;
    const deadlineAbort = new AbortController();
    let deadlineTimeoutId: ReturnType<typeof setTimeout> | undefined;
    // Increment request ID so we can detect stale responses
    const currentRequestId = ++requestIdRef.current;
    setAppState(AppState.PROCESSING);
    setChatProcessingErrorMessage('');

    // For regenerate: truncate shared text history, then rebuild the Gemini chat
    // from prior UI turns using each user's recorded audio (not transcripts).
    // The last user audio is sent separately via sendVoiceMessage below.
    if (isRegenerate) {
      const historySnapshot = getConversationHistory();
      if (historySnapshot.length < 2) {
        setChatProcessingErrorMessage('Nothing to regenerate.');
        setAppState(AppState.ERROR);
        showErrorFlash('Nothing to regenerate.');
        abortControllerRef.current = null;
        return;
      }
      const turn = findLastAssistantTurn(messagesRef.current);
      if (!turn) {
        setChatProcessingErrorMessage('Nothing to regenerate.');
        setAppState(AppState.ERROR);
        showErrorFlash('Nothing to regenerate.');
        abortControllerRef.current = null;
        return;
      }
      regenerateHistorySnapshotRef.current = historySnapshot;
      const truncated = historySnapshot.slice(0, -2);
      setHistory(truncated);
      // Do not seed the chat with text transcripts — rebuild from recordings instead.
    } else {
      regenerateHistorySnapshotRef.current = null;
    }

    const isRequestCurrent = () =>
      !processingAbortedRef.current && currentRequestId === requestIdRef.current;

    const pipelineSignal = combineAbortSignals(userAbort.signal, deadlineAbort.signal);

    /** Restore truncated history only while this turn still owns the session. */
    const restoreRegenerateHistoryIfCurrent = async () => {
      if (!isRegenerate || !isRequestCurrent()) return;
      const snapshot = regenerateHistorySnapshotRef.current;
      if (!snapshot) return;
      regenerateHistorySnapshotRef.current = null;
      if (!isRequestCurrent()) {
        regenerateHistorySnapshotRef.current = snapshot;
        return;
      }
      setHistory(snapshot);
      if (!isRequestCurrent()) return;
      try {
        await resetSessionWithUserAudioHistory(
          activeScenarioRef.current,
          messagesRef.current,
          pipelineSignal
        );
        if (!isRequestCurrent()) return;
      } catch {
        if (!isRequestCurrent()) return;
        resetSession(activeScenarioRef.current, snapshot);
      }
    };

    try {
      deadlineTimeoutId = setTimeout(() => {
        pipelineFailureKindRef.current = 'timeout';
        deadlineAbort.abort();
      }, PIPELINE_MAX_MS);

      if (isRegenerate) {
        const turn = findLastAssistantTurn(messagesRef.current);
        const priorUiMessages = turn
          ? messagesRef.current.slice(0, turn.lastUserIndex)
          : [];
        await resetSessionWithUserAudioHistory(
          activeScenarioRef.current,
          priorUiMessages,
          pipelineSignal
        );
      }

      const { base64, mimeType } = audioData;

      const priorMessages = isRegenerate
        ? (() => {
            const turn = findLastAssistantTurn(messagesRef.current);
            return turn ? messagesRef.current.slice(0, turn.lastUserIndex) : [];
          })()
        : messagesRef.current;

      // Build phase-based per-turn context for TEF Ad practice
      // Skip context injection for the very first message (greeting turn)
      let phaseContextText: string | undefined;
      if (tefAdMode === 'practice') {
        if (isRegenerate) {
          // After success, turnCount already includes this turn (0 = greeting).
          phaseContextText = buildPersuasionPhaseContext(
            persuasionPhaseTurnNumber(tefAdTurnCount, true)
          );
        } else if (!tefAdIsFirstMessage) {
          phaseContextText = buildPersuasionPhaseContext(
            persuasionPhaseTurnNumber(tefAdTurnCount, false)
          );
        }
      }
      // Use Gemini for speaking practice — always send the latest user audio.
      // On regenerate, prior turns were rebuilt with user recordings above.
      const response = await sendVoiceMessage(
        base64,
        mimeType,
        pipelineSignal,
        phaseContextText,
        priorMessages,
        { regenerate: isRegenerate }
      );

      // Check if user aborted or a newer request has started (stale response)
      if (processingAbortedRef.current || currentRequestId !== requestIdRef.current) {
        if (response.audioUrl) {
          if (Array.isArray(response.audioUrl)) {
            response.audioUrl.forEach(url => {
              URL.revokeObjectURL(url);
            });
          } else {
            URL.revokeObjectURL(response.audioUrl);
          }
        }
        await restoreRegenerateHistoryIfCurrent();
        return;
      }

      const failInvalidMultiCharacter = async () => {
        console.error('Invalid multi-character response from AI');
        const invalidMsg = 'Invalid response format from AI';
        await restoreRegenerateHistoryIfCurrent();
        if (!isRequestCurrent()) return;
        setChatProcessingErrorMessage(invalidMsg);
        setCanRetryChatAudio(true);
        setAppState(AppState.ERROR);
        showErrorFlash(invalidMsg);
      };

      // Handle multi-character response
      if (Array.isArray(response.audioUrl)) {
        // Validate multi-character response structure
        if (!response.characters || !Array.isArray(response.characters)) {
          await failInvalidMultiCharacter();
          return;
        }

        if (!Array.isArray(response.modelText)) {
          await failInvalidMultiCharacter();
          return;
        }

        // Verify all arrays have matching lengths
        const audioUrls = response.audioUrl;
        const characters = response.characters;
        const modelTexts = response.modelText;

        if (audioUrls.length !== characters.length || audioUrls.length !== modelTexts.length) {
          await failInvalidMultiCharacter();
          return;
        }

        if (isRegenerate) {
          const turn = findLastAssistantTurn(messagesRef.current);
          const previousIsRepeat = turn
            ? messagesRef.current[turn.lastUserIndex]?.isRepeat
            : undefined;

          const replaced = replaceLastAssistantTurnMessages(messagesRef.current, response, {
            tefQuestioningUpdate: {
              isPractice: tefQuestioningMode === 'practice',
              skipFirstMessageMeta:
                tefQuestioningMode === 'practice' && tefQuestioningQuestionCount === 0,
            },
          });
          setMessages(replaced.messages);
          if (replaced.autoPlayMessageId != null) {
            setAutoPlayMessageId(replaced.autoPlayMessageId);
          }

          if (tefQuestioningMode === 'practice' && tefQuestioningQuestionCount > 0) {
            setTefQuestioningRepeatCount((prev) =>
              nextRepeatCountAfterRegenerate(prev, previousIsRepeat, response.isRepeat)
            );
          }

          if (shouldSetHintFromResponse(scenarioMode, response.hint)) {
            setCurrentHint(response.hint);
          }
          if (response.currentStepIndex !== undefined) {
            const stepsLength = getScenarioSteps(activeScenarioRef.current).length;
            setCurrentRoadmapStepIndex((prev) =>
              advanceRoadmapStep(prev, response.currentStepIndex, stepsLength)
            );
          }
        } else {
          const timestamp = Date.now();

          // Create a blob URL for the user's recorded audio so the review service
          // can evaluate actual speech rather than relying solely on transcripts.
          const userAudioBlob = new Blob(
            [Uint8Array.from(atob(base64), c => c.charCodeAt(0))],
            { type: mimeType }
          );
          const userAudioUrl = URL.createObjectURL(userAudioBlob);

          const userMessage: Message = { role: 'user', text: response.userText, timestamp, audioUrl: userAudioUrl };

          // Create separate messages for each character
          const modelMessages: Message[] = characters.map((char, idx) => ({
            role: 'model' as const,
            text: modelTexts[idx],
            timestamp: timestamp + idx + 1,
            audioUrl: audioUrls[idx],
            characterId: char.characterId,
            characterName: char.characterName,
            voiceName: char.voiceName,
            hint: idx === characters.length - 1 ? response.hint : undefined,
            audioGenerationFailed: char.audioGenerationFailed || false,
            audioErrorDetail: char.audioErrorDetail,
            frenchText: char.frenchText // Store French text for TTS retry
          }));

          setMessages(prev => [...prev, userMessage, ...modelMessages]);

          // Update current hint (role-play scenario practice only)
          if (shouldSetHintFromResponse(scenarioMode, response.hint)) {
            setCurrentHint(response.hint);
          }

          // Scenario roadmap auto-advance — "never regress" (like the hint already
          // does). Multi-character scenarios (e.g. Baker + Cashier) need this too,
          // not just the single-character branch below.
          if (response.currentStepIndex !== undefined) {
            const stepsLength = getScenarioSteps(activeScenarioRef.current).length;
            setCurrentRoadmapStepIndex((prev) =>
              advanceRoadmapStep(prev, response.currentStepIndex, stepsLength)
            );
          }

          // Set the first character message to auto-play (others will auto-play sequentially)
          setAutoPlayMessageId(timestamp + 1);
        }
      } else {
        // Single-character response (original behavior)
        const { audioUrl, userText, modelText, hint, voiceName, audioGenerationFailed, audioErrorDetail, characters } = response;

        if (isRegenerate) {
          const turn = findLastAssistantTurn(messagesRef.current);
          const previousIsRepeat = turn
            ? messagesRef.current[turn.lastUserIndex]?.isRepeat
            : undefined;

          const replaced = replaceLastAssistantTurnMessages(messagesRef.current, response, {
            tefQuestioningUpdate: {
              isPractice: tefQuestioningMode === 'practice',
              skipFirstMessageMeta: tefQuestioningMode === 'practice' && tefQuestioningQuestionCount === 0,
            },
          });
          setMessages(replaced.messages);
          if (replaced.autoPlayMessageId != null) {
            setAutoPlayMessageId(replaced.autoPlayMessageId);
          }

          if (tefQuestioningMode === 'practice' && tefQuestioningQuestionCount > 0) {
            setTefQuestioningRepeatCount((prev) =>
              nextRepeatCountAfterRegenerate(prev, previousIsRepeat, response.isRepeat)
            );
          }

          if (shouldSetHintFromResponse(scenarioMode, hint)) {
            setCurrentHint(hint);
          }
          if (response.currentStepIndex !== undefined) {
            const stepsLength = getScenarioSteps(activeScenarioRef.current).length;
            setCurrentRoadmapStepIndex((prev) =>
              advanceRoadmapStep(prev, response.currentStepIndex, stepsLength)
            );
          }
        } else {
          // Add messages to history (append for chronological order - newest last)
          const timestamp = Date.now();
          const modelTimestamp = timestamp + 1;

          // Create a blob URL for the user's recorded audio so the review service
          // can evaluate actual speech rather than relying solely on transcripts.
          const userAudioBlob = new Blob(
            [Uint8Array.from(atob(base64), c => c.charCodeAt(0))],
            { type: mimeType }
          );
          const userAudioUrl = URL.createObjectURL(userAudioBlob);

          setMessages(prev => [
            ...prev,
            {
              role: 'user',
              text: userText,
              timestamp,
              audioUrl: userAudioUrl,
              ...(tefQuestioningMode === 'practice' && !tefQuestioningIsFirstMessage && {
                isRepeat: response.isRepeat,
                conceptLabels: response.conceptLabels,
              }),
            },
            {
              role: 'model',
              text: modelText as string,
              timestamp: modelTimestamp,
              audioUrl: audioUrl as string,
              hint,
              voiceName,
              audioGenerationFailed,
              audioErrorDetail,
              frenchText: characters?.[0]?.frenchText // Store French text for TTS retry
            },
          ]);

          // Update current hint (role-play scenario practice only)
          if (shouldSetHintFromResponse(scenarioMode, hint)) {
            setCurrentHint(hint);
          }

          // Scenario roadmap auto-advance — "never regress" (like the hint already does).
          if (response.currentStepIndex !== undefined) {
            const stepsLength = getScenarioSteps(activeScenarioRef.current).length;
            setCurrentRoadmapStepIndex((prev) =>
              advanceRoadmapStep(prev, response.currentStepIndex, stepsLength)
            );
          }

          // Set the new model message to auto-play
          setAutoPlayMessageId(modelTimestamp);
        }
      }

      // Success — keep lastChatAudio so the user can regenerate this turn.
      // Clear ERROR retry flag only.
      setCanRetryChatAudio(false);
      regenerateHistorySnapshotRef.current = null;
      setChatProcessingErrorMessage('');
      setAppState(AppState.IDLE);

      // Persuasion / questioning counters: only for new turns, not regenerates
      if (!isRegenerate) {
        // Persuasion first-message handling
        if (tefAdMode === 'practice') {
          if (tefAdIsFirstMessage) {
            // First turn is a greeting — skip turn count increment, just mark first message done
            setTefAdIsFirstMessage(false);
          } else {
            // Increment turn count after each non-first successful user turn
            setTefAdTurnCount(prev => prev + 1);
          }
        }

        // TEF Questioning: count questions (skip first message / greeting)
        if (tefQuestioningMode === 'practice') {
          if (tefQuestioningIsFirstMessage) {
            setTefQuestioningIsFirstMessage(false);
          } else {
            setTefQuestioningQuestionCount(c => c + 1);
            if (response.isRepeat === true) {
              setTefQuestioningRepeatCount(r => r + 1);
            }
          }
        }
      }

    } catch (error) {
      const kind = pipelineFailureKindRef.current;
      pipelineFailureKindRef.current = null;

      // If aborted or superseded by a newer request, don't show error
      if (processingAbortedRef.current || currentRequestId !== requestIdRef.current) {
        await restoreRegenerateHistoryIfCurrent();
        return;
      }

      // Restore prior history so UI and shared history stay aligned after a failed regenerate
      await restoreRegenerateHistoryIfCurrent();

      const isAbort = isAbortLikeError(error);
      const defaultMsg = 'Connection error. Please try again.';

      if (isAbort && kind === 'user_cancel') {
        const msg = 'You canceled the processing.';
        setChatProcessingErrorMessage(msg);
        setCanRetryChatAudio(true);
        setAppState(AppState.ERROR);
        showErrorFlash(msg);
        return;
      }
      if (isAbort && kind === 'timeout') {
        const msg = 'Connection timed out';
        setChatProcessingErrorMessage(msg);
        setCanRetryChatAudio(true);
        setAppState(AppState.ERROR);
        showErrorFlash(msg);
        return;
      }

      console.error("Interaction failed", error);
      if (error instanceof BffError && error.code === 'UPSTREAM_AUTH_FAILED') {
        openApiKeyModal(error.message);
        setChatProcessingErrorMessage(error.message);
        setCanRetryChatAudio(true);
        setAppState(AppState.ERROR);
        showErrorFlash(error.message);
        return;
      }
      // Prefer the BFF/upstream message when present (e.g. billing 402) over a generic connection error.
      const upstreamMsg =
        error instanceof BffError && error.message && error.message !== error.code
          ? error.message
          : defaultMsg;
      setChatProcessingErrorMessage(upstreamMsg);
      setCanRetryChatAudio(true);
      setAppState(AppState.ERROR);
      showErrorFlash(upstreamMsg);
    } finally {
      if (deadlineTimeoutId !== undefined) {
        clearTimeout(deadlineTimeoutId);
      }
      abortControllerRef.current = null;
      pipelineFailureKindRef.current = null;
    }
  };

  const handleStopRecording = async () => {
    processingAbortedRef.current = false;
    setAppState(AppState.PROCESSING);

    try {
      // Destructure base64 and mimeType from the hook
      const { base64, mimeType } = await stopRecording();

      // Check if user aborted while recording was stopping
      if (processingAbortedRef.current) {
        return;
      }

      // Store the audio for potential retry / regenerate
      const audioData: AudioData = { base64, mimeType };
      setLastChatAudio(audioData);
      chatRetryModeRef.current = 'append';

      // Process the audio
      await processAudioMessage(audioData);

    } catch (error) {
      // If aborted, don't show error
      if (processingAbortedRef.current) {
        return;
      }
      console.error("Interaction failed", error);
      const defaultMsg = 'Connection error. Please try again.';
      setChatProcessingErrorMessage(defaultMsg);
      setAppState(AppState.ERROR);
      showErrorFlash(defaultMsg);
    }
  };

  /**
   * Retry sending the last recorded chat audio
   */
  const handleRetryChatAudio = async () => {
    // iOS: must run synchronously in the tap so the reply can auto-play later
    unlockAudioPlayback();
    if (!lastChatAudio) {
      console.error("No audio to retry");
      return;
    }
    await processAudioMessage(lastChatAudio, {
      regenerate: chatRetryModeRef.current === 'regenerate',
    });
  };

  /**
   * Regenerate the last AI reply for the same user recording (replaces the model bubbles on success).
   * Sets PROCESSING so TEF timers pause like a normal reply turn.
   */
  const handleRegenerateLastResponse = async () => {
    // iOS: must run synchronously in the tap so the reply can auto-play later
    unlockAudioPlayback();
    if (!lastChatAudio) {
      console.error("No audio to regenerate from");
      return;
    }
    if (appState !== AppState.IDLE) {
      return;
    }
    if (!findLastAssistantTurn(messagesRef.current)) {
      return;
    }
    chatRetryModeRef.current = 'regenerate';
    await processAudioMessage(lastChatAudio, { regenerate: true });
  };

  /**
   * Retry generating audio for a specific message that failed
   */
  const handleRetryAudioGeneration = async (messageTimestamp: number) => {
    // iOS: must run synchronously in the tap so the reply can auto-play later
    unlockAudioPlayback();
    const message = messages.find(m => m.timestamp === messageTimestamp);
    if (!message || !message.audioGenerationFailed || !message.voiceName) {
      console.error("Cannot retry audio generation for this message", {
        hasMessage: !!message,
        audioGenerationFailed: message?.audioGenerationFailed,
        voiceName: message?.voiceName
      });
      return;
    }

    // Add this message to the retrying set
    setRetryingMessageTimestamps(prev => new Set(prev).add(messageTimestamp));

    try {
      // Use French-only text for TTS retry (falls back to full text if frenchText not available)
      const textForTTS = message.frenchText || message.text;
      const audioUrl = await generateCharacterSpeech(textForTTS, message.voiceName);

      // Update message with new audio
      setMessages(prev => prev.map(m =>
        m.timestamp === messageTimestamp
          ? { ...m, audioUrl, audioGenerationFailed: false, audioErrorDetail: undefined }
          : m
      ));
    } catch (err) {
      console.error('Audio generation retry failed:', err);
      setMessages(prev => prev.map(m =>
        m.timestamp === messageTimestamp ? { ...m, audioErrorDetail: describeSpeechError(err) } : m
      ));
    } finally {
      // Remove this message from the retrying set
      setRetryingMessageTimestamps(prev => {
        const next = new Set(prev);
        next.delete(messageTimestamp);
        return next;
      });
    }
  };

  // Abort handler - cancels in-flight processing (orb tap during PROCESSING)
  const handleAbortProcessing = useCallback(() => {
    if (!abortControllerRef.current) {
      return;
    }
    pipelineFailureKindRef.current = 'user_cancel';
    abortControllerRef.current.abort();
    // ERROR + retry are set in processAudioMessage catch (do not set processingAbortedRef — that is for exercise-exit suppress)
  }, []);

  // Orb click handler - toggle recording or abort processing
  const handleOrbClick = () => {
    // iOS: must run synchronously in the tap so the reply can auto-play later
    unlockAudioPlayback();
    if (appState === AppState.RECORDING) {
      handleStopRecording();
    } else if (appState === AppState.PROCESSING) {
      handleAbortProcessing();
    } else {
      handleStartRecording();
    }
  };

  const handleClearHistory = async () => {
    try {
      // Revoke all audio URLs before clearing messages
      messages.forEach(msg => {
        if (msg.audioUrl) {
          if (Array.isArray(msg.audioUrl)) {
            msg.audioUrl.forEach(url => {
              URL.revokeObjectURL(url);
            });
          } else {
            URL.revokeObjectURL(msg.audioUrl);
          }
        }
      });

      // Clear shared conversation history
      clearHistory();
      // Clear UI messages and hint
      setMessages([]);
      setAutoPlayMessageId(null);
      setCurrentHint(null);
      setLastChatAudio(null);
      setCanRetryChatAudio(false);
      chatRetryModeRef.current = 'append';
      regenerateHistorySnapshotRef.current = null;
      // Always reset Gemini session when clearing history, preserving scenario if active
      resetSession(activeScenario);
    } catch (error) {
      console.error("Error clearing history:", error);
      // Show error to user
      showErrorFlash();
      // Still clear UI messages even if resetSession fails
      setMessages([]);
      setAutoPlayMessageId(null);
      setCurrentHint(null);
    }
  };

  // Scenario mode handlers
  const abortScenarioDescriptionTranscription = useCallback(() => {
    if (scenarioDescriptionAbortControllerRef.current) {
      scenarioDescriptionAbortControllerRef.current.abort();
      scenarioDescriptionAbortControllerRef.current = null;
    }
  }, []);

  const handleOpenScenarioSetup = () => {
    scenarioSetupOpenRef.current = true;
    setScenarioMode('setup');
    setScenarioDescription('');
    setScenarioName('');
    setAiSummary(null);
    setRoadmapSteps([]);
    setRegeneratingScenario(null);
    setShowTranscriptOptions(false);
    setRawTranscript(null);
    setCleanedTranscript(null);
  };

  const handleCloseScenarioSetup = () => {
    // Invalidate any in-flight transcription so late-resolving promises
    // cannot overwrite transcript state after close+reopen.
    scenarioDescriptionRequestIdRef.current += 1;
    abortScenarioDescriptionTranscription();
    // Also cancel any in-flight scenario-planning (roadmap generation)
    // request — otherwise it keeps running after the modal closes and could
    // still write stale state if the user reopens the setup flow before it
    // resolves.
    cancelScenarioPlanningRequest();
    // cancelScenarioPlanningRequest() bumps the request token, so the
    // in-flight request's own `finally` block will find its token stale and
    // skip clearing this flag — clear it here instead, otherwise it stays
    // stuck `true` forever (reopening the modal would show "Processing..."
    // with nothing actually in flight).
    setIsProcessingScenario(false);
    scenarioSetupOpenRef.current = false;
    setScenarioMode('none');
    setScenarioDescription('');
    setScenarioName('');
    setAiSummary(null);
    setRoadmapSteps([]);
    setRegeneratingScenario(null);
    setDraftScenarioId(null);
    setScenarioCharacters([]); // Clear characters
    setIsRecordingDescription(false);
    setIsTranscribingDescription(false);
    setShowTranscriptOptions(false);
    setRawTranscript(null);
    setCleanedTranscript(null);
    // Clear description retry state
    setCanRetryDescriptionAudio(false);
    setLastDescriptionAudio(null);
    if (scenarioRecordingRef.current) {
      cancelRecording();
      scenarioRecordingRef.current = false;
    }
  };

  const handleStartRecordingDescription = async () => {
    // Scenario creation requires both Gemini (transcription) and OpenAI (planning)
    if (!hasApiKeyOrEnv('gemini') || !hasApiKeyOrEnv('openai')) {
      openApiKeyModal();
      return;
    }
    try {
      getAudioContext();

      // Check and request microphone permission before starting
      const hasPermission = await ensureMicrophonePermission();
      if (!hasPermission) {
        return;
      }

      // Clear retry state when starting a new recording
      setCanRetryDescriptionAudio(false);
      setLastDescriptionAudio(null);

      scenarioRecordingRef.current = true;
      setIsRecordingDescription(true);
      await startRecording();
    } catch (error) {
      console.error('Error starting recording description:', error);
      scenarioRecordingRef.current = false;
      setIsRecordingDescription(false);
      throw error;
    }
  };

  /**
   * Process description audio (from recording or retry) and transcribe it
   */
  const processDescriptionAudio = async (audioData: AudioData): Promise<void> => {
    // Increment request ID so we can ignore stale results even if the modal
    // is closed and then re-opened while a previous transcription is still in-flight.
    const currentRequestId = ++scenarioDescriptionRequestIdRef.current;

    // Abort any previous transcription attempt (e.g., quick retry or close+reopen races).
    abortScenarioDescriptionTranscription();
    const abortController = new AbortController();
    scenarioDescriptionAbortControllerRef.current = abortController;

    setIsTranscribingDescription(true);

    try {
      const { base64, mimeType } = audioData;

      // Single LLM call to transcribe and clean up the audio - using Gemini
      const { rawTranscript: rawText, cleanedTranscript: cleanedText } = await transcribeAndCleanupAudio(
        base64,
        mimeType,
        abortController.signal
      );

      // Discard results if a newer request started or the modal has been closed.
      if (currentRequestId !== scenarioDescriptionRequestIdRef.current || !scenarioSetupOpenRef.current) {
        return;
      }

      setRawTranscript(rawText);
      setCleanedTranscript(cleanedText);

      if (!rawText.trim() || !cleanedText.trim()) {
        showErrorFlash('Transcription was empty. Please try again.');
        // Keep retry available for empty transcription
        setCanRetryDescriptionAudio(true);
        return;
      }

      // Success - clear retry state
      setCanRetryDescriptionAudio(false);
      setLastDescriptionAudio(null);
      setShowTranscriptOptions(true);
    } catch (error) {
      // If this was an intentional cancellation, discard silently.
      const errName = error instanceof DOMException ? error.name : (error as any)?.name;
      if (errName === 'AbortError') {
        return;
      }

      if (currentRequestId !== scenarioDescriptionRequestIdRef.current || !scenarioSetupOpenRef.current) {
        return;
      }

      console.error('Error transcribing description:', error);
      if (scenarioSetupOpenRef.current) {
        // Enable retry with the stored audio
        setCanRetryDescriptionAudio(true);
        showErrorFlash('Failed to transcribe audio. Please try again.');
      }
    } finally {
      // Only clear the spinner for the latest attempt; stale requests must not
      // affect transcript UI state after a close+reopen race.
      if (currentRequestId === scenarioDescriptionRequestIdRef.current) {
        setIsTranscribingDescription(false);
      }

      if (scenarioDescriptionAbortControllerRef.current === abortController) {
        scenarioDescriptionAbortControllerRef.current = null;
      }
    }
  };

  const handleStopRecordingDescription = async (): Promise<void> => {
    scenarioRecordingRef.current = false;
    setIsRecordingDescription(false);

    try {
      const { base64, mimeType } = await stopRecording();

      // Store the audio for potential retry
      const audioData: AudioData = { base64, mimeType };
      setLastDescriptionAudio(audioData);

      // Process the audio
      await processDescriptionAudio(audioData);
    } catch (error) {
      console.error('Error stopping recording description:', error);
      if (scenarioSetupOpenRef.current) {
        showErrorFlash('Failed to process recording. Please try again.');
      }
    }
  };

  /**
   * Retry transcribing the last recorded description audio
   */
  const handleRetryDescriptionAudio = async (): Promise<void> => {
    if (!lastDescriptionAudio) {
      console.error("No audio to retry");
      return;
    }
    await processDescriptionAudio(lastDescriptionAudio);
  };

  const handleSelectTranscript = (useCleaned: boolean) => {
    const selectedText = useCleaned ? cleanedTranscript : rawTranscript;
    if (selectedText) {
      setScenarioDescription(selectedText);
    }
    setShowTranscriptOptions(false);
    setRawTranscript(null);
    setCleanedTranscript(null);
  };

  const handleDismissTranscriptOptions = () => {
    setShowTranscriptOptions(false);
    setRawTranscript(null);
    setCleanedTranscript(null);
  };

  const handleCancelRecordingDescription = () => {
    scenarioRecordingRef.current = false;
    setIsRecordingDescription(false);
    // Invalidate any in-flight transcription and clear spinner immediately.
    scenarioDescriptionRequestIdRef.current += 1;
    setIsTranscribingDescription(false);
    abortScenarioDescriptionTranscription();
    cancelRecording();
  };

  // Aborts any in-flight scenario-planning request (roadmap generation) and
  // invalidates its request token, so a straggling resolution/rejection can
  // never update state after this point — called both when starting a new
  // request (superseding the previous one) and when the setup modal closes
  // (abandoning it without starting a new one).
  const cancelScenarioPlanningRequest = () => {
    scenarioPlanningAbortControllerRef.current?.abort();
    scenarioPlanningAbortControllerRef.current = null;
    scenarioPlanningRequestIdRef.current += 1;
  };

  // Shared by fresh scenario creation (handleSubmitScenarioDescription) AND
  // regenerating a roadmap for an existing saved scenario that doesn't have
  // one yet (handleRegenerateRoadmapForScenario) — both populate the same
  // aiSummary/roadmapSteps/scenarioCharacters state that drives the roadmap
  // editor confirm screen in ScenarioSetup. `fallbackCharacters` lets the
  // regenerate path keep an existing scenario's characters if the AI call
  // fails or returns none, instead of always falling back to single-character.
  //
  // Race-condition guard: clicking "Start" twice in a row (e.g. navigating
  // back and retrying, or picking a different scenario) previously fired two
  // concurrent AI planning requests with no cancellation — whichever settled
  // last silently overwrote the other's data, independent of which one the
  // user actually meant to keep. Every call here first aborts any request
  // still in flight and bumps a request token; both the success and error
  // paths check that token before touching state, so a stale
  // (superseded-but-not-yet-settled) response can never win.
  const processScenarioDescriptionAndPopulate = async (
    description: string,
    fallbackCharacters: Character[] = [],
    threadId?: string
  ) => {
    cancelScenarioPlanningRequest();
    const abortController = new AbortController();
    scenarioPlanningAbortControllerRef.current = abortController;
    const requestId = scenarioPlanningRequestIdRef.current;

    setIsProcessingScenario(true);

    try {
      // Use OpenAI for scenario planning (returns JSON with summary, characters, and roadmap steps)
      const result = await processScenarioDescriptionOpenAI(description, abortController.signal, threadId);

      // A newer request has started since this one began — discard this result.
      if (requestId !== scenarioPlanningRequestIdRef.current) return;

      // Try to parse as JSON first
      let parsed: { summary: string; characters?: Array<{ name: string; role: string; description?: string }>; steps?: string[] };
      try {
        parsed = JSON.parse(result);
      } catch (parseError) {
        // If not JSON, treat as plain summary (backward compatibility)
        console.warn('Scenario description response is not JSON, treating as plain text');
        parsed = { summary: result, characters: [], steps: [] };
      }

      setAiSummary(parsed.summary);
      // Prefer the AI-generated roadmap steps from the same planning call. Fall
      // back to the sentence-split heuristic only when the model didn't return
      // usable steps (non-JSON legacy response, or an empty/missing `steps`
      // field) — the user can still edit whatever comes out of either path.
      const aiSteps = Array.isArray(parsed.steps) ? parsed.steps.map((s) => s.trim()).filter(Boolean) : [];
      setRoadmapSteps(aiSteps.length > 0 ? aiSteps : seedRoadmapStepsFromSummary(parsed.summary));

      // Extract and assign voices to characters
      if (parsed.characters && parsed.characters.length > 0) {
        const charactersWithIds = parsed.characters.map((char, idx) => ({
          id: `${generateId()}_${idx}`,
          name: char.name,
          role: char.role,
          description: char.description
        }));

        const charactersWithVoices = assignVoicesToCharacters(charactersWithIds);
        setScenarioCharacters(charactersWithVoices);
      } else {
        // No characters extracted from this call — keep the caller's fallback
        // (e.g. an existing scenario's already-saved characters) if any.
        setScenarioCharacters(fallbackCharacters);
      }
    } catch (error) {
      if (requestId !== scenarioPlanningRequestIdRef.current) return; // stale/aborted — ignore
      console.error('Error processing scenario:', error);
      setAiSummary('I understand your scenario. Ready to begin when you are!');
      setRoadmapSteps(['']);
      setScenarioCharacters(fallbackCharacters);
    } finally {
      if (requestId === scenarioPlanningRequestIdRef.current) {
        setIsProcessingScenario(false);
      }
    }
  };

  const handleSubmitScenarioDescription = async (description: string, name: string) => {
    // Scenario creation requires both Gemini (transcription) and OpenAI (planning)
    if (!hasApiKeyOrEnv('gemini') || !hasApiKeyOrEnv('openai')) {
      openApiKeyModal();
      return;
    }
    const threadId = generateId();
    setDraftScenarioId(threadId);
    await processScenarioDescriptionAndPopulate(description, [], threadId);
  };

  // Quick-starting a saved scenario that has no roadmap steps yet (e.g. every
  // scenario saved before the roadmap feature existed) used to jump straight
  // into practice, permanently skipping the roadmap editor for it. Instead,
  // proactively attempt AI roadmap generation and bring the user into the same
  // confirm/edit screen used for fresh creation, anchored to this scenario's
  // existing id so "Start Practice" from there updates it in place.
  const handleRegenerateRoadmapForScenario = async (scenario: Scenario) => {
    if (!hasApiKeyOrEnv('gemini') || !hasApiKeyOrEnv('openai')) {
      openApiKeyModal();
      return;
    }
    setRegeneratingScenario(scenario);
    setDraftScenarioId(scenario.id);
    setScenarioName(scenario.name);
    setScenarioDescription(scenario.description);
    await processScenarioDescriptionAndPopulate(scenario.description, scenario.characters ?? [], scenario.id);
  };

  const handleEditScenario = () => {
    // User wants to edit, clear summary to show form again
    setAiSummary(null);
  };

  const handleStartPractice = async (scenario: Scenario) => {
    scenarioReviewAbortControllerRef.current?.abort();
    scenarioReviewAbortControllerRef.current = null;
    scenarioReviewRequestIdRef.current += 1;

    // Revoke all audio URLs before clearing messages to prevent memory leaks
    messages.forEach(msg => {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          msg.audioUrl.forEach(url => URL.revokeObjectURL(url));
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    });

    // Reset autoplay state
    setAutoPlayMessageId(null);

    // Clear existing conversation
    clearHistory();
    setMessages([]);
    setShowScenarioSummary(false);
    setScenarioReviews([]);
    setScenarioReviewIndex(0);
    setScenarioReviewLoading(false);
    setScenarioReviewError(null);
    scenarioMessagesSnapshotRef.current = [];

    // Enhance scenario with characters
    // Use scenarioCharacters if available (new scenario), otherwise fall back to scenario.characters (existing scenario)
    const enhancedScenario: Scenario = {
      ...scenario,
      characters: scenarioCharacters.length > 0 ? scenarioCharacters : scenario.characters
    };

    // Set the scenario for both providers
    setActiveScenario(enhancedScenario);
    setScenarioMode('practice');

    // Configure Gemini service with the scenario
    setScenario(enhancedScenario);

    // Reset roadmap auto-advance tracking for the new session
    setCurrentRoadmapStepIndex(undefined);

    // Close the setup modal
    setScenarioDescription('');
    setScenarioName('');
    setAiSummary(null);
    setRoadmapSteps([]);
    setRegeneratingScenario(null);
    setDraftScenarioId(null);
  };

  const handleExitScenario = async () => {
    if (showScenarioSummary) return;

    if (messagesRef.current.length === 0) {
      setActiveScenario(null);
      setScenarioMode('none');
      setScenarioCharacters([]);
      setScenario(null);
      clearHistory();
      setMessages([]);
      setAutoPlayMessageId(null);
      setCurrentHint(null);
      setCurrentRoadmapStepIndex(undefined);
      return;
    }

    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    setLastChatAudio(null);
    setCanRetryChatAudio(false);
    setLastDescriptionAudio(null);
    setCanRetryDescriptionAudio(false);

    const snapshot = messagesRef.current;
    scenarioMessagesSnapshotRef.current = snapshot;
    setScenarioReviews([]);
    setScenarioReviewIndex(0);
    setScenarioReviewError(null);
    setScenarioReviewLoading(true);
    setShowScenarioSummary(true);

    startScenarioReview(snapshot);
  };

  const handleDismissScenarioSummary = () => {
    scenarioReviewAbortControllerRef.current?.abort();
    scenarioReviewAbortControllerRef.current = null;
    scenarioReviewRequestIdRef.current += 1;

    for (const msg of scenarioMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    scenarioMessagesSnapshotRef.current = [];

    setActiveScenario(null);
    setScenarioMode('none');
    setScenarioCharacters([]);
    setScenario(null);
    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);
    setCurrentRoadmapStepIndex(undefined);

    setShowScenarioSummary(false);
    setScenarioReviews([]);
    setScenarioReviewIndex(0);
    setScenarioReviewLoading(false);
    setScenarioReviewError(null);
    setAppState(AppState.IDLE);
  };

  const handleRestartScenarioFromSummary = () => {
    const scenarioToRestart = activeScenarioRef.current;
    if (!scenarioToRestart) {
      handleDismissScenarioSummary();
      return;
    }

    scenarioReviewAbortControllerRef.current?.abort();
    scenarioReviewAbortControllerRef.current = null;
    scenarioReviewRequestIdRef.current += 1;

    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    for (const msg of scenarioMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    scenarioMessagesSnapshotRef.current = [];

    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);
    setCurrentRoadmapStepIndex(undefined);
    setScenario(scenarioToRestart);
    setActiveScenario(scenarioToRestart);
    setScenarioMode('practice');
    setTefAdMode('none');
    setTefQuestioningMode('none');
    setShowScenarioSummary(false);
    setScenarioReviews([]);
    setScenarioReviewIndex(0);
    setScenarioReviewLoading(false);
    setScenarioReviewError(null);
    setAppState(AppState.IDLE);
  };

  // TEF Ad handlers
  const handleOpenTefAdSetup = () => {
    setTefAdMode('setup');
  };

  // Mode sheet handler — routes mode selection to the appropriate setup flow
  const handleSelectMode = (modeId: 'ad-persuasion' | 'role-play' | 'ad-questioning') => {
    setShowModeSheet(false);
    if (modeId === 'ad-persuasion') {
      handleOpenTefAdSetup();
    } else if (modeId === 'role-play') {
      handleOpenScenarioSetup();
    } else if (modeId === 'ad-questioning') {
      setTefQuestioningMode('setup');
    }
  };

  const handleCloseTefAdSetup = () => {
    setTefAdMode('none');
    setTefAdImage(null);
  };

  const handleDeleteSavedAd = async (ad: TefSavedAd) => {
    if (
      !window.confirm(
        'Delete this saved advertisement? Topic history for this ad will also be removed. This cannot be undone.'
      )
    ) {
      return;
    }
    await deleteSavedAd(ad.id);
    if (currentTefAdIdRef.current === ad.id) {
      currentTefAdIdRef.current = null;
      setPracticeGuide(null);
    }
    setRecentAdsRefreshToken((t) => t + 1);
  };

  const handleStartTefConversation = async (
    image: string,
    mimeType: string,
    confirmation: { summary: string; roleSummary: string },
    existingAdId?: string
  ) => {
    if (!hasApiKeyOrEnv('gemini')) {
      openApiKeyModal();
      return;
    }

    // Abandon any in-flight post-exercise review from a prior session (no exercise-active guard).
    invalidateTefAdReview();
    setShowTefAdSummary(false);
    setTefAdReviews([]);
    setTefAdReviewIndex(0);
    setTefAdReviewLoading(false);
    setTefAdReviewError(null);

    // Reset first-message flag at the start of every new session
    setTefAdIsFirstMessage(true);

    // Revoke existing audio URLs
    for (const msg of messages) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }

    // Clear conversation
    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);

    // Build a Scenario from the TEF Ad confirmation
    const tefScenario: Scenario = {
      id: generateId(),
      name: 'TEF Ad Persuasion',
      description: generateTefAdSystemInstruction(confirmation.summary, confirmation.roleSummary),
      aiSummary: confirmation.summary,
      createdAt: Date.now(),
      isActive: true,
      characters: [{
        id: `${generateId()}_friend`,
        name: 'Friend',
        role: 'skeptical French-speaking friend',
        voiceName: 'aoede',
      }],
    };

    // Configure Gemini service with the TEF scenario
    setScenario(tefScenario);
    setActiveScenario(tefScenario);

    // Store image
    setTefAdImage(image);

    // Reset timer state
    setTefTimedUp(false);

    // Ensure mutual exclusivity with scenario mode
    setScenarioMode('none');

    // Reset turn count for the new session
    setTefAdTurnCount(0);

    setTefAdTopicArchiveSaved(false);
    const adId = existingAdId ?? createSavedAdId();
    try {
      await upsertSavedAd({
        id: adId,
        exerciseType: 'persuasion',
        imageDataUrl: image,
        mimeType,
        confirmation,
      });
      currentTefAdIdRef.current = adId;
      await loadPracticeGuideForAd(adId);
      setRecentAdsRefreshToken((t) => t + 1);
    } catch (error) {
      console.error('Failed to save TEF ad:', error);
      currentTefAdIdRef.current = adId;
      await loadPracticeGuideForAd(adId);
    }

    setTefAdMode('practice');
  };

  const handleStartTefConversationFromSaved = async (ad: TefSavedAd) => {
    void touchSavedAdLastUsed(ad.id).catch((err) => {
      console.error('Failed to update saved ad last-used time:', err);
    });
    await handleStartTefConversation(ad.imageDataUrl, ad.mimeType, ad.confirmation, ad.id);
  };

  const handleExitTefAd = () => {
    // Guard: prevent double-trigger
    if (showTefAdSummary) return;

    // Mark processing as aborted so any in-flight processAudioMessage continuation
    // won't create a new user audio blob URL after the snapshot has been captured.
    processingAbortedRef.current = true;

    setTefAdIsFirstMessage(true);

    // Abort any in-flight processing or recording
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    // Clear retry state
    setLastChatAudio(null);
    setCanRetryChatAudio(false);
    setLastDescriptionAudio(null);
    setCanRetryDescriptionAudio(false);

    setShowLightbox(false);
    setTefTimedUp(false);

    invalidateTefAdReview();

    // Capture snapshot BEFORE clearing state — audio URLs must stay valid for review generation
    const snapshot = messagesRef.current;
    tefAdMessagesSnapshotRef.current = snapshot;

    // Show review screen and start generating review
    setTefAdReviews([]);
    setTefAdReviewIndex(0);
    setTefAdReviewError(null);
    setTefAdReviewLoading(true);
    setShowTefAdSummary(true);

    startTefAdReview(snapshot);
  };

  const handleDismissTefAdSummary = () => {
    // Invalidate any in-flight review so late responses cannot be saved.
    invalidateTefAdReview();
    invalidatePracticeGuideRequest();

    // Revoke audio URLs from snapshot (safe now that review is done)
    for (const msg of tefAdMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    tefAdMessagesSnapshotRef.current = [];

    // Clear scenario and conversation
    setActiveScenario(null);
    setScenario(null);
    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);

    // Reset all TEF Ad state
    setTefAdMode('none');
    setTefAdImage(null);
    setShowLightbox(false);
    setTefTimedUp(false);
    setTefAdTurnCount(0);
    setTefAdIsFirstMessage(true);
    setPracticeGuide(null);
    currentTefAdIdRef.current = null;
    setTefAdTopicArchiveSaved(false);

    // Reset review state
    setTefAdReviews([]);
    setTefAdReviewIndex(0);
    setTefAdReviewLoading(false);
    setTefAdReviewError(null);
    setShowTefAdSummary(false);

    // Force back to idle so landing page is clean
    setAppState(AppState.IDLE);
  };

  const handleRestartTefAdFromSummary = async () => {
    const scenarioToRestart = activeScenarioRef.current;
    if (!scenarioToRestart) {
      handleDismissTefAdSummary();
      return;
    }

    invalidateTefAdReview();

    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    for (const msg of tefAdMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    tefAdMessagesSnapshotRef.current = [];

    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);
    setScenario(scenarioToRestart);
    setActiveScenario(scenarioToRestart);
    setScenarioMode('none');
    setTefQuestioningMode('none');
    setTefAdMode('practice');
    setTefTimedUp(false);
    setTefAdTurnCount(0);
    setTefAdIsFirstMessage(true);
    resetTefTimer();

    setTefAdReviews([]);
    setTefAdReviewIndex(0);
    setTefAdReviewLoading(false);
    setTefAdReviewError(null);
    setShowTefAdSummary(false);
    setTefAdTopicArchiveSaved(false);
    const adId = currentTefAdIdRef.current;
    if (adId) await loadPracticeGuideForAd(adId);
    setAppState(AppState.IDLE);
  };

  // TEF Questioning handlers
  const handleStartTefQuestioningConversation = async (
    image: string,
    mimeType: string,
    confirmation: { summary: string; roleSummary: string },
    existingAdId?: string
  ) => {
    if (!hasApiKeyOrEnv('gemini')) {
      openApiKeyModal();
      return;
    }

    invalidateTefQuestioningReview();
    setShowTefQuestioningSummary(false);
    setTefQuestioningReviews([]);
    setTefQuestioningReviewIndex(0);
    setTefQuestioningReviewLoading(false);
    setTefQuestioningReviewError(null);

    // Reset counts and first-message flag immediately
    setTefQuestioningQuestionCount(0);
    setTefQuestioningRepeatCount(0);
    setTefQuestioningIsFirstMessage(true);
    setTefQuestioningTimedUp(false);
    setShowTefQuestioningSummary(false);

    // Revoke existing audio URLs
    for (const msg of messages) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }

    // Clear conversation
    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);

    // Build a synthetic Scenario for the questioning mode
    const questioningScenario: Scenario = {
      id: generateId(),
      name: 'TEF Ad Questioning',
      description: generateTefQuestioningSystemInstruction(confirmation.summary, confirmation.roleSummary),
      aiSummary: confirmation.summary,
      createdAt: Date.now(),
      isActive: true,
      isTefQuestioning: true,
      characters: [{
        id: `${generateId()}_agent`,
        name: 'Agent',
        role: 'customer service agent',
        voiceName: 'puck',
      }],
    };

    // Configure Gemini service with the questioning scenario
    setScenario(questioningScenario);
    setActiveScenario(questioningScenario);

    // Store image
    setTefQuestioningImage(image);

    // Ensure mutual exclusivity with other modes
    setScenarioMode('none');
    setTefAdMode('none');

    setTefQuestioningTopicArchiveSaved(false);
    const adId = existingAdId ?? createSavedAdId();
    try {
      await upsertSavedAd({
        id: adId,
        exerciseType: 'questioning',
        imageDataUrl: image,
        mimeType,
        confirmation,
      });
      currentTefAdIdRef.current = adId;
      await loadPracticeGuideForAd(adId);
      setRecentAdsRefreshToken((t) => t + 1);
    } catch (error) {
      console.error('Failed to save TEF ad:', error);
      currentTefAdIdRef.current = adId;
      await loadPracticeGuideForAd(adId);
    }

    // Enter practice mode
    setTefQuestioningMode('practice');
  };

  const handleStartTefQuestioningFromSaved = async (ad: TefSavedAd) => {
    void touchSavedAdLastUsed(ad.id).catch((err) => {
      console.error('Failed to update saved ad last-used time:', err);
    });
    await handleStartTefQuestioningConversation(ad.imageDataUrl, ad.mimeType, ad.confirmation, ad.id);
  };

  const handleExitTefQuestioning = () => {
    // Treat this as an intentional abort so processAudioMessage doesn't
    // fall through into ERROR UI on AbortError.
    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }
    setShowLightbox(false);
    invalidateTefQuestioningReview();
    setShowTefQuestioningSummary(true);
    const snapshot = messagesRef.current;
    tefQuestioningMessagesSnapshotRef.current = snapshot;
    startTefQuestioningReview(snapshot);
  };

  const handleDismissTefQuestioningSummary = () => {
    invalidateTefQuestioningReview();
    invalidatePracticeGuideRequest();

    // Abort any in-flight processing or recording
    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setShowLightbox(false);
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    // Clear scenario and conversation
    setActiveScenario(null);
    setScenario(null);
    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);

    // Reset all questioning state
    setTefQuestioningMode('none');
    setTefQuestioningImage(null);
    setTefQuestioningTimedUp(false);
    setTefQuestioningQuestionCount(0);
    setTefQuestioningRepeatCount(0);
    setTefQuestioningIsFirstMessage(true);
    setShowTefQuestioningSummary(false);

    // Revoke audio URLs from the snapshot (safe now that review is done)
    for (const msg of tefQuestioningMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    tefQuestioningMessagesSnapshotRef.current = [];

    // Reset review state
    setTefQuestioningReviews([]);
    setTefQuestioningReviewIndex(0);
    setTefQuestioningReviewLoading(false);
    setTefQuestioningReviewError(null);
    setPracticeGuide(null);
    currentTefAdIdRef.current = null;
    setTefQuestioningTopicArchiveSaved(false);

    setAppState(AppState.IDLE);
  };

  const handleRestartTefQuestioningFromSummary = async () => {
    const scenarioToRestart = activeScenarioRef.current;
    if (!scenarioToRestart) {
      handleDismissTefQuestioningSummary();
      return;
    }

    invalidateTefQuestioningReview();

    processingAbortedRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (appState === AppState.RECORDING) {
      cancelRecording();
    }

    for (const msg of tefQuestioningMessagesSnapshotRef.current) {
      if (msg.audioUrl) {
        if (Array.isArray(msg.audioUrl)) {
          for (const url of msg.audioUrl) { URL.revokeObjectURL(url); }
        } else {
          URL.revokeObjectURL(msg.audioUrl);
        }
      }
    }
    tefQuestioningMessagesSnapshotRef.current = [];

    clearHistory();
    setMessages([]);
    setAutoPlayMessageId(null);
    setCurrentHint(null);
    setScenario(scenarioToRestart);
    setActiveScenario(scenarioToRestart);
    setScenarioMode('none');
    setTefAdMode('none');
    setTefQuestioningMode('practice');
    setTefQuestioningTimedUp(false);
    setTefQuestioningQuestionCount(0);
    setTefQuestioningRepeatCount(0);
    setTefQuestioningIsFirstMessage(true);
    resetTefQuestioningTimer();

    setTefQuestioningReviews([]);
    setTefQuestioningReviewIndex(0);
    setTefQuestioningReviewLoading(false);
    setTefQuestioningReviewError(null);
    setShowTefQuestioningSummary(false);
    setTefQuestioningTopicArchiveSaved(false);
    const adId = currentTefAdIdRef.current;
    if (adId) await loadPracticeGuideForAd(adId);
    setAppState(AppState.IDLE);
  };

  // ---------------------------------------------------------------------------
  // App-shell nav rail — derives the current mode from existing mode state and
  // routes selections into the existing setup/exit handlers (no forked logic).
  // ---------------------------------------------------------------------------
  const activeMode: NavMode =
    tefAdMode !== 'none'
      ? 'tef-ad'
      : tefQuestioningMode !== 'none'
      ? 'tef-questioning'
      : scenarioMode !== 'none'
      ? 'role-play'
      : 'free-talk';

  const handleNavSelect = (mode: NavMode) => {
    if (mode === activeMode) return;

    if (mode === 'free-talk') {
      // Exit whichever mode is currently active, reusing the existing
      // exit/cleanup handlers for each mode rather than duplicating them.
      if (activeMode === 'role-play') {
        if (scenarioMode === 'setup') {
          handleCloseScenarioSetup();
        } else {
          void handleExitScenario();
        }
      } else if (activeMode === 'tef-ad') {
        if (tefAdMode === 'setup') {
          handleCloseTefAdSetup();
        } else {
          handleExitTefAd();
        }
      } else if (activeMode === 'tef-questioning') {
        if (tefQuestioningMode === 'setup') {
          setTefQuestioningMode('none');
        } else {
          handleExitTefQuestioning();
        }
      }
      return;
    }

    // Entering a new mode's setup flow is only offered from Free Talk — while
    // another mode is active/setting-up, that mode's own nav item is disabled
    // (see NavRail's disabledModes) so this path is only reached from free-talk.
    if (activeMode !== 'free-talk') return;

    if (mode === 'role-play') {
      handleOpenScenarioSetup();
    } else if (mode === 'tef-ad') {
      handleOpenTefAdSetup();
    } else if (mode === 'tef-questioning') {
      setTefQuestioningMode('setup');
    }
  };

  const navDisabledModes: NavMode[] =
    activeMode === 'free-talk'
      ? []
      : (['role-play', 'tef-ad', 'tef-questioning'] as NavMode[]).filter((m) => m !== activeMode);

  // Scenario roadmap sidebar — role-play practice only, per the wireframe's
  // explicit "no roadmap here" note on Free Talk / TEF Ad / TEF Questions screens.
  const roadmapStepsList = getScenarioSteps(activeScenario);
  const showRoadmap = scenarioMode === 'practice' && activeScenario !== null && roadmapStepsList.length > 0;

  // Status text for the landing view
  const getStatusText = () => {
    if (errorFlashVisible) {
      return <p className="text-parle-red-600 font-medium animate-pulse">{errorFlashMessage}</p>;
    }
    if (appState === AppState.ERROR) {
      const errLine = chatProcessingErrorMessage || 'Connection error. Please try again.';
      return <p className="text-parle-red-600 font-medium animate-pulse">{errLine}</p>;
    }
    if (geminiKeyMissing) {
      return <p className="text-amber-700 font-medium text-sm">Warning: No Gemini API key configured.</p>;
    }
    if (appState === AppState.PROCESSING) {
      return <p className="text-parle-navy-500 font-medium">Thinking...</p>;
    }
    if (appState === AppState.RECORDING) {
      return <p className="text-parle-red-600 font-medium">Listening... Tap to stop</p>;
    }
    if (appState === AppState.PLAYING) {
      return <p className="text-parle-blue-600 font-medium">Speaking...</p>;
    }
    if (appState === AppState.IDLE && hasStarted) {
      return <p className="text-parle-navy-300">Ready. Tap the mic to speak.</p>;
    }
    return <p className="text-parle-navy-300">Tap the mic to start your session.</p>;
  };

  const lastAssistantTurn = findLastAssistantTurn(messages);
  // Keep the Regenerate control on the latest AI turn until that turn is replaced
  // or a newer assistant reply is appended — including while the mic is recording
  // or a new reply is processing (button is disabled in those states).
  const regeneratableMessageTimestamp = lastAssistantTurn
    ? messages[lastAssistantTurn.modelEndIndex].timestamp
    : null;
  const isRegeneratingResponse =
    appState === AppState.PROCESSING && chatRetryModeRef.current === 'regenerate';
  const isRegenerateDisabled =
    appState !== AppState.IDLE || !lastChatAudio || isRegeneratingResponse;

  return (
    <div className="h-dvh flex flex-col relative overflow-hidden bg-parle-cream text-parle-navy-900">

      <TopBar
        activeMode={activeMode}
        onSelectMode={handleNavSelect}
        onOpenSettings={() => openApiKeyModal()}
        disabledModes={navDisabledModes}
        rightSlot={
          <>
            {tefAdMode === 'practice' && tefAdImage && (
              <>
                <PersuasionTimer
                  elapsed={tefElapsed}
                  isPaused={appState === AppState.PROCESSING || appState === AppState.ERROR}
                  turnCount={tefAdTurnCount}
                />
                <AdThumbnail
                  imageDataUrl={tefAdImage}
                  onOpenLightbox={() => setShowLightbox(true)}
                />
              </>
            )}
            {tefQuestioningMode === 'practice' && tefQuestioningImage && (
              <>
                <QuestioningTimer
                  remainingSeconds={300 - tefQuestioningElapsed}
                  isPaused={appState === AppState.PROCESSING || appState === AppState.ERROR}
                  questionCount={tefQuestioningQuestionCount}
                  isTimedUp={tefQuestioningTimedUp}
                />
                <AdThumbnail
                  imageDataUrl={tefQuestioningImage}
                  onOpenLightbox={() => setShowLightbox(true)}
                />
              </>
            )}
          </>
        }
      />

      {/* Content row: nav rail (left) + center column [main + footer] (middle) + roadmap sidebar
          (right, desktop) — nav rail and roadmap sidebar are both full-height siblings of the center
          column (not nested inside a row above the footer), so <main> and the footer are direct
          children of the SAME center column and share the exact same width. If either the nav rail or
          the roadmap sidebar were only next to <main> (not also spanning down past the footer), the
          footer (centering across a wider box) and <main> (centering across a narrower box) would land
          their centered max-w-2xl content at different horizontal offsets. */}
      <div className="flex-grow min-h-0 flex overflow-hidden relative">
        <NavRail
          activeMode={activeMode}
          onSelect={handleNavSelect}
          disabledModes={navDisabledModes}
          onOpenTopicHistory={() => openTopicHistory(null)}
        />

        <div className="flex-grow min-h-0 flex flex-col overflow-hidden">
            <main className="flex-grow min-h-0 overflow-y-auto flex flex-col items-center w-full z-10">
          {showRoadmap && (
            /* Mobile roadmap chip — tappable, opens the bottom sheet with the full step list */
            <div className="tablet:hidden w-full px-4 pt-3">
              <button
                type="button"
                onClick={() => setShowRoadmapDrawer(true)}
                className="w-full flex items-center justify-between gap-2 bg-parle-blue-100 border border-parle-blue-500 rounded-xl px-3 py-2 text-sm text-parle-navy-900 font-medium"
              >
                <span className="truncate">
                  Step {(currentRoadmapStepIndex ?? 0) + 1}/{roadmapStepsList.length} · {roadmapStepsList[currentRoadmapStepIndex ?? 0]?.text}
                </span>
                <span aria-hidden="true">▾</span>
              </button>
            </div>
          )}

          {!hasMessages ? (
            /* ============ LANDING VIEW ============ */
            <div className="flex-grow flex flex-col items-center justify-center gap-3 w-full max-w-2xl mx-auto px-4 pb-8 text-center">
              <div className="bg-white rounded-2xl border border-parle-navy-100 shadow-sm px-6 py-4 max-w-md">
                <p className="text-parle-navy-700">Bonjour ! Tap the mic to start speaking French.</p>
              </div>
              <div className="h-8 my-1 text-center">
                {getStatusText()}
              </div>
              <div className="pt-1 text-center text-parle-navy-300 text-xs">
                <p>Built by <a href="https://www.linkedin.com/in/uchechukwu-ozoemena/" target="_blank" rel="noopener noreferrer" className="text-parle-blue-600 hover:underline">CodeWithOz</a></p>
              </div>
            </div>
          ) : (
            /* ============ CHAT VIEW ============ */
            <div className="flex-grow flex flex-col w-full z-10 min-h-0">
              <div className="flex-grow min-h-0 w-full max-w-2xl mx-auto flex flex-col">
                <ConversationHistory
                  messages={messages}
                  onClear={handleClearHistory}
                  playbackSpeed={playbackSpeed}
                  autoPlayMessageId={autoPlayMessageId}
                  onRetryAudio={handleRetryAudioGeneration}
                  retryingMessageTimestamps={retryingMessageTimestamps}
                  showUserAudioToggle={scenarioMode === 'practice'}
                  regeneratableMessageTimestamp={regeneratableMessageTimestamp}
                  onRegenerateResponse={handleRegenerateLastResponse}
                  isRegenerating={isRegeneratingResponse}
                  regenerateDisabled={isRegenerateDisabled}
                />
                {(tefAdMode === 'practice' || tefQuestioningMode === 'practice') &&
                  practiceGuide &&
                  practiceGuide.length > 0 && (
                  <div className="flex-shrink-0 px-4 pb-2 w-full">
                    <PracticeGuidePanel topics={practiceGuide} />
                  </div>
                )}
                {/* Conversation hint - role-play scenario practice only */}
                <div className="flex-shrink-0">
                  <ConversationHint
                    hint={currentHint}
                    isVisible={isConversationHintVisible(scenarioMode, appState)}
                  />
                </div>
              </div>
            </div>
          )}
            </main>

          {/* Footer — pinned to the bottom at every breakpoint: exit/start (left) + mic orb (center) + speed
              (right). Direct sibling of <main> in the center column (not nested inside a row with the nav
              rail), so its centered max-w-2xl content lines up with the conversation's centered content —
              both narrowed equally by the nav rail and roadmap sidebar, which are full-height siblings of
              this whole center column rather than being only next to <main>. */}
          <div className="w-full z-20 flex-shrink-0 border-t border-parle-navy-100 bg-white/95 backdrop-blur-xl">
            {errorFlashVisible && (
              <div className="px-4 py-2 text-center">
                <p className="text-parle-red-600 text-xs font-medium animate-pulse">{errorFlashMessage}</p>
              </div>
            )}

            {canRetryChatAudio && appState === AppState.ERROR && (
              <div className="px-4 py-2 text-center">
                <button
                  onClick={handleRetryChatAudio}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-parle-red-500 hover:bg-parle-red-600 text-white transition-colors rounded-lg"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z" clipRule="evenodd" />
                  </svg>
                  Retry
                </button>
              </div>
            )}

            <div className="max-w-2xl mx-auto px-4 py-3 pb-6 flex items-center gap-3">
              {/* Controls on the left */}
              <div className="flex-grow min-w-0">
                <Controls
                  appState={appState}
                  playbackSpeed={playbackSpeed}
                  onSpeedChange={handleSpeedChange}
                  onCancelRecording={handleCancelRecording}
                  scenarioMode={scenarioMode}
                  activeScenario={activeScenario}
                  onOpenModeSheet={() => setShowModeSheet(true)}
                  onExitScenario={handleExitScenario}
                  tefAdMode={tefAdMode}
                  onExitTefAd={handleExitTefAd}
                  tefQuestioningMode={tefQuestioningMode}
                  onExitTefQuestioning={handleExitTefQuestioning}
                  compact
                />
              </div>

              {/* Orb-Mic — pinned in the footer at every breakpoint (never moved near the top) */}
              <div className="flex-shrink-0">
                <Orb
                  state={appState}
                  volume={volume}
                  size="small"
                  onClick={handleOrbClick}
                />
              </div>
            </div>
          </div>
        </div>

        {showRoadmap && (
          <>
            {/* Desktop — always-expanded static roadmap column */}
            <div className="hidden desktop:flex flex-col w-[280px] flex-shrink-0 border-l border-parle-navy-100 bg-white/60 px-4 py-4 overflow-y-auto">
              <h2 className="text-xs uppercase tracking-wide text-parle-navy-500 font-semibold mb-2">Scenario Roadmap</h2>
              <ScenarioRoadmap steps={roadmapStepsList} currentStepIndex={currentRoadmapStepIndex} />
            </div>

            {/* Tablet — slim edge tab that opens a right-side drawer overlay; footer/mic stays reachable underneath */}
            <button
              type="button"
              onClick={() => setShowRoadmapDrawer(true)}
              className="hidden tablet:flex desktop:hidden absolute right-0 top-1/2 -translate-y-1/2 flex-col items-center gap-1 w-6 py-3 bg-parle-blue-100 border border-parle-blue-500 border-r-0 rounded-l-lg text-[10px] text-parle-navy-900 font-medium z-20"
              aria-label="Open scenario roadmap"
            >
              <span>{(currentRoadmapStepIndex ?? 0) + 1}/{roadmapStepsList.length}</span>
              <span aria-hidden="true">▸</span>
            </button>

            {/* Guarded by showRoadmapDrawer here (not left to Drawer.Root's
                internal presence handling) so it's never mounted while closed. */}
            {showRoadmapDrawer && (
              <Drawer.Root
                open={showRoadmapDrawer}
                onOpenChange={setShowRoadmapDrawer}
                direction={typeof window !== 'undefined' && window.innerWidth >= 760 ? 'right' : 'bottom'}
              >
                <Drawer.Portal>
                  <Drawer.Overlay className="fixed inset-0 z-50 bg-parle-navy-900/30" />
                  {/*
                    Mobile (bottom sheet): pinned to the bottom, handle on top, unchanged.
                    Tablet+ (right side drawer): vertically centered near the edge tab by
                    default (top-0 + bottom-0 + my-auto + h-fit centers a content-sized box
                    within the full row height, WITHOUT using `transform` — vaul already
                    drives the slide-in/out animation via an inline `transform` on this same
                    element, so a `translate-y-1/2` centering trick would conflict/get
                    clobbered). max-h caps it so very long roadmaps still get an internal
                    scrollbar and effectively span the height, rather than overflowing the
                    viewport — same functional outcome as pinning top-to-bottom for tall
                    content, without needing to switch centering strategies via JS.
                  */}
                  <Drawer.Content
                    className="fixed z-50 bg-white border-parle-navy-100 focus:outline-none flex flex-col
                      inset-x-0 bottom-0 max-h-[80dvh] rounded-t-2xl border-t
                      tablet:flex-row tablet:inset-y-0 tablet:my-auto tablet:h-fit tablet:max-h-[90dvh] tablet:right-0 tablet:left-auto tablet:w-[280px] tablet:rounded-none tablet:rounded-l-2xl tablet:border-t-0 tablet:border-l"
                  >
                    {/* Horizontal handle on top for the bottom sheet (mobile); a vertical
                        handle on the left edge for the side drawer (tablet+) — the left
                        edge is the side facing back into the main content, so "grab and
                        pull right" to dismiss reads correctly (dragging from the top would
                        suggest a vertical gesture, which isn't how this drawer moves). */}
                    {/* The "!" (important) modifier is needed here: vaul injects its
                        own [data-vaul-handle] size rule at runtime, which otherwise
                        wins the specificity tie against a plain utility class. */}
                    <Drawer.Handle className="mx-auto mt-3 mb-1 !h-1.5 !w-12 flex-shrink-0 rounded-full bg-parle-navy-200 tablet:mx-0 tablet:my-auto tablet:ml-1.5 tablet:mr-0 tablet:!h-12 tablet:!w-1.5" />
                    <div className="flex-1 min-h-0 min-w-0 overflow-y-auto p-4 pt-2 tablet:pt-4">
                      <div className="flex items-center justify-between mb-2">
                        <Drawer.Title asChild>
                          <h2 className="text-sm uppercase tracking-wide text-parle-navy-500 font-semibold">Scenario Roadmap</h2>
                        </Drawer.Title>
                        <button
                          type="button"
                          onClick={() => setShowRoadmapDrawer(false)}
                          aria-label="Close roadmap"
                          className="text-parle-navy-400 hover:text-parle-navy-700"
                        >
                          ✕
                        </button>
                      </div>
                      <ScenarioRoadmap steps={roadmapStepsList} currentStepIndex={currentRoadmapStepIndex} />
                    </div>
                  </Drawer.Content>
                </Drawer.Portal>
              </Drawer.Root>
            )}
          </>
        )}
      </div>

      {/* TEF Ad Setup Modal */}
      <ModalPresence open={tefAdMode === 'setup'}>
        <AdPersuasionSetup
          onStartConversation={handleStartTefConversation}
          onStartFromSaved={handleStartTefConversationFromSaved}
          onTopicsForAd={openTopicsForSavedAd}
          onDeleteSavedAd={handleDeleteSavedAd}
          recentAdsRefreshToken={recentAdsRefreshToken}
          onClose={handleCloseTefAdSetup}
          geminiKeyMissing={geminiKeyMissing}
          onOpenApiKeyModal={() => openApiKeyModal()}
        />
      </ModalPresence>

      {/* TEF Questioning Setup Modal */}
      <ModalPresence open={tefQuestioningMode === 'setup'}>
        <AdQuestioningSetup
          onStartConversation={handleStartTefQuestioningConversation}
          onStartFromSaved={handleStartTefQuestioningFromSaved}
          onTopicsForAd={openTopicsForSavedAd}
          onDeleteSavedAd={handleDeleteSavedAd}
          recentAdsRefreshToken={recentAdsRefreshToken}
          onClose={() => setTefQuestioningMode('none')}
          geminiKeyMissing={geminiKeyMissing}
          onOpenApiKeyModal={() => openApiKeyModal()}
        />
      </ModalPresence>

      {/* Role-play Scenario Summary Overlay */}
      <ModalPresence open={showScenarioSummary}>
        <ScenarioReviewSummary
          scenarioName={activeScenario?.name}
          messages={scenarioMessagesSnapshotRef.current}
          reviews={scenarioReviews}
          reviewIndex={scenarioReviewIndex}
          onNavigateReview={setScenarioReviewIndex}
          isReviewLoading={scenarioReviewLoading}
          reviewError={scenarioReviewError}
          onRetryReview={() => startScenarioReview(scenarioMessagesSnapshotRef.current)}
          onRegenerateReview={() => regenerateScenarioReview(scenarioMessagesSnapshotRef.current)}
          onRestart={handleRestartScenarioFromSummary}
          onDismiss={handleDismissScenarioSummary}
        />
      </ModalPresence>

      {/* TEF Questioning Summary Overlay */}
      <ModalPresence open={showTefQuestioningSummary}>
        <TefQuestioningSummary
          messages={tefQuestioningMessagesSnapshotRef.current}
          questionCount={tefQuestioningQuestionCount}
          repeatCount={tefQuestioningRepeatCount}
          elapsedSeconds={tefQuestioningElapsed}
          adImage={tefQuestioningImage}
          onRestart={handleRestartTefQuestioningFromSummary}
          onDismiss={handleDismissTefQuestioningSummary}
          reviews={tefQuestioningReviews}
          reviewIndex={tefQuestioningReviewIndex}
          onNavigateReview={setTefQuestioningReviewIndex}
          isReviewLoading={tefQuestioningReviewLoading}
          reviewError={tefQuestioningReviewError}
          onRetryReview={() => startTefQuestioningReview(tefQuestioningMessagesSnapshotRef.current)}
          onRegenerateReview={() => regenerateTefQuestioningReview(tefQuestioningMessagesSnapshotRef.current)}
          topicArchiveSaved={tefQuestioningTopicArchiveSaved}
        />
      </ModalPresence>

      {/* TEF Ad Summary Overlay */}
      <ModalPresence open={showTefAdSummary}>
        <TefAdSummary
          elapsedSeconds={tefElapsed}
          turnCount={tefAdTurnCount}
          adImage={tefAdImage}
          reviews={tefAdReviews}
          reviewIndex={tefAdReviewIndex}
          onNavigateReview={setTefAdReviewIndex}
          isReviewLoading={tefAdReviewLoading}
          reviewError={tefAdReviewError}
          onRetryReview={() => startTefAdReview(tefAdMessagesSnapshotRef.current)}
          onRegenerateReview={() => regenerateTefAdReview(tefAdMessagesSnapshotRef.current)}
          onRestart={handleRestartTefAdFromSummary}
          onDismiss={handleDismissTefAdSummary}
          topicArchiveSaved={tefAdTopicArchiveSaved}
        />
      </ModalPresence>

      <TefTopicHistorySheet
        open={showTopicHistory}
        onClose={closeTopicHistory}
        filterAdId={topicHistoryFilterAdId}
        initialArchiveId={topicHistoryInitialArchiveId}
        onRestartSavedAd={async (ad) => {
          closeTopicHistory();
          if (ad.exerciseType === 'persuasion') {
            await handleStartTefConversationFromSaved(ad);
          } else {
            await handleStartTefQuestioningFromSaved(ad);
          }
        }}
      />

      {/* TEF Ad Time's Up Overlay */}
      <ModalPresence open={tefTimedUp && tefAdMode === 'practice' && !showTefAdSummary}>
        <div className="modal-overlay fixed inset-0 bg-parle-navy-900/40 z-50 flex items-center justify-center p-4">
          <div className="modal-panel bg-white rounded-2xl border border-parle-navy-100 max-w-sm w-full p-8 text-center">
            <div className="w-16 h-16 bg-parle-blue-100 rounded-full flex items-center justify-center mx-auto mb-4 border border-parle-blue-300">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-8 w-8 text-parle-blue-600" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z" clipRule="evenodd" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-parle-navy-900 mb-2">Time's Up!</h2>
            <p className="text-parle-navy-500 text-sm mb-6">
              Your 10-minute practice session has ended. Great work!
            </p>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => { setTefTimedUp(false); }}
                className="w-full py-3 bg-parle-navy-100 hover:bg-parle-navy-200 text-parle-navy-900 rounded-xl font-medium transition-colors"
              >
                Continue Anyway
              </button>
              <button
                onClick={() => { setTefTimedUp(false); handleExitTefAd(); }}
                className="w-full py-3 bg-parle-blue-500 hover:bg-parle-blue-600 text-white rounded-xl font-medium transition-colors"
              >
                End Session
              </button>
            </div>
          </div>
        </div>
      </ModalPresence>

      {/* Image Lightbox */}
      <ModalPresence open={showLightbox && !!(tefAdImage || tefQuestioningImage)}>
        {(tefAdImage || tefQuestioningImage) ? (
          <ImageLightbox
            imageDataUrl={(tefAdImage || tefQuestioningImage)!}
            onClose={() => setShowLightbox(false)}
          />
        ) : null}
      </ModalPresence>

      {/* Scenario Setup Modal */}
      <ModalPresence open={scenarioMode === 'setup'}>
        <ScenarioSetup
          onStartPractice={handleStartPractice}
          onOpenApiKeyModal={() => openApiKeyModal()}
          onClose={handleCloseScenarioSetup}
          isRecordingDescription={isRecordingDescription}
          isTranscribingDescription={isTranscribingDescription}
          onStartRecordingDescription={handleStartRecordingDescription}
          onStopRecordingDescription={handleStopRecordingDescription}
          onCancelRecordingDescription={handleCancelRecordingDescription}
          isProcessingScenario={isProcessingScenario}
          aiSummary={aiSummary}
          onSubmitDescription={handleSubmitScenarioDescription}
          onEditScenario={handleEditScenario}
          currentDescription={scenarioDescription}
          currentName={scenarioName}
          onDescriptionChange={setScenarioDescription}
          onNameChange={setScenarioName}
          showTranscriptOptions={showTranscriptOptions}
          rawTranscript={rawTranscript}
          cleanedTranscript={cleanedTranscript}
          onSelectTranscript={handleSelectTranscript}
          onDismissTranscriptOptions={handleDismissTranscriptOptions}
          canRetryDescriptionAudio={canRetryDescriptionAudio}
          onRetryDescriptionAudio={handleRetryDescriptionAudio}
          geminiKeyMissing={apiKeyCheckDone && !hasApiKeyOrEnv('gemini')}
          openaiKeyMissing={apiKeyCheckDone && !hasApiKeyOrEnv('openai')}
          characters={scenarioCharacters}
          roadmapSteps={roadmapSteps}
          onRoadmapStepsChange={setRoadmapSteps}
          onRegenerateRoadmap={handleRegenerateRoadmapForScenario}
          regeneratingScenario={regeneratingScenario}
          draftScenarioId={draftScenarioId}
        />
      </ModalPresence>

      {/* API Key Setup Modal */}
      <ModalPresence open={showApiKeyModal}>
        <ApiKeySetup
          onClose={handleApiKeyModalClose}
          onSave={handleApiKeySave}
          onImported={() => setRecentAdsRefreshToken((token) => token + 1)}
          initialError={apiKeyModalError}
        />
      </ModalPresence>

      {/* Practice Mode Sheet */}
      <PracticeModeSheet
        open={showModeSheet}
        onOpenChange={setShowModeSheet}
        onSelectMode={handleSelectMode}
        onOpenTopicHistory={() => {
          setShowModeSheet(false);
          openTopicHistory(null);
        }}
      />
    </div>
  );
};

export default App;
