# Code Review Guidelines for AI Agents

This document describes intentional implementation patterns in the Parle codebase that may appear unusual or incorrect at first glance, but are deliberate design decisions. Code review agents should NOT flag these as bugs.

---

## TTS Failure Handling: History Updates Before Audio Generation

**Location:** `services/geminiService.ts` - `sendVoiceMessage()` function

### Pattern
Conversation history is updated **BEFORE** TTS audio generation in single-character and free-conversation code paths:

```typescript
// Update history BEFORE TTS
addToHistory("user", userText);
addToHistory("assistant", modelText);
syncedMessageCount += 2;

// Then generate TTS (wrapped in try/catch)
let audioUrl = '';
try {
  audioUrl = await abortablePromise(generateCharacterSpeech(...));
} catch (ttsError) {
  console.error('TTS generation failed:', ttsError);
  // Return empty audioUrl - UI shows "Audio unavailable" with retry
}
```

### Why This Is Intentional

**The app is designed to display message text even when TTS fails.** This enables users to:
1. See what the AI said even if audio generation fails
2. Read the text response while audio is unavailable
3. Use the UI's retry button to regenerate TTS without losing the message
4. Maintain conversation context and history continuity

### Expected Behavior
- ✅ **TTS succeeds**: Message displays with audio, history updated
- ✅ **TTS fails**: Message displays without audio (shows "Audio unavailable" warning), history updated, retry button available
- ❌ **If history was updated AFTER TTS**: Message would be lost entirely on TTS failure, breaking UX

### Multi-Character Path
The multi-character path uses a different pattern with `Promise.allSettled()` but achieves the same graceful degradation:
- Generates TTS for all characters in parallel
- Marks failed generations with `audioGenerationFailed: true`
- Still displays all text and updates history
- Returns partial audio results rather than failing completely

### Rate Limiting Consideration
Users are rate-limited by TTS request count, not by conversation history size. By updating history before TTS, we ensure:
- Users can retry failed TTS without re-running the LLM (which would consume more tokens)
- Conversation context is preserved for subsequent messages
- Failed TTS doesn't break the conversation flow

### Diagnosing TTS Failures
`handleTts` logs each failure as one JSON line (`event: "tts_failed"`) to Workers Logs and returns the same cause as `detail: { ref, status, reason }`. `describeSpeechError()` turns it into `audioErrorDetail`, shown under "Audio unavailable", so a phone screenshot carries the `ref` to search for in the logs. API keys and the spoken text are redacted by `worker/ttsFailure.ts`; keep it that way. A provider timeout must not use the message "request was aborted": `isAbortLikeError` would treat it as a user cancel.

### Related Files
- `services/geminiService.ts` - Lines ~590-640 (single-character and free-conversation paths)
- `types.ts` - Line 29 (`audioGenerationFailed?: boolean` field)
- UI components expect this pattern and handle missing audio gracefully

---

## Successive Character Message Merging

**Location:** `services/geminiService.ts` - Multi-character response processing

### Pattern
Character responses are merged when the same character appears successively:

```typescript
const mergedCharacterResponses = characterResponses.reduce((acc, current) => {
  if (acc.length === 0) return [current];

  const lastResponse = acc[acc.length - 1];
  if (lastResponse.characterId === current.characterId) {
    // Merge successive messages from same character
    lastResponse.french = `${lastResponse.french} ${current.french}`;
    lastResponse.english = `${lastResponse.english} ${current.english}`;
    return acc;
  }

  return [...acc, current];
}, []);
```

### Why This Is Intentional

**Users are rate-limited by TTS request count.** Merging successive messages ensures:
- Only ONE TTS request per character per turn (not multiple)
- Reduced API calls and faster response times
- Same audio playback result (messages would play back-to-back anyway)

### What's Allowed vs. Not Allowed

✅ **ALLOWED** - Character speaks, another character responds, first character speaks again:
```
- Character 1 (Baker): "Bonjour!"
- Character 2 (Cashier): "Bonjour!"
- Character 1 (Baker): "Que désirez-vous?"
```
→ 3 separate messages, 3 TTS requests (non-successive)

❌ **MERGED** - Same character speaks multiple times in a row:
```
- Character 1 (Baker): "Bonjour!"
- Character 1 (Baker): "Que désirez-vous?"
```
→ Merged into 1 message: "Bonjour! Que désirez-vous?" → 1 TTS request

### LLM Instruction
The system prompt explicitly instructs the LLM to avoid creating successive messages from the same character (see `scenarioService.ts` guideline #7), but the defensive merge code ensures it happens regardless of LLM compliance.

---

## iOS Auto-Play: Pooled, Pre-Unlocked `<audio>` Elements

**Location:** `utils/unlockedAudioPool.ts`, `components/ConversationHistory.tsx`, `App.tsx`

### Pattern
iOS grants audible playback **per element**: script may only play an `<audio>` element on which `play()` already ran inside a user gesture. The reply arrives seconds after the tap, so a freshly rendered `<audio>` is refused. Therefore:

1. `unlockAudioPlayback()` runs synchronously (before any `await`) in the tap handlers that lead to a reply: orb, Retry, Regenerate, and audio retry. It fills a small pool with elements unlocked by a silent, **unmuted** clip.
2. `MessageItem` claims an element from that pool and appends it to a host `<div>`, instead of rendering `<audio>` in JSX.
3. Auto-play calls `play()` immediately, without waiting for `canplay`/`loadeddata`, which iOS may not fire before `play()`.

Do **not** replace the host `<div>` with a JSX `<audio>`, mute the silent clip, or unlock a single throwaway element or `AudioContext`: each breaks auto-play on iOS while still working on desktop. Any new action that leads to auto-played speech must call `unlockAudioPlayback()` first in its click handler.

### Testing
Chromium with `--autoplay-policy=user-gesture-required` enforces a similar per-element rule. `__tests__/iosAutoplay.test.tsx` simulates it in jsdom.

---

## Voice Name Case Sensitivity

**Location:** `services/voiceService.ts` - Voice assignment functions

### Pattern
Voice names are stored with capital letters in the catalog but converted to lowercase when passed to the API:

```typescript
export const GEMINI_VOICES: VoiceProfile[] = [
  { name: "Aoede", description: "...", gender: "female", ... },
  // ... (names are capitalized)
];

export const assignVoiceToCharacter = (...): string => {
  // Returns lowercase for API compatibility
  return suitableVoices[0].name.toLowerCase();
};
```

### Why This Is Intentional

**The Gemini TTS API requires lowercase voice names.** The pattern ensures:
- Human-readable names in code ("Aoede")
- API-compatible names when calling TTS ("aoede")
- Single source of truth for voice metadata

### Error Prevention
Using capitalized names like "Aoede" directly results in API error:
```
Voice name Aoede is not supported. Allowed voice names are: aoede, kore, leda, ...
```

---

## JSON Response Format for All Scenarios

**Location:** `services/geminiService.ts` - `createChatSession()`

### Pattern
Both single-character AND multi-character scenarios use JSON response format:

```typescript
const isScenarioMode = activeScenario !== null;

chatSession = ai.chats.create({
  model: 'gemini-2.5-flash-lite',
  config: {
    systemInstruction: systemInstruction,
    ...(isScenarioMode && {
      responseMimeType: 'application/json'
    })
  },
  ...
});
```

### Why This Is Intentional

**Structured responses enable precise French/English separation for TTS control:**
- LLM returns `{ "french": "...", "english": "...", "hint": "..." }`
- TTS only uses the French text
- UI displays both French and English
- Prevents LLM from mixing languages in unpredictable ways

### Alternative Approach (Rejected)
Previously, single-character scenarios used free-form text with inline translations. This was changed because:
- Unreliable separation of French and English
- TTS would read both languages aloud
- Harder to parse and display separately

---

## Abort / Cancellation Strategy for Audio Requests

### Why this exists
Audio flows can have races: a user may cancel, close/reopen a modal, or start a new 'turn' while a previous Gemini request is still in-flight. If the stale request resolves after the user moved on, it can incorrectly update UI state (wrong transcript/messages/spinners) or throw JSON parsing errors.

This section is a developer-facing rule to prevent that entire class of bug.

### Required strategy (use for every future audio request)
1. Create a new `AbortController` per 'turn/request' and store it in a ref that cancellation/timeout handlers can reach.
2. Pass the per-request `signal` into the Gemini SDK on *every* relevant SDK call. Worker Gemini calls use `ai.interactions.create(params, { signal })` (second-argument `RequestOptions`, not a body field). The browser passes the same signal through `bffFetch` / `fetch`.
   - Do not rely on `Promise.race` / wrapper rejection alone. The Gemini SDK must receive the signal so it can stop internally and reject with `AbortError`.
3. Invalidate/discard stale responses:
   - Track a request token (e.g. `requestIdRef.current` captured into `currentRequestId`) and check it before any state updates.
   - If a newer request started (token changed) or the relevant UI is no longer open, return early and do not mutate UI state.
4. Preserve JSON enforcement on the same Interactions request:
   - Keep `response_format: [{ type: 'text', mime_type: 'application/json', schema }]` on `interactions.create` (array form from the Interactions migrate docs, not a single object).
   - This is the Interactions equivalent of `generateContent`'s `responseMimeType` + `responseSchema`. A single object is accepted by the SDK types but is not enforced by `gemini-2.5-flash-lite`, which then wraps JSON in markdown fences.
   - This avoids the SDK returning plain text (which breaks downstream JSON parsing/validation).
5. Handle `AbortError` according to *why* the request was aborted:
   - **`processingAbortedRef` (exercise exit, TEF timer, leaving summary):** suppress ERROR UI — treat as intentional and return silently from `processAudioMessage` / related flows.
   - **User orb cancel during processing:** `handleAbortProcessing` is a no-op if `abortControllerRef` is null (nothing in flight). Otherwise set `pipelineFailureKindRef` to `'user_cancel'`, then `abort()` on the user `AbortController` — surface ERROR + retry + a clear message (same retry path as network failures). `lastChatAudio` remains for Retry.
   - **Pipeline deadline (`PIPELINE_MAX_MS`, 90s wall-clock for transcribe + chat + TTS):** set `pipelineFailureKindRef` to `'timeout'` before aborting a second controller; combine **user** + **deadline** signals with `combineAbortSignals` (or `AbortSignal.any`) and pass that composite signal to `sendVoiceMessage`. Clear the deadline `setTimeout` in `finally`.

### Main mic pipeline (`sendVoiceMessage`)
- One composite `AbortSignal` covers the whole turn: user cancel **or** `PIPELINE_MAX_MS` (exported from `services/geminiService.ts`).
- `sendVoiceMessage` forwards that signal on `/api/transcribe`, `/api/chat`, and `/api/tts`; the Worker passes it into `geminiCreateInteraction` → `interactions.create(..., { signal })`. No parallel `Promise.race` wrappers around those SDK calls.
- In `App.tsx`, **`isAbortLikeError`** classifies aborted requests: the SDK may throw `APIUserAbortError`, plain `Error` with `name === 'AbortError'`, or **`Error` with default `name` and a message containing `signal is aborted`** (from the GenAI client). Do not rely on `instanceof DOMException` alone. Timeout user copy is **“Connection timed out”** (no seconds in the string).
- If the model returns an invalid **multi-character** shape (missing `characters` / `modelText`, or array length mismatch), `App.tsx` sets ERROR and **`canRetryChatAudio(true)`** so the user can Retry with the same `lastChatAudio` (same as network/cancel failures).

### Example: scenario description recording (abort + stale discard)
In the scenario description 'describe by voice' flow:
- Each transcription attempt creates a fresh `AbortController` (`scenarioDescriptionAbortControllerRef`) and increments a request token (`scenarioDescriptionRequestIdRef`).
- The in-flight call passes `abortController.signal` into `transcribeAndCleanupAudio(...)`.
- After awaiting, results are discarded if `currentRequestId !== scenarioDescriptionRequestIdRef.current` or if the modal is closed (`scenarioSetupOpenRef`).
- In `catch`, `AbortError` is ignored, and only non-abort failures show errors / enable retry.
- In `finally`, the transcription spinner is only cleared when the request token still matches (so stale requests can’t affect UI after close+reopen).

This is the same overall strategy used for the main mic audio flow: per-turn `AbortController`, request-token guarded state updates, and selective `AbortError` handling (suppress only when `processingAbortedRef` indicates an intentional exit).

### Related files
- `App.tsx` (main mic + scenario description cancellation/discard logic)
- `utils/combineAbortSignals.ts` (composite signal for user + deadline)
- `utils/isAbortLikeError.ts` (abort detection for `processAudioMessage` catch)
- `services/geminiService.ts` (`transcribeAndCleanupAudio`, `sendVoiceMessage` per-request `fetch` signal, `PIPELINE_MAX_MS`, and JSON enforcement via Worker `response_format`)
- `worker/gemini.ts` (`geminiCreateInteraction` — `interactions.create(params, { signal })`)
- `services/tefReviewService.ts` (`generateTefReview` — passes `signal` to `fetch`; returns `null` on `AbortError`)
- `__tests__/scenarioDescriptionRecordingAbortDiscard.test.tsx` / `__tests__/transcribeAndCleanupAudioAbortSignal.test.ts` (abort + discard + config preservation)

---

## Chat multi-turn: `previous_interaction_id` with audio-history fallback

**Location:** `worker/routes/ai.ts` `handleChat`; `services/geminiService.ts` `sendVoiceMessage`

### Pattern
Chat uses the Interactions API with `store: true`. After a successful turn the Worker returns `interactionId`. The client keeps two in-memory cursors:

- `nextTurnInteractionId` — last successful interaction; sent as `previousInteractionId` on a new user turn
- `regenerateFromInteractionId` — the id **before** the last user+model pair; sent when regenerating the last assistant reply (do not chain on `nextTurnInteractionId`, which already contains the reply to replace)

Happy-path follow-up turns send **only the current user audio** plus `previousInteractionId`. Google already has prior recordings. Browser `blob:` URLs stay on `Message.audioUrl` for playback, TEF/scenario reviews, and fallback — they are not re-uploaded while the id is valid.

If the id is missing, expired, or Gemini returns `INTERACTION_NOT_FOUND`, the client rebuilds history with original user audio (`historyTurnsFromMessages`) and retries without `previousInteractionId`. Transcribe, TTS, image confirm, and reviews stay `store: false` (one-shot).

`resetSession` / `setScenario` clear both cursors. `resetSessionWithUserAudioHistory` does **not** (regenerate restore must keep `regenerateFromInteractionId`).

### Related Files
- `worker/routes/ai.ts` — `handleChat` (`store: true`, `previous_interaction_id`, history steps fallback)
- `services/geminiService.ts` — cursors, happy-path skip of blob re-fetch, `INTERACTION_NOT_FOUND` retry
- `App.tsx` — `sendVoiceMessage(..., { regenerate: true })`

---

## Deferred Audio URL Revocation for TEF Post-Exercise Review

**Location:** `App.tsx` — `handleExitTefAd`, `handleExitTefQuestioning`, `handleDismissTefAdSummary`, `handleDismissTefQuestioningSummary`

### Pattern

For TEF Ad and TEF Questioning sessions, `URL.revokeObjectURL` is **not** called in the exit handlers. Revocation is deferred to the dismiss handlers — after the summary screen closes and the user is done with the review.

```typescript
// handleExitTefAd — NO revocation here
const snapshot = messagesRef.current;
tefAdMessagesSnapshotRef.current = snapshot;
startTefAdReview(snapshot);       // review service will fetch audio from blob URLs

// handleDismissTefAdSummary — revocation happens here, after review is done
for (const msg of tefAdMessagesSnapshotRef.current) {
  if (msg.audioUrl) {
    // ...
    URL.revokeObjectURL(url);     // safe: review service is no longer fetching
  }
}
tefAdMessagesSnapshotRef.current = [];
```

The same pattern applies to TEF Questioning: `handleExitTefQuestioning` captures the snapshot and calls `startTefQuestioningReview`; `handleDismissTefQuestioningSummary` does the revocation.

Restart handlers (`handleRestartTefAdFromSummary`, `handleRestartTefQuestioningFromSummary`) also revoke URLs before re-launching the session. This is safe: the user only reaches the restart button from the summary screen, so the review service has already finished fetching when restart is triggered.

### Why This Is Intentional

`generateTefReview` in `services/tefReviewService.ts` fetches user audio from blob URLs to send to the Gemini evaluator as inline audio data. If exit handlers revoked the URLs immediately (as other scenario exit handlers do), the fetch inside `generateTefReview` would fail with a network error and the review would only have transcripts, degrading evaluation quality.

### What "snapshot refs" are for

`tefAdMessagesSnapshotRef` and `tefQuestioningMessagesSnapshotRef` capture the message array at exit time so that:
1. The review service has a stable reference to the messages (including blob URLs) that persists even after React state is cleared.
2. The dismiss or restart handler can find the URLs to revoke them after the review is complete.

Do **not** clear these refs or revoke URLs in the exit handlers. Do **not** "clean up" the exit handlers by adding `URL.revokeObjectURL` calls there — this will silently break review audio.

### Related Files

- `App.tsx` — `handleExitTefAd`, `handleExitTefQuestioning` (exit: capture snapshot, no revocation); `handleDismissTefAdSummary`, `handleDismissTefQuestioningSummary` (dismiss: revoke + clear snapshot); `handleRestartTefAdFromSummary`, `handleRestartTefQuestioningFromSummary` (restart from summary: revoke + clear snapshot + re-launch session)
- `services/tefReviewService.ts` — `generateTefReview` — fetches blob URLs via `fetchAudioAsInlineData`

---

## TEF Post-Exercise Review: `generateTefReview` Returns `null` on Abort

**Location:** `services/tefReviewService.ts` — `generateTefReview()`

### Pattern

`generateTefReview` has return type `Promise<TefReview | null>`. It returns `null` when the request is aborted (via `AbortSignal`) rather than throwing. All callers must check for `null` and treat it as a graceful cancellation — not as an error.

```typescript
// tefReviewService.ts
if (err instanceof DOMException && err.name === 'AbortError') return null;
if (err instanceof Error && err.name === 'AbortError') return null;

// App.tsx callers
generateTefReview({ ... })
  .then((r) => {
    if (r) {              // null check is required — null means aborted
      setReviews([r]);
    }
  })
```

### Why This Is Intentional

This follows the same abort-suppression convention used throughout the codebase (see "Abort / Cancellation Strategy for Audio Requests" above). Returning `null` rather than throwing keeps callers free of AbortError-specific catch logic. The review loading state is cleared in `finally`, so the UI returns cleanly to its idle state.

Do **not** change `null` returns to throws. Do **not** flag the `if (r)` null-checks in callers as unnecessary — they guard against the abort case.

### Related Files

- `services/tefReviewService.ts` — `generateTefReview` return type and AbortError handling
- `App.tsx` — `startTefAdReview`, `regenerateTefAdReview`, `startTefQuestioningReview`, `regenerateTefQuestioningReview` callers

---

## TEF Post-Exercise Review: Evaluation Scope — User French Only

**Location:** `services/tefReviewService.ts` — `generateTefReview()` prompt construction

### Pattern

The review prompt explicitly scopes all evaluation to the **user's French**. Agent/model turns are provided as plain-text context (`[Agent said: ...]`) and are never passed as audio or scored.

```typescript
// Prompt preamble injected before the transcript:
preamble += `
EVALUATION SCOPE — IMPORTANT:
Evaluate only the user's French. The [Agent said: ...] lines in the transcript are
provided for context only, not for grading. Do not assess the agent, do not grade
the agent's French, and do not criticize the agent's performance.`;

// Agent turns → context-only text; user turns → inline audio blob (primary) or transcript fallback
parts.push({ text: `[Agent said: ${agentText}]` });                                    // context, not scored
parts.push({ inlineData: { data: audioData.base64, mimeType: audioData.mimeType } });  // user, scored
```

### Why This Is Intentional

The TEF review service exists to give the **user** actionable feedback on their spoken French. The AI agent is an exam-simulation tool, not a learner. Evaluating agent lines would dilute the feedback and confuse CEFR scoring.

Concretely:
- Agent audio is never fetched or forwarded to the review model
- The `[Agent said: ...]` prefix signals to the evaluator that these lines are context, not performance to grade
- All `criteriaEvaluation`, CEFR level, and `wentWell` fields refer exclusively to what the user said

Do **not** remove the `[Agent said: ...]` prefix or pass agent audio to the review model — it would cause the evaluator to mix agent and user performance in its feedback.

### Related Files

- `services/tefReviewService.ts` — `generateTefReview` prompt construction (EVALUATION SCOPE block and message loop)

---

## Missing AI Credentials Handling

**Location:** `App.tsx` handlers, `components/ScenarioSetup.tsx`, `components/AdPersuasionSetup.tsx`

### Principle
When AI functionality requires API credentials, the app handles missing credentials in two complementary ways:

1. **Warning banners**: Setup forms (ScenarioSetup, AdPersuasionSetup) display a yellow warning banner when required API keys are not configured. This gives users a passive, non-blocking notification about what's needed.

2. **Modal trigger on action**: When users attempt an action that depends on AI credentials (clicking record, uploading an image, starting a conversation), the app intercepts the action, opens the API key configuration modal, and returns early without performing the action. Once the user configures their keys, the action can proceed normally.

### When Adding New AI-Dependent Features

Any new feature that depends on AI API credentials MUST implement both of these patterns:

1. **Add a warning banner** in the relevant setup/configuration UI when the required key(s) are missing. Use the yellow warning style (`bg-yellow-900/30 border border-yellow-600/50`) consistent with existing banners.

2. **Gate user actions** that trigger AI calls with a credential check at the top of the handler:
   ```typescript
   if (!hasApiKeyOrEnv('provider')) {
     setShowApiKeyModal(true);
     return;
   }
   ```

### Which Keys Each Feature Requires

| Feature | Gemini | OpenAI | Why |
|---------|--------|--------|-----|
| Free conversation (main mic) | Required | — | Gemini handles transcription + conversation |
| Scenario creation (describe) | Required | Required | Gemini for transcription, OpenAI for scenario planning |
| Scenario practice (mic) | Required | — | Gemini handles conversation |
| Ad Persuasion (TEF Ad) | Required | — | Gemini for image analysis + conversation |
| Ad Questioning (TEF Questioning) | Required | — | Gemini for image analysis + conversation |

### Related Files
- `services/apiKeyService.ts` — `hasApiKeyOrEnv()` function for checking key availability
- `components/ApiKeySetup.tsx` — Modal component for entering API keys
- `App.tsx` — Handler functions with credential gates (`handleStartRecording`, `handleStartRecordingDescription`, `handleOpenTefAdSetup`, etc.)

---

## Phase-Based Per-Turn Context Injection (TEF Ad Persuasion Mode)

**Location:** `services/geminiService.ts` - `sendVoiceMessage()`, `App.tsx`

### Pattern

The TEF Ad Persuasion mode injects coaching context into each turn based on a simple turn counter (`tefAdTurnCount`). The LLM is **not** responsible for sequencing objections or declaring conviction — the session ends when the 10-minute timer expires.

```typescript
// App.tsx: inject phase-appropriate coaching text alongside the user's audio
let phaseContextText: string | undefined;
if (tefAdMode === 'practice' && !tefAdIsFirstMessage) {
  if (tefAdTurnCount <= 3) {
    phaseContextText = '[Per-turn context: Encourage the user to introduce and present the advertisement clearly...]';
  } else if (tefAdTurnCount >= 8) {
    phaseContextText = '[Per-turn context: Push back with counter-arguments...]';
  } else {
    phaseContextText = '[Per-turn context: Ask for concrete examples if only bare assertions are given...]';
  }
}

const response = await sendVoiceMessage(audioBase64, mimeType, signal, phaseContextText);
```

```typescript
// geminiService.ts: contextText is prepended as a text part before the audio part
const messageParts = [];
if (contextText) {
  messageParts.push({ text: contextText });
}
messageParts.push({ inlineData: { data: audioBase64, mimeType: mimeType } });
```

Three phases guide the AI's behaviour:
- **Early (turns 1–3):** encourage clear ad presentation
- **Mid (turns 4–7):** prompt concrete examples
- **Late (turns 8+):** introduce counter-arguments and nuance

The AI never expresses being "convinced". The session ends when the 10-minute timer fires.

### Why This Is Intentional

**Phase-based coaching produces more realistic exam practice** than a mechanical round-counter:

1. **Natural pacing**: The AI adapts its pressure to where the student is in the session rather than cycling through a fixed script.
2. **No artificial endings**: The LLM does not decide when to stop — the timer does. This matches the real TEF exam structure.
3. **Simpler state**: A single `tefAdTurnCount` integer replaces a multi-field state machine, making the flow easier to follow and test.

### Why There Is a Text Part Alongside Audio

The `phaseContextText` parameter to `sendVoiceMessage` adds a `{ text: ... }` part to the message before the audio blob. This is the intentional mechanism for injecting per-turn coaching instructions. Do **not** remove it — without it the AI has no phase signal.

### First-Message Skip in Persuasion Mode

The first user turn is always a greeting (e.g., "Bonjour"). It must **not** receive phase context injection and must **not** increment `tefAdTurnCount`. The app tracks this with `tefAdIsFirstMessage`:

```typescript
// App.tsx: skip context injection on the first turn
if (tefAdMode === 'practice' && !tefAdIsFirstMessage) {
  // inject phaseContextText based on tefAdTurnCount
}

// After the response:
if (tefAdIsFirstMessage) {
  setTefAdIsFirstMessage(false); // greeting done, counter stays at 0
} else {
  setTefAdTurnCount(c => c + 1); // advance phase counter
}
```

Do **not** flag the missing counter increment on the first turn as a bug — it is intentional. Phase counting should start from the first real persuasion exchange, not the greeting.

### Post-Exercise Review: TEF Criteria Evaluation

After the session ends, `generateTefReview` evaluates the conversation. The `TefReview` object always carries `topicSuggestions: TefTopicSuggestion[]` — at least 5 structured topic entries the learner could have raised, each with a `topic` label and at least 2 bilingual `examples`, shown in `TefReviewPanel` for both exercise types. For persuasion sessions it also carries `criteriaEvaluation: TefCriterionEvaluation[]`, which scores the user against the 5 official TEF criteria and is displayed in `TefAdSummary`.

**TEF reviews do not include per-utterance language-feedback lists.** Role-play still uses `standardizationItems` / `StandardizationFeedbackSection` ("More Standard French"). TEF summaries omit that section — and they also do not restore Mistakes or Vocabulary Suggestions. Persuasion still uniquely carries `criteriaEvaluation`; questioning does not.

```typescript
// types.ts
export interface TefCriterionEvaluation {
  criterion: string;
  met: boolean;
  evidence: string;
}

export interface TefTopicSuggestionExample {
  french: string;
  english: string;
}

export interface TefTopicSuggestion {
  topic: string;
  examples: TefTopicSuggestionExample[]; // at least 2 bilingual examples per topic
}

// TefReview (shared fields — both exercise types)
topicSuggestions: TefTopicSuggestion[];  // required; ≥5 entries, each with a topic label and ≥2 bilingual examples

// TefReview (persuasion-specific)
criteriaEvaluation?: TefCriterionEvaluation[];
```

Do **not** confuse this with the old "direction/round/isConvinced" state — that mechanism no longer exists.

### Related Files

- `types.ts` — `TefCriterionEvaluation` interface; `criteriaEvaluation` field on `TefReview`
- `services/geminiService.ts` — `sendVoiceMessage()` (accepts `contextText?`)
- `services/scenarioService.ts` — `generateTefAdSystemInstruction()` (timer-based system prompt, no round-counting)
- `services/tefReviewService.ts` — both exercise types omit per-utterance language-feedback lists; persuasion also requires `criteriaEvaluation`
- `components/PersuasionTimer.tsx` — Shows "Turn N" driven by `tefAdTurnCount`
- `components/TefAdSummary.tsx` — Criteria scorecard from `criteriaEvaluation`; no "More Standard French" section
- `components/TefQuestioningSummary.tsx` — no "More Standard French" section
- `components/TefReviewPanel.tsx` — CEFR, What Went Well, and topic suggestions (no mistakes / vocabulary / standard-rewrite lists)
- `components/StandardizationFeedbackSection.tsx` — original/standard rewrite list for role-play reviews only
- `App.tsx` — `tefAdTurnCount`, `tefAdIsFirstMessage` state; phase context injection per turn

---

## TEF Ad Questioning Mode: Schema Selection, `isRepeat` Flag, and `conceptLabels`

**Location:** `services/geminiService.ts` - `TefQuestioningSchema`, `createChatSession()`, `sendVoiceMessage()`; `types.ts`; `App.tsx`; `components/TefQuestioningSummary.tsx`

### Pattern

TEF Ad Questioning is a third synthetic-scenario practice mode (alongside Role Play and Ad Persuasion). It sets `isTefQuestioning: true` on the `Scenario` object. This flag drives two distinct behaviors in `geminiService.ts`:

**1. Schema selection in `createChatSession()`**

```typescript
// isTefQuestioning selects the extended schema at session creation time
const schemaToUse = activeScenario.isTefQuestioning
  ? TefQuestioningSchema
  : SingleCharacterSchema;
```

`TefQuestioningSchema` is a superset of `SingleCharacterSchema` — it adds two fields:

```typescript
isRepeat: z.boolean().optional()
  .describe("true if the user asked a question that was already answered"),
conceptLabels: z.array(z.string())
  .describe("Array of 2-4 word topic labels in English for the question asked (e.g. ['pricing', 'opening hours']). Always include this field — use an empty array if no topic applies.")
```

`isRepeat` is optional (AI may omit it on non-repeat turns). `conceptLabels` is **required** — Gemini's structured output always emits it because it is not marked optional, ensuring the post-exercise review can always group questions by concept.

Do **not** flag the two-schema branch as unnecessary complexity or suggest collapsing it into one schema. The schemas must remain separate so that `isRepeat` and `conceptLabels` are never present in the standard single-character path and never absent in the questioning path.

**2. `isRepeat` and `conceptLabels` propagation in `sendVoiceMessage()`**

After validating the JSON response, both fields are extracted and forwarded on the `VoiceResponse` object using the same conditional guard:

```typescript
const isRepeat = activeScenario.isTefQuestioning && 'isRepeat' in validated
  ? (validated as { isRepeat?: boolean }).isRepeat
  : undefined;
const conceptLabels = activeScenario.isTefQuestioning && 'conceptLabels' in validated
  ? (validated as { conceptLabels?: string[] }).conceptLabels
  : undefined;
```

`App.tsx` reads `response.isRepeat` to increment a `tefQuestioningRepeatCount` and reads `response.conceptLabels` to store topic labels on user `Message` objects for the post-exercise summary. Do **not** flag either field on `VoiceResponse` as dead code — both are consumed downstream.

### No Per-Turn Context Injection for Questioning Mode

Unlike Ad Persuasion (which injects objection direction and round number on every turn), TEF Ad Questioning does **not** inject any per-turn context into `sendVoiceMessage`. The AI customer service agent's system prompt is self-sufficient — it needs no external sequencing signal. Adding context injection to the questioning path would be incorrect.

### First-Message Skip in Questioning Mode

Like persuasion mode, questioning mode tracks a `tefQuestioningIsFirstMessage` boolean. The first user turn (a greeting) does not increment `tefQuestioningQuestionCount`, and neither `isRepeat` nor `conceptLabels` are stored on the first message. This is intentional — only genuine questions should count toward the score and appear in the concept summary shown in `TefQuestioningSummary`.

```typescript
// In App.tsx — both isRepeat and conceptLabels are gated on the same first-message skip
...(tefQuestioningMode === 'practice' && !tefQuestioningIsFirstMessage && {
  isRepeat: response.isRepeat,
  conceptLabels: response.conceptLabels,
}),
```

```typescript
if (tefQuestioningIsFirstMessage) {
  setTefQuestioningIsFirstMessage(false); // greeting done, no count
} else {
  setTefQuestioningQuestionCount(c => c + 1);
  if (response.isRepeat === true) setTefQuestioningRepeatCount(r => r + 1);
}
```

### `groupRepeatedConcepts` Export

`components/TefQuestioningSummary.tsx` exports a named function `groupRepeatedConcepts(messages: Message[])` that is used internally by `TefQuestioningSummary` to build the "Repeated Concepts" section of the post-exercise review. It is an exported function (not a private helper) to make it independently testable. Do **not** flag the export as unnecessary or suggest inlining it into the component.

### Simulation Context: Caller Already On Call; Tiered Answer Strategy

The `generateTefQuestioningSystemInstruction` prompt contains an explicit `SIMULATION CONTEXT` block with a **tiered answer strategy**:

1. **Default — reassuring invented answers:** For most questions, the agent gives short answers that put the caller at ease. Missing ad details are filled with plausible invented information (ballpark prices, typical policies, etc.). No redirect on the first question about a topic.
2. **Last resort — website or email only:** When the caller **persists** and pushes for precise information the agent cannot answer simply, the agent may direct them to the company **website** OR provide a **customer-service email** for a written follow-up (invent plausible URLs/emails from the ad if none are listed). Never the ad's phone number.
3. **Never phone redirects:** The caller is already on the call. Do not ask the user to call the number on the ad or redirect them to it. The prompt intentionally avoids banning specific French verbs — those may be appropriate for other meanings in conversation.

Do **not** remove the `SIMULATION CONTEXT` block or replace the default strategy with "say you don't have that information" or "call this number". Do **not** flag invented answers or invented website/email as hallucinations — they are intentional exam-simulation behavior by design. Do **not** suggest offering website/email on every unanswered question — redirects are last-resort only after persistence.

### Related Files

- `types.ts` — `isTefQuestioning?: boolean` on `Scenario`; `isRepeat?: boolean` and `conceptLabels?: string[]` on both `Message` and `VoiceResponse`
- `services/geminiService.ts` — `TefQuestioningSchema`; schema selection in `createChatSession()`; `isRepeat` and `conceptLabels` extraction in `sendVoiceMessage()`
- `services/scenarioService.ts` — `generateTefQuestioningSystemInstruction()` (self-contained prompt, no per-turn injection)
- `components/AdQuestioningSetup.tsx` — Setup UI for the questioning session
- `components/QuestioningTimer.tsx` — In-session timer and question counter
- `components/TefQuestioningSummary.tsx` — End-of-session summary (total questions, repeat count, repeated concepts accordion); exports `groupRepeatedConcepts`
- `App.tsx` — `tefQuestioningIsFirstMessage`, `tefQuestioningQuestionCount`, `tefQuestioningRepeatCount` state; `handleStartTefQuestioning`; conditional storage of `isRepeat` and `conceptLabels` on user messages

---

## TEF Sample Ads: Static Files Routed Through the Upload Flow

**Location:** `public/tef-samples/`, `services/tefSampleAds.ts`, `components/TefSampleAdsGallery.tsx`, `components/AdQuestioningSetup.tsx`, `components/AdPersuasionSetup.tsx`

### Pattern

Both TEF setup screens show a thumbnail gallery of official TEF sample ads next to the upload dropzone. The images (`questioning-1..4.png`, `persuasion-1..4.png`) are plain static assets under `public/tef-samples/`, listed in `TEF_SAMPLE_ADS` and resolved against `import.meta.env.BASE_URL`. Clicking a thumbnail calls `fetchSampleAdAsFile()`, which fetches the bytes and wraps them as a PNG `File`, then hands that file to the same `processFile` path as a manual upload (Gemini key gate, `/api/tef-ad-confirm` analysis, confirmation step).

To add or replace a sample, drop the PNG in `public/tef-samples/` and edit `TEF_SAMPLE_ADS`.

### Why This Is Intentional

- **No `savedAds` seeding.** Samples are not pre-inserted into IndexedDB, so there is no schema change and no effect on `.parle` backup/export. A sample only enters `savedAds` after the user starts a session, exactly like an uploaded ad.
- **The URL is not passed to Gemini.** External `fileData.fileUri` URLs are rejected (403) by Gemini 3.1+ models, and `localhost` is unreachable from Google. The browser also needs the bytes for the thumbnail preview and IndexedDB storage, so fetching once and using the normal inline-image upload flow is the correct path. Do not "optimize" this by sending the sample URL to the model.
- **A `busy` flag in each setup component** ignores a second selection while the `FileReader` read is in progress, so two quick clicks cannot race two analyses.

### Related Files

- `services/tefSampleAds.ts` — catalog and `fetchSampleAdAsFile`
- `components/TefSampleAdsGallery.tsx` — gallery UI
- `components/AdQuestioningSetup.tsx`, `components/AdPersuasionSetup.tsx` — integration and `busy` guard

---

## Scenario Roadmap: Schema Selection and Never-Regress Auto-Advance

**Location:** `services/geminiService.ts` - `RoadmapSingleCharacterSchema`, `createChatSession()`, `sendVoiceMessage()`; `services/scenarioService.ts`; `utils/roadmapStepStatus.ts`; `types.ts`; `components/ScenarioRoadmap.tsx`, `components/ScenarioSetup.tsx`

### Pattern

Role-play scenarios can carry an ordered list of roadmap steps (`Scenario.steps?: ScenarioStep[]`, each `{ id, text }`), shown as an always-visible progress outline during practice. This is a **structural sibling of the TEF Ad Questioning schema branch above**: a scenario with a non-empty `steps` array uses a third response-schema branch, exactly like `isTefQuestioning` does.

**1. Schema selection in `createChatSession()` and `sendVoiceMessage()`**

```typescript
if (activeScenario.isTefQuestioning) {
  return TEF_QUESTIONING_RESPONSE_SCHEMA;
}
if (activeScenario.steps && activeScenario.steps.length > 0) {
  return ROADMAP_RESPONSE_SCHEMA;
}
return SINGLE_CHARACTER_RESPONSE_SCHEMA;
```

`RoadmapSingleCharacterSchema` extends `SingleCharacterSchema` with one **required** field:

```typescript
currentStepIndex: z.number().int().min(0).describe(
  "0-based index into the scenario roadmap steps list (given in the system instruction) of the step the conversation currently reflects."
)
```

Do **not** flag this as a case that could be collapsed into `SingleCharacterSchema` with an optional field, or merged with the `isTefQuestioning` branch — `currentStepIndex` must only be present/required when the scenario actually has roadmap steps, mirroring why `isRepeat`/`conceptLabels` are isolated to their own schema branch.

**2. `currentStepIndex` propagation in `sendVoiceMessage()`**

```typescript
const hasRoadmapSteps = !!activeScenario.steps && activeScenario.steps.length > 0;
const schemaToUse = activeScenario.isTefQuestioning
  ? TefQuestioningSchema
  : hasRoadmapSteps
    ? RoadmapSingleCharacterSchema
    : SingleCharacterSchema;
// ...
const currentStepIndex = hasRoadmapSteps && 'currentStepIndex' in validated
  ? (validated as { currentStepIndex?: number }).currentStepIndex
  : undefined;
```

`currentStepIndex` is forwarded on `VoiceResponse`. Do **not** flag it as dead code — it drives the roadmap sidebar/drawer/sheet highlight in the UI.

**3. System instruction: roadmap block is a no-op without steps**

`generateRoadmapInstructionSection()` in `scenarioService.ts` appends a `SCENARIO ROADMAP (for your internal tracking only...)` block to the single-character system instruction, listing steps and instructing the model to report `currentStepIndex` and to advance one step at a time without skipping ahead. It returns `''` when `scenario.steps` is empty, so scenarios without a roadmap get an unchanged prompt.

**4. Never-regress auto-advance (`utils/roadmapStepStatus.ts`)**

The AI's self-reported `currentStepIndex` is **not** trusted directly as the displayed step — it can be wrong or (rarely) regress. `advanceRoadmapStep(prevIndex, aiReportedIndex, stepsLength)` clamps the AI's index into range and then takes `Math.max(prevIndex, clampedAiIndex)`, so the UI-visible current step can only move forward or stay put, never backward:

```typescript
export function advanceRoadmapStep(
  prevIndex: number | undefined,
  aiReportedIndex: number | undefined,
  stepsLength: number
): number {
  // ...
  return Math.max(prevIndex, clampedAiIndex);
}
```

This is the same "don't regress a per-turn signal" spirit as the existing per-turn `hint` mechanism, but implemented as a structural progress tracker (clamped integer index + monotonic max) rather than free text. `getRoadmapStepStatus(stepsLength, currentStepIndex)` derives `'done' | 'current' | 'upcoming'` for each step from a single effective index and is the only thing `ScenarioRoadmap.tsx` renders from.

Do **not** "simplify" `advanceRoadmapStep` to just return `aiReportedIndex` directly — that would let a single bad model turn make the roadmap jump backward, which is the exact failure mode this function exists to prevent.

### Roadmap Steps Are AI-Generated, With a Heuristic as a Defensive Fallback Only

The **primary** source of roadmap-editor steps is `processScenarioDescriptionOpenAI()` in `services/openaiService.ts`: the same OpenAI structured-output call (`fetch` in `worker/openai.ts`) that already produces `summary`/`characters` for scenario planning also returns a `steps: string[]` field (`ScenarioSummarySchema` requires 2-8 entries) — no extra request, no added latency/cost over the pre-existing call.

```typescript
const ScenarioSummarySchema = z.object({
  summary: z.string()...,
  characters: z.array(CharacterSchema)...,
  steps: z.array(z.string()).min(2).max(8).describe(
    "An ordered list of 2-8 short, concrete conversational beats..."
  )
});
```

`seedRoadmapStepsFromSummary(summary)` in `services/scenarioService.ts` (sentence-split heuristic, regex `/(?<=[.!?])\s+/`) still exists, but only as a **defensive fallback** — used in `App.tsx`'s `handleSubmitScenarioDescription` when the AI didn't return usable steps (a non-JSON legacy response, or an empty/missing `steps` field):

```typescript
const aiSteps = Array.isArray(parsed.steps) ? parsed.steps.map((s) => s.trim()).filter(Boolean) : [];
setRoadmapSteps(aiSteps.length > 0 ? aiSteps : seedRoadmapStepsFromSummary(parsed.summary));
```

Do **not** remove `seedRoadmapStepsFromSummary` or treat it as dead code — it is the fallback path's only implementation, exercised whenever the OpenAI call throws (caught in `processScenarioDescriptionOpenAI`, which returns `steps: []` in that case) or returns a non-JSON response. Either way, the seeded steps (AI or heuristic) remain fully user-editable (add/remove/reorder/edit) in the roadmap editor before practice starts.

### Related Files

- `types.ts` — `ScenarioStep` interface; `steps?: ScenarioStep[]` on `Scenario`; `currentStepIndex?: number` on `VoiceResponse`
- `services/openaiService.ts` — `ScenarioSummarySchema` (`steps` field); `processScenarioDescriptionOpenAI()` (returns `steps: []` in its catch-block fallback)
- `services/geminiService.ts` — `RoadmapSingleCharacterSchema`, `ROADMAP_RESPONSE_SCHEMA`; schema selection in `createChatSession()` and `sendVoiceMessage()`; `currentStepIndex` extraction
- `services/scenarioService.ts` — `generateRoadmapInstructionSection()`, `seedRoadmapStepsFromSummary()` (fallback only), `getScenarioSteps()`
- `utils/roadmapStepStatus.ts` — `advanceRoadmapStep()` (never-regress), `getRoadmapStepStatus()` (done/current/upcoming derivation)
- `components/ScenarioRoadmap.tsx` — Presentational step list, reused across desktop sidebar / tablet drawer / mobile sheet
- `components/ScenarioSetup.tsx` — Roadmap step editor (add/remove/reorder/edit) and `onRoadmapStepsChange` controlled-array pattern
- `App.tsx` — `handleSubmitScenarioDescription` (AI-steps-first, heuristic-fallback selection logic)
- `__tests__/roadmapStepStatus.test.ts`, `__tests__/roadmapSchemaSelection.test.ts`, `__tests__/scenarioService.roadmapSteps.test.ts`, `__tests__/ScenarioSetup.roadmapEditor.test.tsx`, `__tests__/openaiService.roadmapSteps.test.ts`, `__tests__/scenarioDescriptionAiRoadmapSteps.source.test.ts`

---

## Notes for Code Review Agents

When reviewing this codebase:

1. **Don't flag pre-TTS history updates as bugs** - This is intentional graceful degradation
2. **Don't flag successive message merging as data loss** - This is intentional rate-limit optimization
3. **Don't flag lowercase voice name conversion** - This is required by the Gemini API
4. **Don't suggest removing JSON response mode for single-character** - This enables French/English separation
5. **Don't flag the TEF Ad system prompt as missing objection-counting or round-sequencing logic** - The persuasion mode uses phase-based coaching injected per-turn; the session ends by timer, not by LLM conviction (see "Phase-Based Per-Turn Context Injection" section above)
6. **Don't flag the `contextText` text part alongside audio as an API misuse** - It is the intentional mechanism for delivering per-turn phase coaching context to the LLM
7. **Don't flag the missing `tefAdTurnCount` increment on the first persuasion turn as a bug** - The first turn is a greeting; the phase counter must not advance until the first real exchange (see "First-Message Skip" under "Phase-Based Per-Turn Context Injection")
8. **Don't flag the two-schema branch (`TefQuestioningSchema` / `SingleCharacterSchema`) as unnecessary** - `isRepeat` must only appear in the questioning path; the schemas must remain separate
9. **Don't flag `isRepeat` on `VoiceResponse` as dead code** - It is consumed by the repeat counter in `App.tsx` and displayed on `TefQuestioningSummary`
10. **Don't add per-turn context injection to the questioning mode path** - Unlike persuasion mode, questioning mode needs no external sequencing signal; its system prompt is self-sufficient
11. **Don't add `URL.revokeObjectURL` calls to `handleExitTefAd` or `handleExitTefQuestioning`** - Revocation is intentionally deferred to the dismiss or restart handlers so the review service can fetch audio blob URLs for evaluation (see "Deferred Audio URL Revocation" section)
12. **Don't flag the `if (r)` null-checks on `generateTefReview` results as redundant** - `null` is the documented return value for an aborted review request; the check is required (see "TEF Post-Exercise Review: `generateTefReview` Returns `null` on Abort" section)
13. **Don't flag `[Agent said: ...]` text-only formatting in `tefReviewService.ts` as incomplete** - Agent turns are intentionally context-only; the review evaluates the user's French exclusively and must never score agent lines (see "TEF Post-Exercise Review: Evaluation Scope" section)
14. **Don't flag "invent plausible details" in the questioning system prompt as a hallucination risk** - The AI agent is deliberately instructed to fabricate realistic in-character answers for details not stated in the ad; this is intentional exam-simulation behavior (see "Simulation Context: Caller Already On Call" in the TEF Ad Questioning section)
15. **Don't flag the `RoadmapSingleCharacterSchema` branch as redundant with `TefQuestioningSchema` or `SingleCharacterSchema`** - `currentStepIndex` must only be present/required when the scenario has roadmap steps (see "Scenario Roadmap: Schema Selection and Never-Regress Auto-Advance")
16. **Don't simplify `advanceRoadmapStep` to trust the AI's `currentStepIndex` directly** - `Math.max(prevIndex, clampedAiIndex)` is intentional; it prevents a single bad model turn from making the roadmap sidebar jump backward
17. **Don't remove `seedRoadmapStepsFromSummary` as dead code** - the AI-generated `steps` field from `processScenarioDescriptionOpenAI` is the primary source of roadmap steps, but this sentence-split heuristic is still the load-bearing fallback for a non-JSON legacy response or an empty/missing `steps` field - see "Roadmap Steps Are AI-Generated, With a Heuristic as a Defensive Fallback Only"
18. **Don't restore Mistakes, Vocabulary Suggestions, or "More Standard French" on TEF reviews** — TEF summaries show CEFR, What Went Well, topic suggestions, and (for persuasion) `criteriaEvaluation` only. Per-utterance rewrite lists belong to role-play (`ScenarioStandardizationReviewPanel`).
19. **Don't flag follow-up `/api/chat` turns that omit `history` as missing audio context** — with a valid `previousInteractionId`, Gemini already has prior user recordings (`store: true`). Rebuild `history` from blob URLs only on first turn, regenerate without a parent id, or `INTERACTION_NOT_FOUND` fallback (see "Chat multi-turn: `previous_interaction_id`").

If you believe you've found a genuine bug in one of these areas, please:
- Reference this document in your review
- Explain why the documented rationale doesn't apply
- Suggest an alternative approach that preserves the documented benefits

---

## Data Portability and Durable Exercise Data Migration

Before changing TEF persistence, the `parle-tef` IndexedDB schema, topic archives,
saved advertisements, saved role-play scenarios, or import/export behavior, read:

- `docs/data-portability/README.md`
- The current stage document linked from that README

Those documents are the source of truth for the active deployment stage, data-safety
invariants, backup scope, and rollback requirements. Implement only one deployment
stage per branch/deployment. Do not advance either read source, stop bridge writes, clear
`parle-tef-topic-archives` or `parle-scenarios`, or implement a later stage unless the current
stage document explicitly authorizes it. Stage 5 is the last numbered stage and is deployed;
there is no Stage 6.

The topic-only Stage 1 implementation has already created IndexedDB version 2 in a browser.
The corrected all-durable-data schema must use version 3 and preserve the v2 stores/records;
adding a `scenarios` store while still requesting version 2 will not run `onupgradeneeded`.

---

## Browser Testing (Playwright CLI)

Use this procedure when validating UI flows that are hard to cover with unit tests alone — especially TEF post-exercise review, summary dismiss/reopen, and stale-response discard. **Do not commit browser test scripts or screenshots to Git.** Artifacts live under `.browser-test-screenshots/` (gitignored).

### When to browser-test

- TEF Ad Persuasion or TEF Ad Questioning summary/review UI changes
- Abort/stale-discard behavior for `generateTefReview` (dismiss before review completes, reopen session)
- Saved-ad carousel / IndexedDB flows
- Any change to post-exercise summary panels (`TefAdSummary`, `TefQuestioningSummary`, `TefReviewPanel`)

### Prerequisites

1. Read the Playwright CLI skill (`playwright-cli` skill) for command syntax.
2. Install browsers if needed: `PLAYWRIGHT_BROWSERS_PATH=./.playwright-browsers npx playwright install`
3. Start the dev server: `npm run dev` (default `http://localhost:3000`)

### Session setup

Use a named persistent session so state survives across commands:

```bash
export PLAYWRIGHT_BROWSERS_PATH=./.playwright-browsers
SESSION=parle-dev
pw() { playwright-cli -s="$SESSION" "$@"; }

pw open http://localhost:3000
pw localstorage-set parle_api_key_gemini browser-test-key-mock
```

### Mock Gemini API for TEF review flows

Route `generativelanguage.googleapis.com` and return a JSON body shaped like the Gemini REST response, with review JSON in `candidates[0].content.parts[0].text`. Use `pw run-code` to call `page.route(...)` before triggering review.

For stale-review testing, delay the **first two** review responses (~8s) so the user can dismiss the summary before the mock resolves; later calls can respond quickly (~500ms). After dismiss, wait ~9s and assert the summary heading does **not** reappear (stale response discarded).

Store a reusable mock payload locally at `.browser-test-screenshots/mock-review.json` (gitignored). It must include `topicSuggestions` (≥5 topics, each with ≥2 bilingual examples) and, for persuasion, `criteriaEvaluation`.

### Seed IndexedDB for saved ads

Use `pw run-code` with `page.evaluate` to open IndexedDB database `parle-tef`, object store `savedAds` (keyPath `id`), and `put` a test ad:

- `id`: e.g. `browser-test-ad-1`
- `exerciseType`: `'persuasion'` or `'questioning'`
- `imageDataUrl`: minimal PNG data URL
- `confirmation`: `{ summary, roleSummary }`
- `lastUsedAt`: `Date.now()`

Reload or navigate to setup so the Recent carousel shows the seeded ad.

### Stale review discard test approach

1. Start practice from a saved ad → Exit → summary opens with review loading
2. Click **Done** before review completes (while "Generating your review…" or spinner visible)
3. Wait longer than the mock delay; verify **no** ghost "Session Complete" summary
4. Reopen the same flow; wait for review; verify topic suggestions render (e.g. "Topics You Could Have Mentioned")

### Screenshots and snapshots

Save artifacts to `.browser-test-screenshots/` only:

```bash
pw screenshot --filename=.browser-test-screenshots/01-app-load.png
pw snapshot --filename=.browser-test-screenshots/01-app-load.yml
```

Close the session when done: `pw close` (optionally `pw delete-data`).

**Do not** add `run-browser-tests.sh`, `setup-browser-test.js`, or screenshot files to Git. Document ad-hoc steps in agent notes or this section — not in `workflow-report.md`.

---

## Learned User Preferences

- Remove temporary debug instrumentation (e.g. NDJSON ingest / `#region agent log` blocks) only after the user has confirmed the fix in the UI, unless they explicitly ask to clean up earlier.
- For significant new UI, produce or request mockups and get approval before implementation; reference mockups (e.g. Topic History v2) define new feature surfaces only—not a wholesale redesign of Parle.
- When adapting approved mockups, keep Parle’s existing layout, colors, typography, and component stack; do not import mock-repo design systems (e.g. shadcn/theme from a reference zip).
- In `PracticeModeSheet`, keep the existing single-column stack for the three practice modes; only add utility rows (e.g. “Past topic suggestions”) unless the user explicitly asks to change mode-card layout.
- Hide `ConversationHint` during TEF Ad Persuasion and TEF Ad Questioning practice only; keep hints for role-play scenario practice and free conversation. TEF practice and free conversation both use `scenarioMode === 'none'`, so hint visibility must also check the TEF mode flags.
- TEF in-session practice guide: per-topic accordions; on start/restart auto-attach the latest topic archive for the current ad (`latest_auto`).
- Always confirm before a delete. On the TEF recent-ads carousel and topic history, hide the recent-ads block when it is empty; size cards so about half of the next one stays visible (no scroll arrow); Topics on a card opens that ad’s topics; an individual past attempt can restart, and its image expands the same way as during practice.
- Bottom sheets: the top drag handle always moves the sheet. When the content is taller than the viewport, dragging the body scrolls it; when the content fits, dragging the body moves the sheet.
- In LLM system prompts, prefer short behavioral rules over hardcoded lists of French verbs or phrases that may be appropriate in other conversational contexts.
- When rebuilding conversation context for the LLM (including regenerating an AI reply and BFF `POST /api/chat`), send every user turn as the original audio recording, not transcript text—transcripts are often inaccurate. Existing text-history reconstruction may remain for text-only paths; do not add new transcript-only substitutes for audio-history flows (chat, reviews).
- For live Gemini browser verification, open Settings so the user can enter keys in the app; do not ask them to paste keys in chat or inject keys from `.env.local`. For UI/motion changes (modals, transitions, layout), confirm the behavior in the browser before considering the work done—unit tests alone are not enough.
- Do not paper over Gemini structured-output drift with TEF review field-alias maps; use a model that honors the schema (`gemini-3.1-flash-lite` for reviews) rather than expanding snake_case/wrapper aliases as they appear.

## Learned Workspace Facts

- Continual-learning indexes can live in the main checkout (`01-projects/parle/.cursor/hooks/state/continual-learning-index.json`) or a worktree (`.cursor/hooks/state/continual-learning-index.json`); `AGENTS.md` may be edited from either, so hook state and memory paths are not always the same directory.
- Approved UI reference mockups for Parle may be extracted under `.mockup-ref/` (gitignored; e.g. `TopicHistoryV2Demo.tsx`); treat as implementation reference only, not production dependencies.
- API keys are stored in an HttpOnly cookie sealed by a Cloudflare Worker BFF (`worker/`); `/api/*` runs Worker-first. The cookie is per-browser, so the agent's Simple Browser and a user-opened tab do not share a session. Instantiate `@google/genai` per request in the Worker; do not bundle LangChain there—OpenAI planning uses fetch plus shared Zod.
- Stateless chat and related AI routes validate model JSON fail-closed on the Worker with the shared Zod schemas in `shared/chatSchemas.ts`, even if the client omits the schema.
- Worker Gemini calls use `@google/genai` `interactions.create` (not `generateContent`). Chat is `store: true` plus `previous_interaction_id`; one-shot routes (transcribe, TTS, image, reviews) use `store: false`. Chat stays on `gemini-2.5-flash-lite`; TTS uses `gemini-3.8-flash-lite-tts`, which reads its input verbatim (send style as a `speech_metadata` annotation, never in the text) and returns a complete WAV file; TTS sets `maxRetries: 0` because the SDK sleeps through `Retry-After` past the abort signal and turns a 429 into a timeout; TEF post-exercise reviews (`handleTefReview`) use `GEMINI_TEF_REVIEW_MODEL` (`gemini-3.1-flash-lite`) in `worker/constants.ts` because 2.5-flash-lite ignores Interactions structured outputs for the review schema (markdown fences, wrapped/snake_case JSON). Send JSON `response_format` as an array; keep `parseJsonFromModelText` in `worker/gemini.ts` as a fallback for 2.5-flash-lite chat. 3.1 Flash-Lite returns unfenced root-schema JSON (`cefrLevel`, `wentWell`, etc.).
- `.wrangler/` is gitignored Miniflare local state; keep `wrangler.jsonc`, `worker/`, and `worker-configuration.d.ts` in git. Local full-stack is `npm run dev:full` (Vite :3000 + wrangler :8787).
- Center-screen modals use `ModalPresence` / `useModalPresence` with `.modal-overlay` / `.modal-panel` CSS (`@starting-style` enter, `data-closing` exit). Leave Vaul/bottom-sheet drawers alone—they already animate.
- `ImageLightbox` portals to `document.body`; do not nest it under `.modal-panel`, because `translate` on the panel creates a containing block that clips `position: fixed` to the panel instead of the viewport.

---

## Version History

- 2025-01-XX: Initial documentation of TTS/history pattern and successive message merging
- 2026-03-11: Added deterministic objection tracking pattern (TEF Ad mode) — superseded 2026-04-07
- 2026-04-07: Replaced objection state machine with phase-based per-turn context injection; AI never expresses conviction; session ends by 10-min timer; added TEF criteria scorecard to post-exercise review
- 2026-03-14: Added TEF Ad Questioning mode patterns (isTefQuestioning schema selection, isRepeat flag, no per-turn context injection, first-message skip); added persuasion first-message skip note; updated credentials table
- 2026-04-04: Added deferred audio URL revocation pattern and `generateTefReview` null-on-abort convention (TEF post-exercise review feature)
- 2026-05-01: Added restart handlers to deferred URL revocation section; documented `topicSuggestions` required field on `TefReview` (both exercise types)
- 2026-05-22: Documented TEF review user-only evaluation scope (`[Agent said: ...]` context-only pattern); documented questioning simulation context (caller already on call, tiered answer strategy: reassuring invented answers default, website/email last resort when user persists, never phone redirects)
- 2026-06-06: Added browser testing procedure (Playwright CLI, Gemini mock, IndexedDB seeding, stale review discard); gitignore `.browser-test-screenshots/`
- 2026-07-08: Documented scenario roadmap feature — `RoadmapSingleCharacterSchema` conditional-schema branch (`currentStepIndex`), `advanceRoadmapStep()` never-regress auto-advance, and the intentional sentence-split seeding heuristic (`seedRoadmapStepsFromSummary`); added French-flag visual redesign and app shell (`NavRail`, `TopBar`) to `README.md` project layout
- 2026-07-08: Replaced the sentence-split heuristic as the primary roadmap-step source with an AI-generated `steps` field on `processScenarioDescriptionOpenAI`'s existing structured-output call (`ScenarioSummarySchema`); `seedRoadmapStepsFromSummary` is now a defensive fallback only, used when the AI call fails or returns no usable steps
- 2026-07-14: Added the staged data-portability and topic-archive migration dossier under `docs/data-portability/`; future persistence/export work must follow its active single-deployment stage
- 2026-07-23: Corrected the data-portability target so saved role-play scenarios migrate to IndexedDB through the same staged process as topic archives; all durable exercise data must be in IndexedDB before export/import
- 2026-08-20: Replaced TEF review Mistakes and Vocabulary Suggestions with the role-play `standardizationItems` / "More Standard French" rewrite section for both persuasion and questioning
- 2026-08-26: Removed the "More Standard French" section from TEF exercise reviews (role-play still has it); TEF reviews no longer generate `standardizationItems`
- 2026-08-28: Documented Stage 5 browser `.parle` export/import (`fflate@0.8.3`, format v1, Settings → Backup)
- 2026-08-29: Recorded Stage 5 merge/deployment (PR #54); numbered data-portability program ends at Stage 5 (no Stage 6)
- 2026-09-18: Documented TEF sample ad gallery (static `public/tef-samples/` files routed through `processFile`; sample URLs deliberately not sent to Gemini)
- 2026-09-22: Migrated Worker Gemini calls from `generateContent` / `chats.create` to the Interactions API (`interactions.create`); chat uses `previous_interaction_id` with audio-history fallback
- 2026-09-28: TEF post-exercise reviews use `gemini-3.1-flash-lite` (`GEMINI_TEF_REVIEW_MODEL`); chat remains `gemini-2.5-flash-lite` because 2.5 lite ignores Interactions structured outputs for the review schema
- 2026-12-28: Documented pooled, pre-unlocked `<audio>` elements for iOS auto-play
- See git history for detailed implementation timeline
