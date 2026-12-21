import { describe, it, expect, vi } from 'vitest';
import {
  StreamingResampler,
  floatTo16BitPCM,
  int16ToBase64,
  encodeForLive,
  LIVE_INPUT_MIME_TYPE,
} from './audioEncoder';
import { decodeLiveAudio, pcm16BytesToFloat32, base64ToBytes, sampleRateFromMime } from './audioDecoder';
import { PlaybackScheduler } from './playbackScheduler';
import { createLiveMessageRouter, createTranscriptAccumulator, durationToMs } from './liveEventHandler';
import { createM5SyncQueue } from './m5SyncQueue';
import { GeminiLiveClient, STALL_NUDGE_MESSAGE, alreadySaid } from './geminiLiveClient';
import { VOICE_STATES } from './voiceStates';

const sine = (freq, rate, seconds) => {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
};
const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);

// ---------------------------------------------------------------- encoder
describe('audio encoder', () => {
  it('produces exactly 16 kHz output from 48 kHz and 44.1 kHz input', () => {
    for (const rate of [48000, 44100]) {
      const r = new StreamingResampler(rate, 16000);
      const out = r.process(sine(440, rate, 1));
      expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
    }
  });

  it('is chunk-boundary invariant (streaming equals one-shot)', () => {
    const input = sine(300, 48000, 0.5);
    const oneShot = new StreamingResampler(48000).process(input);
    const r = new StreamingResampler(48000);
    const parts = [];
    for (let i = 0; i < input.length; i += 1920) parts.push(...r.process(input.subarray(i, i + 1920)));
    expect(parts.length).toBe(oneShot.length);
    for (let i = 0; i < oneShot.length; i += 1) expect(parts[i]).toBeCloseTo(oneShot[i], 5);
  });

  it('keeps speech-band tones and suppresses tones above the 8 kHz Nyquist (anti-aliasing)', () => {
    const pass = new StreamingResampler(48000).process(sine(1000, 48000, 0.5));
    const alias = new StreamingResampler(48000).process(sine(12000, 48000, 0.5));
    expect(rms(pass.subarray(100))).toBeGreaterThan(0.6); // ~0.707 for a unit sine
    expect(rms(alias.subarray(100))).toBeLessThan(0.02);
  });

  it('passes 16 kHz input through unchanged', () => {
    const input = sine(500, 16000, 0.1);
    expect(Array.from(new StreamingResampler(16000).process(input))).toEqual(Array.from(input));
  });

  it('converts float to clamped PCM16 and base64 little-endian', () => {
    const pcm = floatTo16BitPCM(new Float32Array([0, 1, -1, 2, -2, 0.5]));
    expect(Array.from(pcm)).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    const bytes = base64ToBytes(int16ToBase64(new Int16Array([1, -2])));
    expect(Array.from(bytes)).toEqual([0x01, 0x00, 0xfe, 0xff]);
    expect(LIVE_INPUT_MIME_TYPE).toBe('audio/pcm;rate=16000');
  });

  it('round-trips through encoder and decoder', () => {
    const r = new StreamingResampler(16000);
    const input = new Float32Array([0, 0.25, -0.25, 0.5]);
    const decoded = decodeLiveAudio(encodeForLive(r, input));
    decoded.forEach((v, i) => expect(v).toBeCloseTo(input[i], 3));
  });
});

// ---------------------------------------------------------------- decoder
describe('audio decoder', () => {
  it('decodes little-endian PCM16 and ignores a trailing odd byte', () => {
    const out = pcm16BytesToFloat32(new Uint8Array([0x00, 0x40, 0x00, 0xc0, 0x7f]));
    expect(Array.from(out)).toEqual([0.5, -0.5]);
  });
  it('reads the sample rate from the mime type', () => {
    expect(sampleRateFromMime('audio/pcm;rate=24000')).toBe(24000);
    expect(sampleRateFromMime('audio/pcm')).toBe(24000);
  });
});

// ---------------------------------------------------------------- playback
const fakeAudioContext = () => {
  const ctx = {
    currentTime: 0,
    destination: {},
    sources: [],
    createBuffer: (ch, length, rate) => ({ duration: length / rate, copyToChannel: vi.fn() }),
    createBufferSource: () => {
      const s = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null };
      ctx.sources.push(s);
      return s;
    },
  };
  return ctx;
};

describe('playback scheduler', () => {
  it('schedules chunks back-to-back without gaps', () => {
    const ctx = fakeAudioContext();
    const onStart = vi.fn();
    const sched = new PlaybackScheduler({ audioContext: ctx, leadTimeSec: 0.05, onPlaybackStart: onStart });
    const a = sched.enqueue(new Float32Array(2400)); // 0.1 s at 24 kHz
    const b = sched.enqueue(new Float32Array(4800)); // 0.2 s
    expect(a.startAt).toBeCloseTo(0.05);
    expect(b.startAt).toBeCloseTo(a.startAt + 0.1);
    expect(sched.bufferedSeconds).toBeCloseTo(0.35);
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('never schedules in the past after an underrun', () => {
    const ctx = fakeAudioContext();
    const sched = new PlaybackScheduler({ audioContext: ctx, leadTimeSec: 0 });
    sched.enqueue(new Float32Array(2400));
    ctx.currentTime = 5;
    const late = sched.enqueue(new Float32Array(2400));
    expect(late.startAt).toBeGreaterThanOrEqual(5);
  });

  it('clear() stops all sources (barge-in) and ignores late ended events', () => {
    const ctx = fakeAudioContext();
    const onIdle = vi.fn();
    const sched = new PlaybackScheduler({ audioContext: ctx, onPlaybackIdle: onIdle });
    sched.enqueue(new Float32Array(2400));
    sched.enqueue(new Float32Array(2400));
    expect(sched.clear()).toBe(2);
    ctx.sources.forEach((s) => expect(s.stop).toHaveBeenCalled());
    expect(sched.isPlaying).toBe(false);
    expect(sched.nextStartTime).toBe(0);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('fires idle when the last source ends', () => {
    const ctx = fakeAudioContext();
    const onIdle = vi.fn();
    const sched = new PlaybackScheduler({ audioContext: ctx, onPlaybackIdle: onIdle });
    sched.enqueue(new Float32Array(10));
    sched.enqueue(new Float32Array(10));
    ctx.sources[0].onended();
    expect(onIdle).not.toHaveBeenCalled();
    ctx.sources[1].onended();
    expect(onIdle).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- event router
describe('live message router', () => {
  it('dispatches every field of a server message', () => {
    const h = {
      onAudio: vi.fn(),
      onInputTranscript: vi.fn(),
      onOutputTranscript: vi.fn(),
      onTurnComplete: vi.fn(),
      onToolCall: vi.fn(),
      onToolCancellation: vi.fn(),
      onGoAway: vi.fn(),
      onResumptionUpdate: vi.fn(),
    };
    const route = createLiveMessageRouter(h);
    route({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: 'AAA=', mimeType: 'audio/pcm;rate=24000' } }, { text: 'thought' }] },
        inputTranscription: { text: 'hello' },
        outputTranscription: { text: 'Hi' },
        turnComplete: true,
      },
    });
    route({ toolCall: { functionCalls: [{ id: '1', name: 'advance_question', args: {} }] } });
    route({ toolCallCancellation: { ids: ['1'] } });
    route({ goAway: { timeLeft: '9s' } });
    route({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
    expect(h.onAudio).toHaveBeenCalledWith('AAA=', 'audio/pcm;rate=24000');
    expect(h.onInputTranscript).toHaveBeenCalledWith('hello', false);
    expect(h.onOutputTranscript).toHaveBeenCalledWith('Hi', false);
    expect(h.onTurnComplete).toHaveBeenCalled();
    expect(h.onToolCall).toHaveBeenCalledWith([{ id: '1', name: 'advance_question', args: {} }]);
    expect(h.onToolCancellation).toHaveBeenCalledWith(['1']);
    expect(h.onGoAway).toHaveBeenCalledWith('9s');
    expect(h.onResumptionUpdate).toHaveBeenCalledWith('h1', true);
  });

  it('drops audio carried in an interrupted message', () => {
    const h = { onAudio: vi.fn(), onInterrupted: vi.fn() };
    createLiveMessageRouter(h)({ serverContent: { interrupted: true, modelTurn: { parts: [{ inlineData: { data: 'x' } }] } } });
    expect(h.onInterrupted).toHaveBeenCalled();
    expect(h.onAudio).not.toHaveBeenCalled();
  });

  it('parses durations', () => {
    expect(durationToMs('4.5s')).toBe(4500);
    expect(durationToMs(null)).toBe(null);
  });
});

describe('transcript accumulator', () => {
  const rows = (out) => out.map((u) => [u.speaker, u.text, u.interrupted, u.idempotencyKey]);

  it('builds whole utterances with stable keys and marks AI speech interrupted only on barge-in', () => {
    const out = [];
    const acc = createTranscriptAccumulator({ keyPrefix: 'k', onUtterance: (u) => out.push(u) });
    acc.addInput('I would use ');
    acc.addInput('worker threads.', true); // finished -> candidate utterance closes
    acc.addOutput('Good. What ');
    acc.addOutput('about');
    acc.interrupted(); // server barge-in signal
    acc.addInput('Sorry—', true);
    acc.turnComplete();
    expect(rows(out)).toEqual([
      ['CANDIDATE', 'I would use worker threads.', false, 'k:in:1'],
      ['AI', 'Good. What about', true, 'k:out:2'],
      ['CANDIDATE', 'Sorry—', false, 'k:in:3'],
    ]);
  });

  it('a trailing input-transcription chunk stays with the answer and does not split or interrupt the AI turn', () => {
    const out = [];
    const acc = createTranscriptAccumulator({ keyPrefix: 'k', onUtterance: (u) => out.push(u) });
    acc.addInput('I would add an index');
    acc.addOutput('Good. Which ');
    acc.addInput(' on the user id.'); // late chunk of the SAME answer, transcribed after Shristi started
    acc.addOutput('columns would you index?');
    acc.turnComplete();
    expect(rows(out)).toEqual([
      ['CANDIDATE', 'I would add an index on the user id.', false, 'k:in:1'],
      ['AI', 'Good. Which columns would you index?', false, 'k:out:2'],
    ]);
  });

  it('candidate speech that starts during AI speech is ordered after it', () => {
    const out = [];
    const acc = createTranscriptAccumulator({ keyPrefix: 'k', onUtterance: (u) => out.push(u) });
    acc.addOutput('Let us move to databases. ');
    acc.addInput('Okay', true); // starts after the AI utterance began
    acc.addOutput('How do indexes work?');
    acc.turnComplete();
    expect(rows(out)).toEqual([
      ['AI', 'Let us move to databases.', false, 'k:out:1'],
      ['CANDIDATE', 'Okay', false, 'k:in:2'],
      ['AI', 'How do indexes work?', false, 'k:out:3'],
    ]);
  });
});

// ---------------------------------------------------------------- sync queue
describe('M5 sync queue', () => {
  it('runs tasks strictly in order', async () => {
    const q = createM5SyncQueue({ sleep: async () => {} });
    const order = [];
    const slow = q.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('transcript');
    });
    const fast = q.enqueue(async () => order.push('tool'));
    await Promise.all([slow, fast]);
    expect(order).toEqual(['transcript', 'tool']);
  });

  it('retries transient failures but not 4xx, and keeps the chain alive', async () => {
    const q = createM5SyncQueue({ sleep: async () => {} });
    let calls = 0;
    await expect(
      q.enqueue(async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('503'), { response: { status: 503 } });
        return 'ok';
      })
    ).resolves.toBe('ok');
    expect(calls).toBe(3);
    let badCalls = 0;
    await expect(
      q.enqueue(async () => {
        badCalls += 1;
        throw Object.assign(new Error('400'), { response: { status: 400 } });
      })
    ).rejects.toThrow('400');
    expect(badCalls).toBe(1);
    await expect(q.enqueue(async () => 'after')).resolves.toBe('after');
  });
});

// ---------------------------------------------------------------- live client
const makeFakeSdk = () => {
  const sessions = [];
  const factory = vi.fn(async () => ({
    live: {
      connect: vi.fn(async ({ config, callbacks }) => {
        const s = {
          config,
          callbacks,
          sendClientContent: vi.fn(),
          sendRealtimeInput: vi.fn(),
          sendToolResponse: vi.fn(),
          close: vi.fn(),
        };
        sessions.push(s);
        return s;
      }),
    },
  }));
  return { factory, sessions };
};

const makeApi = () => ({
  issueLiveToken: vi.fn(async (_id, { reconnect }) => ({
    token: 'auth_tokens/x',
    model: 'gemini-4-live',
    apiVersion: 'v1beta',
    clientConfig: { responseModalities: ['AUDIO'] },
    controlMessage: reconnect ? 'RESTORE' : 'START',
  })),
  executeLiveTool: vi.fn(async (_id, { name }) => ({ approved: true, name })),
  persistLiveTurn: vi.fn(async () => ({ persisted: true })),
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('GeminiLiveClient', () => {
  it('connects once with the ephemeral token, sends the START control message and streams audio', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    const states = [];
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory, onStateChange: (s) => states.push(s) });
    await Promise.all([client.connect({ consentGranted: true }), client.connect({ consentGranted: true })]);
    expect(api.issueLiveToken).toHaveBeenCalledTimes(1);
    expect(sdk.sessions).toHaveLength(1);
    expect(sdk.factory).toHaveBeenCalledWith({ token: 'auth_tokens/x', apiVersion: 'v1beta' });
    expect(sdk.sessions[0].sendClientContent).toHaveBeenCalledWith({
      turns: [{ role: 'user', parts: [{ text: 'START' }] }],
      turnComplete: true,
    });
    client.sendAudio('AAAA');
    expect(sdk.sessions[0].sendRealtimeInput).toHaveBeenCalledWith({ audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=16000' } });
    expect(states).toEqual([VOICE_STATES.CONNECTING, VOICE_STATES.CONNECTED, VOICE_STATES.LISTENING]);
  });

  it('persists the transcript before executing the tool, then responds with the call id', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    const order = [];
    api.persistLiveTurn.mockImplementation(async (_id, u) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`turn:${u.speaker}`);
    });
    api.executeLiveTool.mockImplementation(async (_id, { name }) => {
      order.push(`tool:${name}`);
      return { approved: true };
    });
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ serverContent: { inputTranscription: { text: 'My answer.' } } });
    onmessage({ toolCall: { functionCalls: [{ id: 'c1', name: 'advance_question', args: { questionId: 'q1' } }] } });
    onmessage({ toolCall: { functionCalls: [{ id: 'c1', name: 'advance_question', args: { questionId: 'q1' } }] } }); // duplicate
    await client.queue.drain();
    await flush();
    expect(order).toEqual(['turn:CANDIDATE', 'tool:advance_question']);
    expect(api.executeLiveTool).toHaveBeenCalledTimes(1);
    expect(sdk.sessions[0].sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ id: 'c1', name: 'advance_question', response: { approved: true } }],
    });
  });

  it('lets Shristi continue when a silent note was her only response to an answer (no stall)', async () => {
    const sdk = makeFakeSdk();
    const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ serverContent: { inputTranscription: { text: 'I built a face recognition scanner.' } } });
    onmessage({ toolCall: { functionCalls: [{ id: 'n1', name: 'record_answer_insights', args: { questionId: 'q1', summary: 's' } }] } });
    await client.queue.drain();
    await flush();
    expect(sdk.sessions[0].sendToolResponse.mock.calls[0][0].functionResponses[0].scheduling).toBe('WHEN_IDLE');
  });

  it('keeps the note silent when Shristi already took her next step', async () => {
    const sdk = makeFakeSdk();
    const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ serverContent: { inputTranscription: { text: 'My answer.' } } });
    onmessage({
      toolCall: {
        functionCalls: [
          { id: 'n1', name: 'record_answer_insights', args: { questionId: 'q1', summary: 's' } },
          { id: 'f1', name: 'request_follow_up', args: { questionId: 'q1', followUpText: 'Why FaceNet?' } },
        ],
      },
    });
    await client.queue.drain();
    await flush();
    const note = sdk.sessions[0].sendToolResponse.mock.calls.map((c) => c[0].functionResponses[0]).find((r) => r.id === 'n1');
    expect(note.scheduling).toBe('SILENT');
  });

  it('nudges Shristi (at most twice per answer) when her turn ends without a word after the candidate spoke', async () => {
    vi.useFakeTimers();
    try {
      const sdk = makeFakeSdk();
      const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory });
      await client.connect({ consentGranted: true });
      const s = sdk.sessions[0];
      const nudges = () => s.sendClientContent.mock.calls.filter((c) => c[0].turns[0].parts[0].text === STALL_NUDGE_MESSAGE).length;
      s.callbacks.onmessage({ serverContent: { inputTranscription: { text: 'My answer.' } } });
      for (let i = 0; i < 3; i += 1) {
        s.callbacks.onmessage({ serverContent: { turnComplete: true } });
        await vi.advanceTimersByTimeAsync(5100);
      }
      expect(nudges()).toBe(2);
      // Shristi speaks: no more nudges for this answer.
      s.callbacks.onmessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AAA=', mimeType: 'audio/pcm;rate=24000' } }] } } });
      s.callbacks.onmessage({ serverContent: { turnComplete: true } });
      await vi.advanceTimersByTimeAsync(5100);
      expect(nudges()).toBe(2);
      // A healthy reply never triggers a nudge.
      s.callbacks.onmessage({ serverContent: { inputTranscription: { text: 'Second answer.' } } });
      s.callbacks.onmessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AAA=', mimeType: 'audio/pcm;rate=24000' } }] } } });
      s.callbacks.onmessage({ serverContent: { turnComplete: true } });
      await vi.advanceTimersByTimeAsync(5100);
      expect(nudges()).toBe(2);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells Shristi not to repeat a follow-up she already said before approval came back', async () => {
    const sdk = makeFakeSdk();
    const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    const followUpText = 'Why did you choose face embeddings over other methods, and how did you handle performance?';
    onmessage({ serverContent: { inputTranscription: { text: 'My answer.' } } });
    onmessage({ serverContent: { outputTranscription: { text: 'Solid foundation. Why did you choose face embeddings over other' } } });
    onmessage({ serverContent: { outputTranscription: { text: ' methods, and how did you handle performance?' } } });
    onmessage({ toolCall: { functionCalls: [{ id: 'f1', name: 'request_follow_up', args: { questionId: 'q1', followUpText } }] } });
    await client.queue.drain();
    await flush();
    const sent = sdk.sessions[0].sendToolResponse.mock.calls[0][0].functionResponses[0].response;
    expect(sent.alreadyAsked).toBe(true);
    expect(sent.guidance).toMatch(/Do not repeat/);
  });

  it('matches already-spoken text fuzzily and ignores unrelated speech', () => {
    expect(alreadySaid('thanks. how did you handle the rate limits from the drive api', 'How did you handle rate limits from the Google Drive API?')).toBe(true);
    expect(alreadySaid('Thanks for sharing that.', 'How did you handle rate limits from the Google Drive API?')).toBe(false);
    expect(alreadySaid('anything', 'Why?')).toBe(false);
  });

  it('does not answer cancelled tool calls', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    let release;
    api.executeLiveTool.mockImplementation(() => new Promise((r) => (release = () => r({ approved: true }))));
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ toolCall: { functionCalls: [{ id: 'c9', name: 'request_follow_up', args: {} }] } });
    await flush();
    onmessage({ toolCallCancellation: { ids: ['c9'] } });
    release();
    await client.queue.drain();
    await flush();
    expect(sdk.sessions[0].sendToolResponse).not.toHaveBeenCalled();
  });

  it('turns a server error into a guidance response instead of leaving the model waiting', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    api.executeLiveTool.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 409, data: { code: 'VOICE_PROVIDER_CONFLICT' } } }));
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ toolCall: { functionCalls: [{ id: 'e1', name: 'advance_question', args: {} }] } });
    await client.queue.drain();
    await flush();
    const sent = sdk.sessions[0].sendToolResponse.mock.calls[0][0].functionResponses[0];
    expect(sent.id).toBe('e1');
    expect(sent.response.approved).toBe(false);
    expect(sent.response.error).toBe('VOICE_PROVIDER_CONFLICT');
  });

  it('reports barge-in and suppresses audio after a manual interrupt until the turn ends', async () => {
    const sdk = makeFakeSdk();
    const onAudio = vi.fn();
    const onInterrupted = vi.fn();
    const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory, onAudio, onInterrupted });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'a1' } }] } } });
    expect(client.state).toBe(VOICE_STATES.SPEAKING);
    onmessage({ serverContent: { interrupted: true } });
    expect(onInterrupted).toHaveBeenCalledWith({ manual: false });
    client.interrupt();
    onmessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'a2' } }] } } });
    expect(onAudio).toHaveBeenCalledTimes(1);
    onmessage({ serverContent: { turnComplete: true } });
    onmessage({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'a3' } }] } } });
    expect(onAudio).toHaveBeenCalledTimes(2);
  });

  it('reconnects with the in-memory resumption handle after an unexpected close', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true } });
    sdk.sessions[0].callbacks.onclose({ reason: 'network' });
    await vi.waitFor(() => expect(sdk.sessions).toHaveLength(2));
    expect(sdk.sessions[1].config.sessionResumption).toEqual({ handle: 'handle-1' });
    expect(api.issueLiveToken).toHaveBeenLastCalledWith('s1', { reconnect: true });
    expect(sdk.sessions[1].sendClientContent).not.toHaveBeenCalled(); // resumed: no RESTORE needed
    expect(client.state).toBe(VOICE_STATES.CONNECTED);
  });

  it('falls back to a fresh token plus RESTORE context when resumption fails', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ sessionResumptionUpdate: { newHandle: 'stale', resumable: true } });
    let attempt = 0;
    sdk.factory.mockImplementation(async () => ({
      live: {
        connect: vi.fn(async ({ config, callbacks }) => {
          attempt += 1;
          if (config.sessionResumption) throw new Error('invalid handle');
          const s = { config, callbacks, sendClientContent: vi.fn(), sendRealtimeInput: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn() };
          sdk.sessions.push(s);
          return s;
        }),
      },
    }));
    sdk.sessions[0].callbacks.onclose({});
    await vi.waitFor(() => expect(sdk.sessions).toHaveLength(2));
    expect(attempt).toBe(2);
    expect(sdk.sessions[1].sendClientContent).toHaveBeenCalledWith({ turns: [{ role: 'user', parts: [{ text: 'RESTORE' }] }], turnComplete: true });
  });

  it('pause closes the socket without reconnecting; disconnect clears the handle', async () => {
    const sdk = makeFakeSdk();
    const client = new GeminiLiveClient({ sessionId: 's1', api: makeApi(), sdkFactory: sdk.factory });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ sessionResumptionUpdate: { newHandle: 'h', resumable: true } });
    client.pauseLocal();
    sdk.sessions[0].callbacks.onclose({});
    await flush();
    expect(client.state).toBe(VOICE_STATES.PAUSED);
    expect(sdk.sessions).toHaveLength(1);
    client.sendAudio('AAAA');
    expect(sdk.sessions[0].sendRealtimeInput).not.toHaveBeenCalled();
    await client.disconnect();
    expect(client.resumptionHandle).toBe(null);
  });
});

describe('GeminiLiveClient transcript durability (audit V-4)', () => {
  const instantQueue = () => createM5SyncQueue({ maxAttempts: 1, sleep: async () => {} });

  it('keeps a transcript write that failed (network) and sends it on tab close', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    api.persistLiveTurn.mockRejectedValue(new Error('network down'));
    api.persistLiveTurnOnUnload = vi.fn(() => true);
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory, syncQueue: instantQueue() });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ serverContent: { inputTranscription: { text: 'My answer.' } } });
    client.transcripts.flushAll();
    await client.queue.drain();
    await flush();
    expect(client.unsynced.size).toBe(1);
    expect(client.flushOnPageHide()).toBe(1);
    const [, payload] = api.persistLiveTurnOnUnload.mock.calls[0];
    expect(payload.text).toBe('My answer.');
    expect(payload.idempotencyKey).toBeTruthy();
    clearTimeout(client.unsyncedTimer);
  });

  it('forgets a write M5 rejected (4xx) and clears confirmed ones', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    const rejected = Object.assign(new Error('bad'), { response: { status: 400 } });
    api.persistLiveTurn.mockRejectedValueOnce(rejected).mockResolvedValue({ persisted: true });
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory, syncQueue: instantQueue() });
    await client.connect({ consentGranted: true });
    const { onmessage } = sdk.sessions[0].callbacks;
    onmessage({ serverContent: { inputTranscription: { text: 'First.' } } });
    client.transcripts.flushAll();
    onmessage({ serverContent: { outputTranscription: { text: 'Second.' } } });
    client.transcripts.flushAll();
    await client.queue.drain();
    await flush();
    expect(client.unsynced.size).toBe(0);
    expect(client.unsyncedTimer).toBe(null);
  });

  it('retries a failed write on disconnect before closing', async () => {
    const sdk = makeFakeSdk();
    const api = makeApi();
    api.persistLiveTurn.mockRejectedValueOnce(new Error('network down')).mockResolvedValue({ persisted: true });
    const client = new GeminiLiveClient({ sessionId: 's1', api, sdkFactory: sdk.factory, syncQueue: instantQueue() });
    await client.connect({ consentGranted: true });
    sdk.sessions[0].callbacks.onmessage({ serverContent: { inputTranscription: { text: 'Answer.' } } });
    client.transcripts.flushAll();
    await client.queue.drain();
    await flush();
    expect(client.unsynced.size).toBe(1);
    await client.disconnect();
    await flush();
    expect(api.persistLiveTurn).toHaveBeenCalledTimes(2);
    expect(client.unsynced.size).toBe(0);
  });
});
