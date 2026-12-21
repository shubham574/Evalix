import { useCallback, useEffect, useRef, useState } from 'react';
import { evalixV1 } from '../api/evalixV1';
import { GeminiLiveClient } from '../services/geminiLive/geminiLiveClient';
import { VOICE_STATES } from '../services/geminiLive/voiceStates';
import { useLiveMicrophone } from './useLiveMicrophone';
import { useLiveAudioPlayback } from './useLiveAudioPlayback';

const MAX_TRANSCRIPT_ITEMS = 200;

/**
 * Composes the Live client, microphone and playback for one interview session.
 * The client instance is created once per sessionId and kept in a ref (no duplicate sockets).
 */
export const useGeminiLive = ({ sessionId, onCompleted, onFallback } = {}) => {
  const [state, setState] = useState(VOICE_STATES.IDLE);
  const [transcript, setTranscript] = useState([]);
  const [partial, setPartial] = useState({ CANDIDATE: '', AI: '' });
  const [error, setError] = useState(null);
  const [metrics, setMetrics] = useState({});
  const [toolActivity, setToolActivity] = useState(null);
  const clientRef = useRef(null);
  const onCompletedRef = useRef(onCompleted);
  const onFallbackRef = useRef(onFallback);

  useEffect(() => {
    onCompletedRef.current = onCompleted;
    onFallbackRef.current = onFallback;
  }, [onCompleted, onFallback]);

  const playback = useLiveAudioPlayback({ onIdle: () => clientRef.current?.playbackIdle() });
  const mic = useLiveMicrophone({ onChunk: (b64) => clientRef.current?.sendAudio(b64) });
  const stopMic = mic.stop;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  const getClient = useCallback(() => {
    if (clientRef.current && clientRef.current.sessionId === sessionId) return clientRef.current;
    clientRef.current = new GeminiLiveClient({
      sessionId,
      api: evalixV1,
      onStateChange: (s) => {
        setState(s);
        if (s === VOICE_STATES.COMPLETED) onCompletedRef.current?.();
      },
      onAudio: (b64, mime) => playbackRef.current.enqueueBase64(b64, mime),
      onInterrupted: () => playbackRef.current.clear(),
      onTranscript: (t) => {
        if (t.final) {
          setPartial((p) => ({ ...p, [t.speaker]: '' }));
          setTranscript((list) =>
            [...list, { id: t.idempotencyKey, speaker: t.speaker, text: t.text, interrupted: t.interrupted }].slice(-MAX_TRANSCRIPT_ITEMS)
          );
        } else {
          setPartial((p) => ({ ...p, [t.speaker]: t.text }));
        }
      },
      onToolActivity: (a) => setToolActivity(a),
      onError: (e) => {
        if (!e.soft) setError(e);
      },
      onMetric: (name, value) => setMetrics((m) => (m[name] != null && name !== 'toolLatency' ? m : { ...m, [name]: Math.round(value) })),
    });
    return clientRef.current;
  }, [sessionId]);

  const connect = useCallback(
    async ({ consentGranted }) => {
      setError(null);
      await playback.unlock(); // inside the user's click: satisfies autoplay policy
      const client = getClient();
      await client.connect({ consentGranted });
      try {
        await mic.start();
      } catch (err) {
        // No microphone (denied / missing): do not leave a billed Live socket open (audit V-5).
        await client.disconnect().catch(() => {});
        clientRef.current = null;
        throw err;
      }
    },
    [getClient, mic, playback]
  );

  const pause = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    playback.clear();
    client.pauseLocal();
    mic.stop(); // release the device while paused (muting kept the mic open; audit V-5)
    await evalixV1.pauseSession(sessionId).catch(() => null);
  }, [mic, playback, sessionId]);

  const resume = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    await evalixV1.resumeSession(sessionId).catch(() => null);
    await client.resume();
    await mic.start();
    mic.setMuted(false);
  }, [mic, sessionId]);

  const interrupt = useCallback(() => {
    playback.clear();
    clientRef.current?.interrupt();
  }, [playback]);

  const toggleMute = useCallback(() => {
    const next = !mic.isMuted;
    mic.setMuted(next);
    if (next) clientRef.current?.endAudioStream();
  }, [mic]);

  const end = useCallback(async () => {
    const client = clientRef.current;
    playback.clear();
    mic.stop();
    if (client) await client.disconnect();
    await evalixV1.endSession(sessionId, 'CANDIDATE_ENDED').catch(() => null);
    setState(VOICE_STATES.COMPLETED);
    onCompletedRef.current?.();
  }, [mic, playback, sessionId]);

  /** One-way switch to the legacy STT→LLM→TTS pipeline. */
  const fallbackToLegacy = useCallback(
    async (reason = 'LIVE_VOICE_FAILURE') => {
      playback.clear();
      mic.stop();
      if (clientRef.current) await clientRef.current.disconnect();
      clientRef.current = null;
      const result = await evalixV1.fallbackToLegacyVoice(sessionId, reason);
      setState(VOICE_STATES.IDLE);
      onFallbackRef.current?.(result);
      return result;
    },
    [mic, playback, sessionId]
  );

  // Stop the mic once the interview is over, and while paused (including a pause the
  // interviewer requested through the pause_interview tool).
  useEffect(() => {
    if (state === VOICE_STATES.COMPLETED || state === VOICE_STATES.PAUSED) stopMic();
  }, [state, stopMic]);

  // Tab closing / navigating away: send unsent transcript turns with keepalive (audit V-4).
  useEffect(() => {
    const onPageHide = () => clientRef.current?.flushOnPageHide();
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  useEffect(
    () => () => {
      clientRef.current?.disconnect();
      clientRef.current = null;
    },
    []
  );

  return {
    state,
    transcript,
    partial,
    error,
    metrics,
    toolActivity,
    isMuted: mic.isMuted,
    micLevel: mic.level,
    micError: mic.error,
    micSilent: mic.inputSilent,
    micHeardVoice: mic.heardVoice,
    micLabel: mic.deviceLabel,
    switchMic: mic.switchDevice,
    outputLevel: playback.level,
    isPlaying: playback.isPlaying,
    connect,
    pause,
    resume,
    interrupt,
    toggleMute,
    end,
    fallbackToLegacy,
  };
};
