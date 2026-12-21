import { useCallback, useEffect, useRef, useState } from 'react';
import { useGeminiLive } from '../../../hooks/useGeminiLive';
import { VOICE_STATES } from '../../../services/geminiLive/voiceStates';
import { ConnectionStatus, InterviewAudioVisualizer, LiveTranscript, VoiceControls } from './LiveVoiceParts';

const LISTEN_WITHOUT_VOICE_MS = 12000;

/**
 * "We can't hear you" banner. Shown when the input is digitally silent (dead/muted device) or
 * when Shristi has been listening for a while and the mic has never picked up a voice-level
 * sound. Lets the candidate switch input device without leaving the interview.
 */
const MicCheck = ({ live }) => {
  const [devices, setDevices] = useState([]);
  const [listeningMs, setListeningMs] = useState(0);
  const lastTick = useRef(null);
  const listening = live.state === VOICE_STATES.LISTENING;

  // Accumulate listening time (only while Shristi waits for the candidate).
  useEffect(() => {
    if (!listening || live.micHeardVoice) {
      lastTick.current = null;
      return undefined;
    }
    const id = setInterval(() => {
      const now = performance.now();
      if (lastTick.current != null) setListeningMs((ms) => ms + (now - lastTick.current));
      lastTick.current = now;
    }, 1000);
    return () => clearInterval(id);
  }, [listening, live.micHeardVoice]);

  const show =
    !live.isMuted && listening && (live.micSilent || (!live.micHeardVoice && listeningMs > LISTEN_WITHOUT_VOICE_MS));

  useEffect(() => {
    if (!show || !navigator.mediaDevices?.enumerateDevices) return;
    navigator.mediaDevices
      .enumerateDevices()
      .then((list) => setDevices(list.filter((d) => d.kind === 'audioinput' && d.deviceId)))
      .catch(() => setDevices([]));
  }, [show]);

  if (!show) return null;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-[12px] border border-[#FBBF24]/40 bg-[#FBBF24]/10 p-3 text-sm text-text-primary">
      <span>
        We can&apos;t hear you{live.micLabel ? ` on “${live.micLabel}”` : ''}. Check that this microphone is not muted, or pick another one.
      </span>
      {devices.length > 1 && (
        <select
          aria-label="Microphone"
          className="rounded-[10px] border border-border-subtle bg-bg-surface px-2 py-1.5 text-sm text-text-primary"
          defaultValue=""
          onChange={(e) => {
            if (!e.target.value) return;
            setListeningMs(0);
            live.switchMic(e.target.value).catch(() => {});
          }}
        >
          <option value="">Choose a microphone…</option>
          {devices.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `Microphone ${i + 1}`}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

/**
 * Real-time speech-to-speech interview with Gemini Live. M5 stays authoritative: every
 * question change goes through server tools, and the transcript is persisted server-side for M6.
 */
export const GeminiLiveArena = ({ session, disclosure, onCompleted, onFallback }) => {
  const [consent, setConsent] = useState(false);
  const [started, setStarted] = useState(false);
  const [busy, setBusy] = useState(false);

  const live = useGeminiLive({
    sessionId: session.sessionId,
    onCompleted: () => onCompleted?.(session.sessionId),
    onFallback,
  });

  const handleStart = useCallback(async () => {
    setBusy(true);
    try {
      await live.connect({ consentGranted: consent });
      setStarted(true);
    } catch {
      /* error surfaced through live.error */
    } finally {
      setBusy(false);
    }
  }, [consent, live]);

  const handleFallback = useCallback(async () => {
    setBusy(true);
    try {
      await live.fallbackToLegacy(live.error?.code || 'CANDIDATE_REQUESTED');
    } finally {
      setBusy(false);
    }
  }, [live]);

  const showError = live.error || live.micError;

  return (
    <div className="flex flex-col flex-1 w-full max-w-4xl mx-auto gap-4 min-h-0">
      <div className="glass rounded-[24px] shadow-sm px-4 py-3 sm:px-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base sm:text-lg font-display font-normal tracking-[-0.03em] text-text-primary">{session.targetRole || 'Live interview'}</h2>
          <p className="text-xs font-mono text-text-secondary">Gemini Live voice · beta</p>
        </div>
        <ConnectionStatus state={live.state} />
      </div>

      {!started ? (
        <div className="flex flex-col items-center justify-center flex-1 gap-5 text-center">
          <p className="max-w-lg text-sm text-text-primary leading-relaxed">{disclosure}</p>
          <label className="flex items-center gap-2 text-sm text-text-secondary cursor-pointer">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            I agree to live voice processing for this interview.
          </label>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={handleStart}
              disabled={!consent || busy}
              className="px-5 py-2.5 rounded-[12px] bg-text-primary text-bg-surface font-display font-normal text-sm disabled:opacity-40 cursor-pointer"
            >
              {busy ? 'Connecting…' : 'Start live interview'}
            </button>
            <button
              type="button"
              onClick={handleFallback}
              disabled={busy}
              className="px-5 py-2.5 rounded-[12px] border border-border-subtle text-text-primary text-sm cursor-pointer"
            >
              Use standard voice
            </button>
          </div>
        </div>
      ) : (
        <>
          <InterviewAudioVisualizer micLevel={live.micLevel} outputLevel={live.outputLevel} state={live.state} />
          <MicCheck live={live} />
          <LiveTranscript transcript={live.transcript} partial={live.partial} />
          <VoiceControls
            state={live.state}
            isMuted={live.isMuted}
            onPause={live.pause}
            onResume={live.resume}
            onToggleMute={live.toggleMute}
            onInterrupt={live.interrupt}
            onEnd={live.end}
          />
        </>
      )}

      {showError && live.state !== VOICE_STATES.COMPLETED && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-[12px] bg-[#F87171]/10 border border-[#F87171]/40 text-sm text-text-primary">
          <span>{live.micError || live.error?.message}</span>
          <button type="button" onClick={handleFallback} disabled={busy} className="px-3 py-1.5 rounded-[10px] border border-[#F87171]/40 text-xs font-mono cursor-pointer">
            Switch to standard voice
          </button>
        </div>
      )}
    </div>
  );
};

export default GeminiLiveArena;
