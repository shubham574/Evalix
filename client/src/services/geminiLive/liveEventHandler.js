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
 * A candidate utterance ends when the model starts responding (or a tool call / turn
 * boundary arrives); an AI utterance ends at turnComplete, interruption or a tool call.
 * Idempotency keys are fixed at flush time so retries reuse the same key.
 */
export const createTranscriptAccumulator = ({ keyPrefix, onUtterance }) => {
  let seq = 0;
  const buffers = {
    CANDIDATE: { text: '', startedAt: null },
    AI: { text: '', startedAt: null },
  };

  const append = (speaker, chunk) => {
    const b = buffers[speaker];
    if (!b.text) b.startedAt = new Date().toISOString();
    b.text += chunk;
  };

  const flush = (speaker, { interrupted = false } = {}) => {
    const b = buffers[speaker];
    const text = b.text.replace(/\s+/g, ' ').trim();
    const startedAt = b.startedAt;
    b.text = '';
    b.startedAt = null;
    if (!text) return null;
    seq += 1;
    const utterance = {
      idempotencyKey: `${keyPrefix}:${speaker === 'AI' ? 'out' : 'in'}:${seq}`,
      speaker,
      text,
      interrupted: speaker === 'AI' && interrupted,
      startedAt: startedAt || new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };
    onUtterance(utterance);
    return utterance;
  };

  return {
    addInput(chunk) {
      // The candidate speaking again means any unfinished AI text was cut off.
      if (buffers.AI.text) flush('AI', { interrupted: true });
      append('CANDIDATE', chunk);
    },
    addOutput(chunk) {
      if (buffers.CANDIDATE.text) flush('CANDIDATE');
      append('AI', chunk);
    },
    /** Before a tool runs: everything said so far must reach M5 first. */
    flushAll() {
      flush('CANDIDATE');
      flush('AI');
    },
    turnComplete() {
      flush('CANDIDATE');
      flush('AI');
    },
    interrupted() {
      flush('AI', { interrupted: true });
    },
    pendingText(speaker) {
      return buffers[speaker].text;
    },
  };
};
