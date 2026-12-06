import { useEffect, useRef } from 'react';
import { FiMic, FiMicOff, FiPause, FiPlay, FiSquare, FiSkipForward } from 'react-icons/fi';
import { VOICE_STATES, VOICE_STATE_LABELS } from '../../../services/geminiLive/voiceStates';

const STATE_COLORS = {
  IDLE: '#6B6B6B',
  CONNECTING: '#FBBF24',
  CONNECTED: '#1D9E4B',
  LISTENING: '#1D9E4B',
  PROCESSING: '#60A5FA',
  SPEAKING: '#FF6B35',
  INTERRUPTED: '#FBBF24',
  PAUSED: '#B5AFA6',
  RECONNECTING: '#FBBF24',
  ERROR: '#F87171',
  COMPLETED: '#1D9E4B',
};

export const ConnectionStatus = ({ state }) => (
  <div
    role="status"
    aria-live="polite"
    className="flex items-center gap-2 px-3 py-1.5 rounded-[10px] bg-bg-surface border border-border-subtle text-xs font-mono text-text-primary"
  >
    <span
      className={`inline-block w-2 h-2 rounded-full ${
        [VOICE_STATES.CONNECTING, VOICE_STATES.RECONNECTING, VOICE_STATES.PROCESSING].includes(state) ? 'animate-pulse' : ''
      }`}
      style={{ backgroundColor: STATE_COLORS[state] || '#6B6B6B' }}
    />
    <span>{VOICE_STATE_LABELS[state] || state}</span>
  </div>
);

/** Two level bars: candidate mic and Shristi output. */
export const InterviewAudioVisualizer = ({ micLevel = 0, outputLevel = 0, state }) => {
  const bars = 16;
  const level = state === VOICE_STATES.SPEAKING ? outputLevel : micLevel;
  const color = state === VOICE_STATES.SPEAKING ? '#FF6B35' : '#1D9E4B';
  return (
    <div className="flex items-end justify-center gap-1 h-16" aria-hidden="true">
      {Array.from({ length: bars }).map((_, i) => {
        const shape = 0.35 + 0.65 * Math.sin((Math.PI * (i + 0.5)) / bars);
        const h = Math.max(4, Math.round(64 * Math.min(1, level * shape * 1.6)));
        return <span key={i} className="w-1.5 rounded-full transition-[height] duration-75" style={{ height: h, backgroundColor: color }} />;
      })}
    </div>
  );
};

export const LiveTranscript = ({ transcript, partial }) => {
  const endRef = useRef(null);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [transcript, partial]);
  const row = (key, speaker, text, { pending = false, interrupted = false } = {}) => (
    <div key={key} className={`flex ${speaker === 'AI' ? 'justify-start' : 'justify-end'}`}>
      <div
        className={`max-w-[80%] px-3.5 py-2.5 rounded-[12px] text-sm leading-relaxed ${
          speaker === 'AI' ? 'bg-bg-surface border border-border-subtle text-text-primary' : 'bg-mint border border-[#1D9E4B]/30 text-text-primary'
        } ${pending ? 'opacity-70 italic' : ''}`}
      >
        <p className="text-[10px] font-mono uppercase text-text-secondary mb-1">
          {speaker === 'AI' ? 'Shristi' : 'You'}
          {interrupted ? ' · interrupted' : ''}
        </p>
        {text}
      </div>
    </div>
  );
  return (
    <div className="flex-1 min-h-0 overflow-y-auto space-y-2.5 pr-1" aria-label="Interview transcript" aria-live="polite">
      {transcript.map((t) => row(t.id, t.speaker, t.text, { interrupted: t.interrupted }))}
      {partial.AI && row('partial-ai', 'AI', partial.AI, { pending: true })}
      {partial.CANDIDATE && row('partial-c', 'CANDIDATE', partial.CANDIDATE, { pending: true })}
      <div ref={endRef} />
    </div>
  );
};

const ControlButton = ({ onClick, disabled, label, children, danger = false, active = false }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    title={label}
    aria-label={label}
    className={`px-3.5 py-2 rounded-[10px] border text-xs font-mono flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
      danger
        ? 'bg-[#F87171]/15 border-[#F87171]/40 text-[#F87171] hover:bg-[#F87171]/25'
        : active
        ? 'bg-[#FBBF24]/15 border-[#FBBF24]/40 text-[#FBBF24]'
        : 'bg-bg-surface border-border-subtle text-text-primary hover:border-text-primary/40'
    }`}
  >
    {children}
    <span className="hidden sm:inline">{label}</span>
  </button>
);

export const VoiceControls = ({ state, isMuted, onPause, onResume, onToggleMute, onInterrupt, onEnd }) => {
  const live = ![VOICE_STATES.IDLE, VOICE_STATES.COMPLETED, VOICE_STATES.ERROR, VOICE_STATES.CONNECTING].includes(state);
  const paused = state === VOICE_STATES.PAUSED;
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {paused ? (
        <ControlButton onClick={onResume} label="Resume">
          <FiPlay size={14} />
        </ControlButton>
      ) : (
        <ControlButton onClick={onPause} disabled={!live} label="Pause">
          <FiPause size={14} />
        </ControlButton>
      )}
      <ControlButton onClick={onToggleMute} disabled={!live || paused} label={isMuted ? 'Unmute mic' : 'Mute mic'} active={isMuted}>
        {isMuted ? <FiMicOff size={14} /> : <FiMic size={14} />}
      </ControlButton>
      <ControlButton onClick={onInterrupt} disabled={state !== VOICE_STATES.SPEAKING} label="Interrupt">
        <FiSkipForward size={14} />
      </ControlButton>
      <ControlButton onClick={onEnd} disabled={state === VOICE_STATES.COMPLETED} label="End interview" danger>
        <FiSquare size={14} />
      </ControlButton>
    </div>
  );
};
