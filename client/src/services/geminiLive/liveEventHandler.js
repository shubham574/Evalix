/**
 * Routes raw Gemini Live server messages to typed handlers. Pure (no SDK, no DOM) so it is
 * unit-testable. One server message may carry several fields at once (e.g. audio plus an
 * output transcription chunk), so each field is checked independently.
 */
export const createLiveMessageRouter = (handlers = {}) => {
  const call = (name, ...args) => {
    const fn = handlers[name];
    if (typeof fn === 'function') fn(...args);
  };

  return (message) => {
    if (!message || typeof message !== 'object') return;

    if (message.setupComplete) call('onSetupComplete');

    const sc = message.serverContent;
    if (sc) {
      // Barge-in: the server has stopped generating. Handle FIRST so stale audio in the same
      // message is not played.
      if (sc.interrupted) call('onInterrupted');
      if (sc.inputTranscription?.text) call('onInputTranscript', sc.inputTranscription.text, Boolean(sc.inputTranscription.finished));
      const parts = sc.modelTurn?.parts || [];
      if (!sc.interrupted) {
        for (const part of parts) {
          const data = part?.inlineData?.data;
          const mime = part?.inlineData?.mimeType || '';
          if (data && (!mime || mime.startsWith('audio/'))) call('onAudio', data, mime);
        }
      }
      if (sc.outputTranscription?.text) call('onOutputTranscript', sc.outputTranscription.text, Boolean(sc.outputTranscription.finished));
      if (sc.generationComplete) call('onGenerationComplete');
      if (sc.turnComplete) call('onTurnComplete');
    }

    const calls = message.toolCall?.functionCalls;
    if (Array.isArray(calls) && calls.length) call('onToolCall', calls);

    const cancelled = message.toolCallCancellation?.ids;
    if (Array.isArray(cancelled) && cancelled.length) call('onToolCancellation', cancelled);

    if (message.goAway) call('onGoAway', message.goAway.timeLeft || null);

    const resumption = message.sessionResumptionUpdate;
    if (resumption) call('onResumptionUpdate', resumption.newHandle || null, Boolean(resumption.resumable));

    if (message.usageMetadata) call('onUsage', message.usageMetadata);
  };
};

/** Parse a protobuf Duration string like "4.5s" to milliseconds. */
export const durationToMs = (value) => {
  if (value == null) return null;
  if (typeof value === 'number') return value * 1000;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(String(value).trim());
  return m ? Math.round(Number(m[1]) * 1000) : null;
};

/**
 * Collects streamed transcription chunks into whole utterances for M5 persistence.
 *
 * Input transcription trails the audio it transcribes, so a late chunk of the candidate's
 * answer can arrive after Shristi has started replying. Therefore:
 *  - utterances are flushed in the order they STARTED (not in the order chunks arrived),
 *    so turn order in M5 matches the conversation;
 *  - a candidate utterance closes when Gemini marks its transcription `finished`, at a turn
 *    boundary, before a tool call, or on barge-in — NOT merely because the model started
 *    speaking (a trailing chunk of the same answer stays attached to it);
 *  - an AI utterance is marked `interrupted` ONLY on a real barge-in signal (server
 *    `interrupted` or a manual interrupt), never just because an input chunk arrived
 *    (trailing transcription or speaker echo would otherwise split and mislabel AI turns).
 * Idempotency keys are fixed at flush time so retries reuse the same key.
 */
export const createTranscriptAccumulator = ({ keyPrefix, onUtterance, now = () => Date.now() }) => {
  let seq = 0;
  let clock = 0;
  const buffers = {
    CANDIDATE: { text: '', startedAt: null, order: 0 },
    AI: { text: '', startedAt: null, order: 0 },
  };

  const append = (speaker, chunk) => {
    const b = buffers[speaker];
    if (!b.text) {
      b.startedAt = new Date(now()).toISOString();
      clock += 1;
      b.order = clock; // monotonic: robust to identical timestamps
    }
    b.text += chunk;
  };

  const flush = (speaker, { interrupted = false } = {}) => {
    const b = buffers[speaker];
    const text = b.text.replace(/\s+/g, ' ').trim();
    const startedAt = b.startedAt;
    b.text = '';
    b.startedAt = null;
    b.order = 0;
    if (!text) return null;
    seq += 1;
    const utterance = {
      idempotencyKey: `${keyPrefix}:${speaker === 'AI' ? 'out' : 'in'}:${seq}`,
      speaker,
      text,
      interrupted: speaker === 'AI' && interrupted,
      startedAt: startedAt || new Date(now()).toISOString(),
      endedAt: new Date(now()).toISOString(),
    };
    onUtterance(utterance);
    return utterance;
  };

  /** Flush both buffers, earliest-started first. */
  const flushOrdered = ({ aiInterrupted = false } = {}) => {
    const pending = ['CANDIDATE', 'AI'].filter((s) => buffers[s].text);
    pending.sort((a, b) => buffers[a].order - buffers[b].order);
    for (const s of pending) flush(s, { interrupted: s === 'AI' && aiInterrupted });
  };

  /** Close the candidate utterance; AI text that started earlier is flushed first. */
  const closeCandidate = () => {
    const cand = buffers.CANDIDATE;
    const ai = buffers.AI;
    if (!cand.text) return;
    if (ai.text && ai.order < cand.order) flush('AI');
    flush('CANDIDATE');
  };

  return {
    addInput(chunk, finished = false) {
      append('CANDIDATE', chunk);
      if (finished) closeCandidate();
    },
    addOutput(chunk) {
      append('AI', chunk);
    },
    /** Before a tool runs: everything said so far must reach M5 first. */
    flushAll() {
      flushOrdered();
    },
    turnComplete() {
      flushOrdered();
    },
    interrupted() {
      // Barge-in: the AI utterance in progress was cut off. A candidate utterance that
      // started before it (their previous answer) is flushed first to keep order.
      flushOrdered({ aiInterrupted: true });
    },
    pendingText(speaker) {
      return buffers[speaker].text;
    },
  };
};
