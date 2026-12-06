import { useCallback, useState } from 'react';
import { useGeminiLive } from '../../../hooks/useGeminiLive';
import { VOICE_STATES } from '../../../services/geminiLive/voiceStates';
import { ConnectionStatus, InterviewAudioVisualizer, LiveTranscript, VoiceControls } from './LiveVoiceParts';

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
