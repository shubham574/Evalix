import React, { useEffect } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { AlertCircle, Lightbulb, Loader2, Mic, PhoneOff, Square, Volume2, VolumeX } from 'lucide-react';
import { EvalixOrb } from '@/components/ui/EvalixOrb';
import { OceanBackdrop } from '@/components/start/OceanShell';
import { cn } from '@/lib/utils';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05313a]';
const ROUND =
  'inline-flex items-center justify-center rounded-full bg-white/[0.08] text-white ring-1 ring-inset ring-white/15 backdrop-blur-md ' +
  'transition-colors duration-200 hover:bg-white/[0.15] disabled:pointer-events-none disabled:opacity-40 ' + FOCUS;

/**
 * Full-screen shell for the live interview: takes over the whole page (and the screen, when the
 * browser allows fullscreen) with the deep-water backdrop and a slim top bar.
 */
export const ImmersiveShell = React.forwardRef(({ title, right, children, className }, ref) => (
  <div
    ref={ref}
    className={cn('dark theme-ocean fixed inset-0 z-[70] flex flex-col overflow-hidden bg-[#03222a] font-body text-white', className)}
  >
    <OceanBackdrop />
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_50%_at_50%_55%,rgba(125,240,166,0.10),transparent_70%)]" />
    <header className="relative z-10 flex items-center justify-between gap-3 px-[max(16px,env(safe-area-inset-left))] pt-[max(14px,env(safe-area-inset-top))] sm:px-8 sm:pt-6">
      <div className="min-w-0">
        <p className="font-display text-[20px] font-semibold tracking-[-0.04em]">Evalix</p>
        {title && <p className="truncate font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/75">{title}</p>}
      </div>
      <div className="flex items-center gap-2">{right}</div>
    </header>
    <div className="relative z-10 flex min-h-0 flex-1 flex-col">{children}</div>
    <div aria-hidden="true" className="evx-grain pointer-events-none absolute inset-0 opacity-[0.05]" />
  </div>
));
ImmersiveShell.displayName = 'ImmersiveShell';

/** Concentric ripples behind the orb: wide and slow while Shristi talks, mint and quick while you do. */
const Ripples = ({ mode }) => {
  const reduce = useReducedMotion();
  if (reduce || mode === 'idle') return null;
  const tone = mode === 'listening' ? 'border-[#7DF0A6]/45' : mode === 'speaking' ? 'border-white/35' : 'border-[#8FE3E6]/25';
  const dur = mode === 'listening' ? 1.8 : mode === 'speaking' ? 2.6 : 3.4;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0">
      {[0, 1, 2].map((i) => (
        <motion.span
          key={`${mode}-${i}`}
          className={cn('absolute inset-0 rounded-full border', tone)}
          initial={{ scale: 0.85, opacity: 0 }}
          animate={{ scale: [0.85, 1.9], opacity: [0.8, 0] }}
          transition={{ duration: dur, repeat: Infinity, delay: (i * dur) / 3, ease: 'easeOut' }}
        />
      ))}
    </div>
  );
};

const STATUS = {
  speaking: ['Shristi is', 'speaking.'],
  listening: ['I’m', 'listening.'],
  evaluating: ['Thinking it', 'through.'],
  idle: ['Your', 'turn.'],
};

/**
 * Voice-only interview room. Nothing to read and nothing to type: Shristi talks, you answer out loud.
 * The prompt text is still announced to screen readers through a polite live region.
 */
const ImmersiveVoiceStage = React.forwardRef(
  (
    {
      role,
      questionIndex,
      totalQuestions,
      isSmallTalkPhase,
      orbState,
      isSpeaking,
      isRecording,
      isThinking,
      isTranscribing,
      isSubmitting,
      isMuted,
      elapsed,
      recorderError,
      noSpeechHint,
      srPrompt,
      onToggleRecording,
      onHint,
      onToggleMute,
      onEnd,
    },
    ref
  ) => {
    const busy = isSpeaking || isSubmitting || isTranscribing || isThinking;
    const micDisabled = !isRecording && busy;
    const mode = isRecording ? 'listening' : isSpeaking ? 'speaking' : isThinking || isTranscribing || isSubmitting ? 'evaluating' : 'idle';
    const [lead, accent] = STATUS[mode];

    // Space bar = the mic button, unless a control already has focus.
    useEffect(() => {
      const onKey = (e) => {
        if (e.code !== 'Space' || e.repeat) return;
        const tag = document.activeElement?.tagName;
        if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault();
        if (!micDisabled) onToggleRecording();
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [micDisabled, onToggleRecording]);

    const dots = Math.max(1, Math.min(totalQuestions || 1, 12));

    return (
      <ImmersiveShell
        ref={ref}
        title={role}
        right={
          <>
            <span className="hidden h-10 items-center gap-2 rounded-full bg-white/[0.06] px-4 font-mono text-[13px] tabular-nums text-white/80 ring-1 ring-inset ring-white/12 sm:inline-flex">
              <span className="size-1.5 animate-pulse rounded-full bg-[#7DF0A6] motion-reduce:animate-none" />
              {elapsed}
            </span>
            <button
              type="button"
              onClick={onEnd}
              className={cn(
                'inline-flex h-10 items-center gap-2 rounded-full bg-[#FF9B8F]/15 px-4 text-[14px] font-medium text-[#FFD2CB] ring-1 ring-inset ring-[#FF9B8F]/35 transition-colors hover:bg-[#FF9B8F]/25',
                FOCUS
              )}
            >
              <PhoneOff className="size-4" /> <span>End</span>
            </button>
          </>
        }
      >
        {/* Progress through the interview, as dots. */}
        <div className="mt-4 flex justify-center sm:mt-2" aria-label={isSmallTalkPhase ? 'Warm-up' : `Question ${questionIndex + 1} of ${totalQuestions}`} role="img">
          <div className="flex items-center gap-1.5">
            {Array.from({ length: dots }).map((_, i) => (
              <span
                key={i}
                className={cn(
                  'h-1.5 rounded-full transition-all duration-500',
                  !isSmallTalkPhase && i < questionIndex ? 'w-5 bg-[#7DF0A6]/70' : !isSmallTalkPhase && i === questionIndex ? 'w-9 bg-white' : 'w-1.5 bg-white/25'
                )}
              />
            ))}
          </div>
        </div>

        {/* The presence */}
        <div className="flex flex-1 flex-col items-center justify-center px-6">
          <div className="relative flex size-[min(62vw,340px)] items-center justify-center">
            <Ripples mode={mode} />
            <motion.div
              animate={mode === 'speaking' ? { scale: [1, 1.05, 1] } : mode === 'listening' ? { scale: [1, 1.03, 1] } : { scale: 1 }}
              transition={{ duration: mode === 'speaking' ? 1.6 : 1.1, repeat: mode === 'idle' || mode === 'evaluating' ? 0 : Infinity, ease: 'easeInOut' }}
              className="relative scale-[1.15] sm:scale-[1.6]"
            >
              <EvalixOrb state={orbState} size="xl" />
            </motion.div>
          </div>
          <motion.p
            key={mode}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="mt-10 text-center font-display text-[clamp(2rem,6vw,3.6rem)] font-medium leading-none tracking-[-0.045em] sm:mt-14"
            aria-hidden="true"
          >
            {lead} <span className="font-serif font-normal italic tracking-[-0.02em] text-[#C6F8D5]">{accent}</span>
          </motion.p>
          {recorderError && (
            <p role="alert" className="mt-6 inline-flex items-center gap-2 rounded-full bg-[#FF9B8F]/12 px-4 py-2 text-[13px] text-[#FFD2CB] ring-1 ring-inset ring-[#FF9B8F]/30">
              <AlertCircle className="size-4 shrink-0" /> {recorderError}
            </p>
          )}
          {!recorderError && isRecording && noSpeechHint && (
            <p role="status" className="mt-6 inline-flex max-w-md items-center gap-2 rounded-full bg-white/10 px-4 py-2 text-[13px] text-white/85 ring-1 ring-inset ring-white/20">
              <AlertCircle className="size-4 shrink-0" /> I can&apos;t hear anything yet. Check your microphone isn&apos;t muted, then speak.
            </p>
          )}
          {!recorderError && isRecording && !noSpeechHint && (
            <p className="mt-5 text-[13px] text-white/55">Just pause when you&apos;re done. I&apos;ll pick it up from there.</p>
          )}
        </div>

        {/* Screen-reader transcript of what Shristi asked; nothing is shown on screen. */}
        <p className="sr-only" aria-live="polite">{srPrompt}</p>
        <p className="sr-only" aria-live="assertive">{isRecording ? 'Recording your answer' : ''}</p>

        {/* Controls */}
        <div className="flex items-center justify-center gap-5 px-6 pb-[max(28px,env(safe-area-inset-bottom))] sm:gap-8 sm:pb-12">
          <button
            type="button"
            onClick={onHint}
            disabled={isSmallTalkPhase || busy || isRecording}
            aria-label="Ask Shristi for a hint"
            title="Ask for a hint"
            className={cn(ROUND, 'size-14')}
          >
            <Lightbulb className="size-5" />
          </button>

          <div className="relative">
            {isRecording && (
              <motion.span
                aria-hidden="true"
                className="absolute inset-0 rounded-full bg-[#7DF0A6]/35"
                animate={{ scale: [1, 1.35], opacity: [0.7, 0] }}
                transition={{ duration: 1.4, repeat: Infinity, ease: 'easeOut' }}
              />
            )}
            <button
              type="button"
              onClick={onToggleRecording}
              disabled={micDisabled}
              aria-label={isRecording ? 'Finish answer' : 'Start answering'}
              aria-pressed={isRecording}
              className={cn(
                'relative inline-flex size-[88px] items-center justify-center rounded-full shadow-[0_24px_50px_-18px_rgba(0,0,0,0.7)] transition-[transform,background-color] duration-200 sm:size-24',
                'hover:scale-[1.04] active:scale-[0.97] disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none motion-reduce:hover:scale-100',
                isRecording ? 'bg-[#7DF0A6] text-[#05313a]' : 'bg-white text-[#0B4A55]',
                FOCUS
              )}
            >
              {isTranscribing || isSubmitting ? (
                <Loader2 className="size-8 animate-spin motion-reduce:animate-none" />
              ) : isRecording ? (
                <Square className="size-7 fill-current" />
              ) : (
                <Mic className="size-8" />
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={onToggleMute}
            aria-label={isMuted ? 'Unmute Shristi' : 'Mute Shristi'}
            aria-pressed={isMuted}
            title={isMuted ? 'Unmute Shristi' : 'Mute Shristi'}
            className={cn(ROUND, 'size-14', isMuted && 'bg-[#FF9B8F]/15 text-[#FFD2CB] ring-[#FF9B8F]/35')}
          >
            {isMuted ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}
          </button>
        </div>
        <p className="-mt-4 pb-4 text-center font-mono text-[11px] uppercase tracking-[0.18em] text-white/40 sm:-mt-6 sm:pb-6" aria-hidden="true">
          {isRecording ? 'Tap to finish' : micDisabled ? '\u00a0' : 'Tap or press space to answer'}
        </p>
      </ImmersiveShell>
    );
  }
);
ImmersiveVoiceStage.displayName = 'ImmersiveVoiceStage';

export default ImmersiveVoiceStage;
