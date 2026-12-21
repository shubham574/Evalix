import { createLiveMessageRouter, createTranscriptAccumulator, durationToMs } from './liveEventHandler';
import { createM5SyncQueue } from './m5SyncQueue';
import { LIVE_INPUT_MIME_TYPE } from './audioEncoder';
import { VOICE_STATES } from './voiceStates';

const defaultSdkFactory = async ({ token, apiVersion }) => {
  // Lazy import keeps the SDK out of the main bundle for users who never use Live voice.
  const { GoogleGenAI } = await import('@google/genai');
  // The ephemeral token is used in place of an API key; the permanent key never reaches the browser.
  return new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion } });
};

const randomId = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

const MAX_RECONNECT_ATTEMPTS = 3;
// Stall guard: Shristi ended her turn after the candidate spoke without saying anything (e.g.
// she only saved a silent note). Wait this long, then prompt her to continue (bounded).
const STALL_NUDGE_MS = 5000;
const MAX_STALL_NUDGES = 2;
export const STALL_NUDGE_MESSAGE =
  'SYSTEM: The candidate has finished and is waiting for you. Respond to what they just said now and continue the interview: ask one follow-up (request_follow_up) or move on (advance_question). Do not mention this message.';
const significantWords = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3);

/** Did Shristi already say (most of) this text aloud? Output transcripts are fuzzy, so overlap. */
export const alreadySaid = (spoken, text) => {
  const target = significantWords(text);
  if (target.length < 3) return false;
  const heard = new Set(significantWords(spoken));
  return target.filter((w) => heard.has(w)).length / target.length >= 0.6;
};

// Tools that never move the conversation forward on their own.
const SILENT_TOOLS = new Set(['record_answer_insights']);
const MAX_UNSYNCED_RETRY_ROUNDS = 5;
const UNSYNCED_RETRY_DELAY_MS = 3000;

/**
 * Browser-side Gemini Live session for one interview.
 *
 * Responsibilities: connect with a server-minted ephemeral token, route server messages,
 * relay tool calls to M5 (never executing them locally), persist transcripts through M5 in
 * order, and reconnect transparently (resumption handle first, fresh token + RESTORE context
 * as a fallback). Audio capture and playback live in hooks; this class only moves bytes.
 *
 * Sensitive values (token, resumption handle) are held in memory only: never in storage or URLs.
 */
export class GeminiLiveClient {
  constructor({
    sessionId,
    api,
    sdkFactory = defaultSdkFactory,
    syncQueue = createM5SyncQueue(),
    now = () => performance.now(),
    onStateChange = () => {},
    onAudio = () => {},
    onInterrupted = () => {},
    onTranscript = () => {},
    onToolActivity = () => {},
    onError = () => {},
    onMetric = () => {},
    onSessionEnded = () => {},
  }) {
    this.sessionId = sessionId;
    this.api = api;
    this.sdkFactory = sdkFactory;
    this.queue = syncQueue;
    this.now = now;
    this.cb = { onStateChange, onAudio, onInterrupted, onTranscript, onToolActivity, onError, onMetric, onSessionEnded };

    this.state = VOICE_STATES.IDLE;
    this.liveSession = null;
    this.connectionId = 0; // increments per connection; stale callbacks compare against it
    this.resumptionHandle = null;
    this.tokenInfo = null;
    this.intentionalClose = false;
    this.ending = false;
    this.reconnectAttempts = 0;
    this.reconnectAfterTurn = false;
    this.cancelledToolIds = new Set();
    this.inFlightTools = new Map();
    this.suppressAudioUntilTurnEnd = false;
    this.metrics = {};
    this.unsynced = new Map(); // idempotencyKey -> utterance not yet confirmed by M5
    this.unsyncedTimer = null;
    this.unsyncedRetries = 0;
    // Has Shristi spoken or taken a next step since the candidate last spoke?
    this.progressSinceCandidate = true;
    this.candidateSpokeSinceProgress = false;
    this.stallNudges = 0;
    this.stallTimer = null;
    this.aiTextSinceCandidate = '';
    this.aiAudioSinceCandidate = false;

    this.transcripts = createTranscriptAccumulator({
      keyPrefix: `live:${randomId()}`,
      onUtterance: (u) => this.persistUtterance(u),
    });
    this.router = createLiveMessageRouter(this.buildHandlers());
  }

  // ------------------------------------------------------------------ state
  setState(next) {
    if (this.state === next) return;
    if (this.state === VOICE_STATES.COMPLETED) return; // terminal
    this.state = next;
    this.cb.onStateChange(next);
  }

  mark(name) {
    if (this.metrics[name] == null) {
      this.metrics[name] = this.now();
      this.cb.onMetric(name, this.metrics[name] - (this.metrics.connectStart ?? this.metrics[name]));
    }
  }

  get isOpen() {
    return Boolean(this.liveSession);
  }

  // ------------------------------------------------------------------ connection
  async connect({ consentGranted = false } = {}) {
    if (this.liveSession || this.state === VOICE_STATES.CONNECTING) return; // no duplicate sockets
    this.intentionalClose = false;
    this.metrics = { connectStart: this.now() };
    this.setState(VOICE_STATES.CONNECTING);
    try {
      const tokenInfo = await this.api.issueLiveToken(this.sessionId, { consentGranted, reconnect: false });
      this.mark('tokenReceived');
      await this.open(tokenInfo, { handle: null });
      this.sendControlMessage(tokenInfo.controlMessage);
    } catch (err) {
      this.fail(err, 'LIVE_CONNECT_FAILED');
      throw err;
    }
  }

  async open(tokenInfo, { handle }) {
    this.tokenInfo = tokenInfo;
    const ai = await this.sdkFactory({ token: tokenInfo.token, apiVersion: tokenInfo.apiVersion });
    const id = ++this.connectionId;
    const config = {
      ...(tokenInfo.clientConfig || { responseModalities: ['AUDIO'] }),
      ...(handle ? { sessionResumption: { handle } } : {}),
    };
    const session = await ai.live.connect({
      model: tokenInfo.model,
      config,
      callbacks: {
        onopen: () => {},
        onmessage: (msg) => {
          if (id === this.connectionId) this.router(msg);
        },
        onerror: (e) => {
          if (id === this.connectionId) this.cb.onError({ code: 'LIVE_SOCKET_ERROR', message: e?.message || 'Live connection error' });
        },
        onclose: (e) => {
          if (id === this.connectionId) this.handleClose(e);
        },
      },
    });
    if (id !== this.connectionId) {
      // A newer connection superseded this one while it was opening.
      session.close();
      return;
    }
    this.liveSession = session;
    this.mark('connected');
    this.reconnectAttempts = 0;
    this.setState(VOICE_STATES.CONNECTED);
  }

  sendControlMessage(text) {
    if (!text || !this.liveSession) return;
    this.liveSession.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
  }

  handleClose(event) {
    this.liveSession = null;
    if (this.intentionalClose || this.state === VOICE_STATES.COMPLETED) return;
    if (this.ending) {
      this.finishCompleted();
      return;
    }
    this.reconnect(event?.reason || 'closed');
  }

  async reconnect(reason = 'goAway') {
    if (this.state === VOICE_STATES.RECONNECTING || this.intentionalClose) return;
    this.setState(VOICE_STATES.RECONNECTING);
    this.transcripts.flushAll();
    const previous = this.liveSession;
    this.liveSession = null;
    this.connectionId += 1; // ignore late messages from the old socket
    if (previous) {
      try {
        previous.close();
      } catch {
        /* already closed */
      }
    }

    while (this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS && !this.intentionalClose) {
      this.reconnectAttempts += 1;
      try {
        const handle = this.resumptionHandle;
        const tokenInfo = await this.api.issueLiveToken(this.sessionId, { reconnect: true });
        if (handle) {
          try {
            await this.open(tokenInfo, { handle });
            this.cb.onMetric('reconnect', 0, { reason, resumed: true });
            return;
          } catch {
            // Handle expired or rejected: fall through to a fresh session with restored context.
            this.resumptionHandle = null;
          }
        }
        const fresh = handle ? await this.api.issueLiveToken(this.sessionId, { reconnect: true }) : tokenInfo;
        await this.open(fresh, { handle: null });
        this.sendControlMessage(fresh.controlMessage);
        this.cb.onMetric('reconnect', 0, { reason, resumed: false });
        return;
      } catch (err) {
        const status = err?.response?.status;
        if (status && status >= 400 && status < 500 && status !== 429) break; // not transient
        await new Promise((r) => setTimeout(r, 500 * 2 ** (this.reconnectAttempts - 1)));
      }
    }
    if (!this.intentionalClose) this.fail(new Error('Could not reconnect to Live voice'), 'LIVE_RECONNECT_FAILED');
  }

  fail(err, code) {
    this.setState(VOICE_STATES.ERROR);
    const apiCode = err?.response?.data?.code;
    this.cb.onError({ code: apiCode || code, message: err?.response?.data?.message || err?.message || 'Live voice failed' });
  }

  // ------------------------------------------------------------------ audio in
  sendAudio(base64Pcm16) {
    if (!this.liveSession || !base64Pcm16) return;
    if (this.state === VOICE_STATES.PAUSED || this.state === VOICE_STATES.RECONNECTING) return;
    this.liveSession.sendRealtimeInput({ audio: { data: base64Pcm16, mimeType: LIVE_INPUT_MIME_TYPE } });
    if (this.state === VOICE_STATES.CONNECTED) this.setState(VOICE_STATES.LISTENING);
  }

  /** Tell the server the mic stream paused (flushes server-side VAD). */
  endAudioStream() {
    if (this.liveSession) this.liveSession.sendRealtimeInput({ audioStreamEnd: true });
  }

  /** Manual interrupt: stop local playback and drop the rest of the current model turn. */
  interrupt() {
    this.suppressAudioUntilTurnEnd = true;
    this.transcripts.interrupted();
    this.cb.onInterrupted({ manual: true });
    this.setState(VOICE_STATES.INTERRUPTED);
  }

  // ------------------------------------------------------------------ server messages
  buildHandlers() {
    return {
      onAudio: (data, mime) => {
        if (this.suppressAudioUntilTurnEnd) return;
        this.aiAudioSinceCandidate = true;
        this.noteProgress();
        this.mark('firstAudio');
        this.setState(VOICE_STATES.SPEAKING);
        this.cb.onAudio(data, mime);
      },
      onInterrupted: () => {
        // Barge-in: the candidate spoke over Shristi. Drop queued audio immediately.
        this.transcripts.interrupted();
        this.cb.onInterrupted({ manual: false });
        this.setState(VOICE_STATES.INTERRUPTED);
        this.suppressAudioUntilTurnEnd = false;
      },
      onInputTranscript: (text, finished) => {
        this.mark('firstInputTranscript');
        this.noteCandidateSpeech();
        this.transcripts.addInput(text, Boolean(finished));
        this.cb.onTranscript({ speaker: 'CANDIDATE', text: this.transcripts.pendingText('CANDIDATE'), final: false });
        if (this.state !== VOICE_STATES.SPEAKING) this.setState(VOICE_STATES.LISTENING);
      },
      onOutputTranscript: (text) => {
        if (this.suppressAudioUntilTurnEnd) return;
        this.aiTextSinceCandidate = `${this.aiTextSinceCandidate} ${text}`.slice(-4000);
        this.transcripts.addOutput(text);
        this.cb.onTranscript({ speaker: 'AI', text: this.transcripts.pendingText('AI'), final: false });
      },
      onTurnComplete: () => {
        this.transcripts.turnComplete();
        this.suppressAudioUntilTurnEnd = false;
        if (this.ending) return; // wait for close
        this.armStallGuard();
        if (this.reconnectAfterTurn) {
          this.reconnectAfterTurn = false;
          this.reconnect('goAway');
          return;
        }
        if (this.state !== VOICE_STATES.SPEAKING) this.setState(VOICE_STATES.LISTENING);
      },
      onToolCall: (calls) => this.handleToolCalls(calls),
      onToolCancellation: (ids) => {
        for (const id of ids) this.cancelledToolIds.add(id);
        this.cb.onToolActivity({ type: 'cancelled', ids });
      },
      onGoAway: (timeLeft) => {
        const ms = durationToMs(timeLeft);
        // Prefer reconnecting at a turn boundary; reconnect now if time is nearly up.
        if (ms != null && ms < 3000) this.reconnect('goAway');
        else this.reconnectAfterTurn = true;
      },
      onResumptionUpdate: (handle, resumable) => {
        if (resumable && handle) this.resumptionHandle = handle; // memory only
      },
    };
  }

  // ------------------------------------------------------------------ stall guard
  noteProgress() {
    this.progressSinceCandidate = true;
    this.candidateSpokeSinceProgress = false;
    this.clearStallGuard();
  }

  noteCandidateSpeech() {
    if (!this.candidateSpokeSinceProgress) this.stallNudges = 0; // a new candidate turn
    this.progressSinceCandidate = false;
    this.candidateSpokeSinceProgress = true;
    this.aiTextSinceCandidate = '';
    this.aiAudioSinceCandidate = false;
    this.clearStallGuard();
  }

  clearStallGuard() {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /** Shristi's turn ended with nothing said after the candidate spoke: nudge her, bounded. */
  armStallGuard() {
    this.clearStallGuard();
    if (this.progressSinceCandidate || !this.candidateSpokeSinceProgress) return;
    if (this.stallNudges >= MAX_STALL_NUDGES) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      const idle = this.state === VOICE_STATES.LISTENING || this.state === VOICE_STATES.PROCESSING;
      if (!this.liveSession || this.ending || !idle || this.inFlightTools.size > 0) return;
      if (this.progressSinceCandidate || !this.candidateSpokeSinceProgress) return;
      this.stallNudges += 1;
      this.cb.onMetric('stallNudge', this.stallNudges);
      this.sendControlMessage(STALL_NUDGE_MESSAGE);
    }, STALL_NUDGE_MS);
  }

  /** Called by the playback hook when queued audio finishes. */
  playbackIdle() {
    if (this.state === VOICE_STATES.SPEAKING || this.state === VOICE_STATES.INTERRUPTED) this.setState(VOICE_STATES.LISTENING);
  }

  persistUtterance(utterance) {
    this.cb.onTranscript({ ...utterance, final: true });
    this.syncUtterance(utterance);
  }

  /**
   * Write one utterance through the ordered M5 queue. A write that still fails after the
   * queue's own retries is kept (bounded) and retried later instead of being dropped, and is
   * sent with a keepalive request if the tab closes first (audit V-4).
   */
  syncUtterance(utterance) {
    const key = utterance.idempotencyKey;
    this.unsynced.set(key, utterance);
    this.queue
      .enqueue(() => this.api.persistLiveTurn(this.sessionId, utterance))
      .then(() => this.unsynced.delete(key))
      .catch((err) => {
        const status = err?.response?.status ?? err?.status;
        if (status && status >= 400 && status < 500 && status !== 429) {
          this.unsynced.delete(key); // rejected by M5 (not transient): retrying cannot help
        } else {
          this.scheduleUnsyncedRetry();
        }
        this.cb.onError({ code: 'LIVE_TRANSCRIPT_SYNC_FAILED', message: err?.message || 'Transcript sync failed', soft: true });
      });
  }

  scheduleUnsyncedRetry() {
    if (this.unsyncedTimer || this.unsyncedRetries >= MAX_UNSYNCED_RETRY_ROUNDS) return;
    this.unsyncedRetries += 1;
    this.unsyncedTimer = setTimeout(() => {
      this.unsyncedTimer = null;
      for (const u of [...this.unsynced.values()]) this.syncUtterance(u);
    }, UNSYNCED_RETRY_DELAY_MS * this.unsyncedRetries);
  }

  /** Tab is closing: finish partial utterances and send everything unsent with keepalive. */
  flushOnPageHide() {
    this.transcripts.flushAll();
    if (typeof this.api.persistLiveTurnOnUnload !== 'function') return 0;
    let sent = 0;
    for (const u of this.unsynced.values()) {
      if (this.api.persistLiveTurnOnUnload(this.sessionId, u)) sent += 1;
    }
    return sent;
  }

  handleToolCalls(calls) {
    // Everything said before the tool call must reach M5 first (ordering guarantee).
    this.transcripts.flushAll();
    this.setState(VOICE_STATES.PROCESSING);
    for (const call of calls) {
      if (!call?.id || !call?.name) continue;
      if (this.inFlightTools.has(call.id)) continue; // duplicate delivery
      if (!SILENT_TOOLS.has(call.name)) this.noteProgress();
      const started = this.now();
      this.cb.onToolActivity({ type: 'started', id: call.id, name: call.name });
      const p = this.queue
        .enqueue(() => this.api.executeLiveTool(this.sessionId, { callId: call.id, name: call.name, args: call.args || {} }))
        .then((result) => this.respondToTool(call, result, started))
        .catch((err) => {
          const status = err?.response?.status;
          this.respondToTool(
            call,
            {
              approved: false,
              error: err?.response?.data?.code || 'TOOL_FAILED',
              guidance:
                status === 409
                  ? 'The interview state changed. Call get_current_question before continuing.'
                  : 'That action could not be completed. Continue with the active question.',
            },
            started
          );
        })
        .finally(() => this.inFlightTools.delete(call.id));
      this.inFlightTools.set(call.id, p);
    }
  }

  /**
   * Shristi is already talking while her follow-up waits for approval. Her output transcript
   * lags the audio by about a second, so give it a moment to show whether she already asked it.
   */
  async waitForSpokenFollowUp(text, { timeoutMs = 3000, stepMs = 150 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (alreadySaid(this.aiTextSinceCandidate, text)) return true;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return alreadySaid(this.aiTextSinceCandidate, text);
  }

  async respondToTool(call, result, started) {
    const connection = this.connectionId;
    if (call.name === 'request_follow_up' && result?.approved && this.aiAudioSinceCandidate) {
      await this.waitForSpokenFollowUp(call.args?.followUpText);
      if (connection !== this.connectionId) return; // reconnected meanwhile: the model no longer waits
    }
    const latency = this.now() - started;
    this.cb.onMetric('toolLatency', latency, { name: call.name });
    this.cb.onToolActivity({ type: 'completed', id: call.id, name: call.name, result, latencyMs: latency });
    if (this.cancelledToolIds.has(call.id)) {
      this.cancelledToolIds.delete(call.id);
      return; // the model no longer expects this response
    }
    if (!this.liveSession) return;
    let payload = result || {};
    // Shristi sometimes says the follow-up before the (blocking) approval comes back; telling
    // her to "ask it now" then makes her say it twice. If she already said it, say so.
    if (call.name === 'request_follow_up' && payload.approved && alreadySaid(this.aiTextSinceCandidate, call.args?.followUpText)) {
      payload = {
        ...payload,
        alreadyAsked: true,
        guidance: 'You already asked this follow-up aloud. Do not repeat or rephrase it; stay silent and wait for the candidate to answer.',
      };
    }
    const response = { id: call.id, name: call.name, response: payload };
    if (SILENT_TOOLS.has(call.name)) {
      // SILENT only when Shristi already moved on (spoke or called a next-step tool). If the
      // note was all she did, SILENT would leave her mute forever: let her continue when idle.
      response.scheduling = this.progressSinceCandidate ? 'SILENT' : 'WHEN_IDLE';
    }
    this.liveSession.sendToolResponse({ functionResponses: [response] });

    if (call.name === 'end_interview' && result?.ended) {
      this.ending = true; // let Shristi say goodbye, then close
      this.cb.onSessionEnded(result);
      setTimeout(() => this.finishCompleted(), 15000);
    }
    if (call.name === 'pause_interview' && result?.paused) {
      this.pauseLocal();
    }
  }

  // ------------------------------------------------------------------ lifecycle controls
  /** Pause: close the socket (no billing while paused); resume reconnects with context. */
  pauseLocal() {
    this.transcripts.flushAll();
    this.clearStallGuard();
    this.intentionalClose = true;
    this.connectionId += 1;
    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        /* noop */
      }
    }
    this.liveSession = null;
    this.setState(VOICE_STATES.PAUSED);
  }

  async resume() {
    if (this.state !== VOICE_STATES.PAUSED) return;
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    await this.reconnect('resume');
  }

  finishCompleted() {
    if (this.state === VOICE_STATES.COMPLETED) return;
    this.transcripts.flushAll();
    this.intentionalClose = true;
    this.connectionId += 1;
    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        /* noop */
      }
    }
    this.liveSession = null;
    this.setState(VOICE_STATES.COMPLETED);
  }

  /** Close everything (unmount / end). Waits for pending M5 writes to settle first. */
  async disconnect() {
    this.transcripts.flushAll();
    this.clearStallGuard();
    this.intentionalClose = true;
    this.connectionId += 1;
    if (this.liveSession) {
      try {
        this.liveSession.close();
      } catch {
        /* noop */
      }
    }
    this.liveSession = null;
    await this.queue.drain();
    if (this.unsyncedTimer) {
      clearTimeout(this.unsyncedTimer);
      this.unsyncedTimer = null;
    }
    // Last chance for writes that failed earlier (idempotent), then wait for them too.
    for (const u of [...this.unsynced.values()]) this.syncUtterance(u);
    await this.queue.drain();
    this.resumptionHandle = null;
    this.tokenInfo = null;
  }
}
