import React, { Suspense, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, FileText, Loader2, Mic, UploadCloud } from 'lucide-react';
import { useUser } from '@clerk/clerk-react';
import toast from 'react-hot-toast';
import SEOHead from '../components/common/SEOHead';
import OceanShell from '@/components/start/OceanShell';
import { RESUME_ACCEPT, checkResumeFile, peekPendingResume, setPendingResume } from '@/components/start/startStore';
import { EASE, Float, Penguin, Sprite } from '@/components/landing/primitives';
import { INTERVIEW_TYPES, DEFAULT_INTERVIEW_TYPE } from '@/utils/constants';
import { cn } from '@/lib/utils';

const LiveInterview = React.lazy(() => import('./LiveInterview'));

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05313a]';
const GLASS = 'rounded-[30px] bg-white/[0.06] ring-1 ring-inset ring-white/12 backdrop-blur-xl shadow-[0_30px_60px_-30px_rgba(0,12,16,0.7)]';
const FIELD =
  'w-full rounded-2xl bg-[#04262e]/55 px-4 py-3.5 text-[15px] text-white placeholder:text-white/35 ring-1 ring-inset ring-white/12 ' +
  'transition-shadow focus:outline-none focus:ring-2 focus:ring-[#B9F5C9]/70';
const LABEL = 'mb-2 block font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80';
const PRIMARY_BTN =
  'inline-flex h-13 min-h-[52px] items-center justify-center gap-2 rounded-full bg-white px-7 font-display text-[16px] font-medium tracking-[-0.01em] text-[#0B4A55] ' +
  'shadow-[0_18px_40px_-18px_rgba(0,0,0,0.6)] transition-transform duration-200 hover:-translate-y-0.5 active:translate-y-0 disabled:pointer-events-none disabled:opacity-50 ' +
  'motion-reduce:transition-none motion-reduce:hover:translate-y-0 ' + FOCUS;
const GHOST_BTN =
  'inline-flex h-12 items-center justify-center gap-2 rounded-full bg-white/[0.07] px-5 text-[15px] font-medium text-white ring-1 ring-inset ring-white/15 transition-colors hover:bg-white/[0.13] ' + FOCUS;

const ROLES = ['Frontend Engineer', 'Full Stack Developer', 'Backend Engineer', 'SDE-1 (Fresher)', 'Data Analyst'];
const LEVELS = [
  { id: 'easy', label: 'Easy', sub: 'Warm, foundational, fresher-friendly' },
  { id: 'medium', label: 'Medium', sub: 'A typical mid-level loop' },
  { id: 'hard', label: 'Hard', sub: 'Senior depth and trade-offs' },
];

const Steps = ({ step }) => (
  <ol aria-label="Progress" className="flex items-center gap-2">
    {['About you', 'The job'].map((label, i) => {
      const done = i < step;
      const on = i === step;
      return (
        <li key={label} className="flex items-center gap-2">
          <span
            aria-current={on ? 'step' : undefined}
            className={cn(
              'inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] font-medium ring-1 ring-inset',
              on ? 'bg-white text-[#0B4A55] ring-white' : done ? 'bg-[#7DF0A6]/15 text-[#B9F5C9] ring-[#7DF0A6]/30' : 'bg-white/[0.05] text-white/55 ring-white/12'
            )}
          >
            <span className={cn('inline-flex size-5 items-center justify-center rounded-full font-mono text-[10px]', on ? 'bg-[#0B4A55] text-white' : done ? 'bg-[#7DF0A6] text-[#05313a]' : 'bg-white/10')}>
              {done ? <Check className="size-3" strokeWidth={3} /> : i + 1}
            </span>
            {label}
          </span>
          {i === 0 && <span aria-hidden="true" className="h-px w-5 bg-white/20" />}
        </li>
      );
    })}
  </ol>
);

/**
 * Live interview setup: two short steps (about you, then the job and difficulty), then the
 * interview takes over the whole page, voice only.
 */
const InterviewSetup = () => {
  const location = useLocation();
  const { user } = useUser();
  const fileInput = useRef(null);

  const [step, setStep] = useState(0);
  const [resumeFile, setResumeFile] = useState(() => peekPendingResume());
  const [userName, setUserName] = useState(() => user?.firstName || '');
  const [jobRole, setJobRole] = useState(location.state?.jobRole || '');
  const [interviewType, setInterviewType] = useState(DEFAULT_INTERVIEW_TYPE);
  const [jobDescription, setJobDescription] = useState(location.state?.skills || '');
  const [difficulty, setDifficulty] = useState('medium');
  const [liveVoice, setLiveVoice] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [room, setRoom] = useState(null); // the prefill the interview was launched with

  const pickResume = (f) => {
    if (!f) return;
    const err = checkResumeFile(f);
    if (err) return toast.error(err);
    setResumeFile(f);
    setPendingResume(f);
  };

  const step1Ready = Boolean(resumeFile && userName.trim() && jobRole.trim());
  const step2Ready = jobDescription.trim().length >= 30;

  const next = (e) => {
    e.preventDefault();
    if (!resumeFile) return toast.error('Add your resume to continue.');
    if (!userName.trim() || !jobRole.trim()) return toast.error('Add your name and the role you are interviewing for.');
    setStep(1);
    window.scrollTo({ top: 0 });
  };

  const begin = async (e) => {
    e.preventDefault();
    if (!step2Ready) return toast.error('Paste the job description (a few lines at least).');
    setLaunching(true);
    // Both need this click: browsers only grant fullscreen and the mic prompt from a user gesture.
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.();
    } catch {
      /* fullscreen refused: the room still covers the page */
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      setLaunching(false);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      toast.error('The live interview is voice only: allow microphone access and try again.');
      return;
    }
    setRoom({
      resumeFile,
      userName: userName.trim(),
      jobRole: jobRole.trim(),
      jobDescription: jobDescription.trim(),
      difficulty,
      interviewType,
      voiceEngine: liveVoice ? 'GEMINI_LIVE' : 'LEGACY',
      practiceMode: 'REALISTIC_MOCK',
    });
    setLaunching(false);
  };

  const exitRoom = () => {
    setRoom(null);
    setStep(1);
  };

  if (room) {
    return (
      <OceanShell>
        <SEOHead title={`Live interview · ${room.jobRole} · Evalix`} robots="noindex, nofollow" />
        <div className="mx-auto w-full max-w-[1320px] px-5 pb-24 pt-[104px] sm:px-8 sm:pt-[120px]">
          <Suspense
            fallback={
              <div role="status" className="fixed inset-0 z-[70] flex items-center justify-center gap-3 bg-[#03222a] text-white/70">
                <Loader2 className="size-5 animate-spin motion-reduce:animate-none" /> Opening the interview room…
              </div>
            }
          >
            <LiveInterview embedded immersive prefill={room} onExit={exitRoom} />
          </Suspense>
        </div>
      </OceanShell>
    );
  }

  return (
    <OceanShell>
      <SEOHead title="Live interview · Evalix" description="Set up a spoken interview with Shristi." robots="noindex, nofollow" />
      <div className="mx-auto grid w-full max-w-[1320px] gap-10 px-5 pb-24 pt-[104px] sm:px-8 sm:pt-[120px] lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-16">
        {/* Left: the pitch */}
        <div className="lg:sticky lg:top-[120px] lg:self-start">
          <motion.h1
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, ease: EASE }}
            className="font-display text-[clamp(2.6rem,7vw,5.25rem)] font-medium leading-[0.94] tracking-[-0.05em] [text-shadow:0_2px_24px_rgba(3,30,36,0.35)]"
          >
            Talk it through
            <br />
            <span className="font-serif font-normal italic tracking-[-0.03em] text-[#C6F8D5]">with Shristi.</span>
          </motion.h1>
          <p className="mt-5 max-w-[480px] text-[16px] leading-relaxed text-white/75 sm:text-[17px]">
            A spoken interview built from your resume and the job. Shristi asks, listens and follows up. No typing, no script:
            just you and your answers, then feedback by competency.
          </p>
          <div className="mt-8">
            <Steps step={step} />
          </div>
          <div aria-hidden="true" className="relative mt-12 hidden h-[180px] lg:block">
            <Float dur={8} lift={-10} r0={-6} r1={5} className="absolute left-0 top-0 w-[150px]">
              <Sprite piece="otter" className="w-full drop-shadow-[0_24px_24px_rgba(0,20,26,0.45)]" />
            </Float>
            <Float dur={6.5} lift={-12} r0={5} r1={-4} delay={-2} className="absolute left-[176px] top-[56px] w-[62px]">
              <Penguin className="w-full drop-shadow-[0_18px_18px_rgba(0,20,26,0.45)]" />
            </Float>
          </div>
        </div>

        {/* Right: the form */}
        <AnimatePresence mode="wait">
          {step === 0 ? (
            <motion.form
              key="about"
              onSubmit={next}
              initial={{ opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -24 }}
              transition={{ duration: 0.45, ease: EASE }}
              className={cn(GLASS, 'flex flex-col gap-6 p-6 sm:p-9')}
            >
              <div>
                <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-white/45">Step 1 of 2</p>
                <h2 className="mt-2 font-display text-[30px] tracking-[-0.04em]">About you</h2>
              </div>

              <div>
                <span className={LABEL}>Resume</span>
                <input ref={fileInput} type="file" accept={RESUME_ACCEPT} className="sr-only" tabIndex={-1} onChange={(e) => { pickResume(e.target.files?.[0]); e.target.value = ''; }} />
                <button
                  type="button"
                  onClick={() => fileInput.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    pickResume(e.dataTransfer.files?.[0]);
                  }}
                  className={cn(
                    'flex w-full items-center gap-4 rounded-2xl border border-dashed px-4 py-4 text-left transition-colors',
                    resumeFile ? 'border-[#7DF0A6]/45 bg-[#7DF0A6]/[0.07]' : 'border-white/25 bg-white/[0.04] hover:bg-white/[0.07]',
                    FOCUS
                  )}
                >
                  <span className={cn('inline-flex size-11 shrink-0 items-center justify-center rounded-xl ring-1', resumeFile ? 'bg-[#7DF0A6]/15 ring-[#7DF0A6]/30' : 'bg-white/[0.08] ring-white/15')}>
                    {resumeFile ? <FileText className="size-5 text-[#B9F5C9]" /> : <UploadCloud className="size-5 text-[#B9F5C9]" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-medium">{resumeFile ? resumeFile.name : 'Drop your resume or browse'}</span>
                    <span className="block text-[12.5px] text-white/50">{resumeFile ? 'Tap to change' : 'PDF or DOCX, up to 5 MB'}</span>
                  </span>
                </button>
              </div>

              <div className="grid gap-5 sm:grid-cols-2">
                <div>
                  <label htmlFor="iv-name" className={LABEL}>Your name</label>
                  <input id="iv-name" value={userName} onChange={(e) => setUserName(e.target.value)} maxLength={60} autoComplete="given-name" placeholder="What should Shristi call you?" className={FIELD} />
                </div>
                <div>
                  <label htmlFor="iv-role" className={LABEL}>Role you&apos;re interviewing for</label>
                  <input id="iv-role" value={jobRole} onChange={(e) => setJobRole(e.target.value)} maxLength={100} placeholder="e.g. Frontend Engineer" className={FIELD} />
                </div>
              </div>
              <div className="-mt-2 flex flex-wrap gap-1.5">
                {ROLES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setJobRole(r)}
                    className={cn(
                      'rounded-full px-3 py-1.5 text-[12.5px] ring-1 ring-inset transition-colors',
                      jobRole === r ? 'bg-[#7DF0A6]/15 text-[#CFF8DD] ring-[#7DF0A6]/40' : 'bg-white/[0.05] text-white/70 ring-white/12 hover:bg-white/[0.1]',
                      FOCUS
                    )}
                  >
                    {r}
                  </button>
                ))}
              </div>

              <fieldset>
                <legend className={LABEL}>Interview style</legend>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {INTERVIEW_TYPES.map((t) => (
                    <label
                      key={t.value}
                      className={cn(
                        'cursor-pointer rounded-2xl px-3.5 py-3 ring-1 ring-inset transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#B9F5C9]',
                        interviewType === t.value ? 'bg-white text-[#0B4A55] ring-white' : 'bg-white/[0.04] text-white ring-white/12 hover:bg-white/[0.08]'
                      )}
                    >
                      <input type="radio" name="iv-type" value={t.value} checked={interviewType === t.value} onChange={() => setInterviewType(t.value)} className="sr-only" />
                      <span className="block text-[14px] font-medium">{t.label}</span>
                      <span className={cn('block text-[12px]', interviewType === t.value ? 'text-[#0B4A55]/65' : 'text-white/50')}>{t.sub}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="flex justify-end pt-1">
                <button type="submit" className={cn(PRIMARY_BTN, !step1Ready && 'opacity-60')}>
                  Next: the job <ArrowRight className="size-4" />
                </button>
              </div>
            </motion.form>
          ) : (
            <motion.form
              key="job"
              onSubmit={begin}
              initial={{ opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -24 }}
              transition={{ duration: 0.45, ease: EASE }}
              className={cn(GLASS, 'flex flex-col gap-6 p-6 sm:p-9')}
            >
              <div>
                <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-white/45">Step 2 of 2</p>
                <h2 className="mt-2 font-display text-[30px] tracking-[-0.04em]">
                  The job, <span className="font-serif italic text-[#C6F8D5]">and how hard.</span>
                </h2>
              </div>

              <div>
                <label htmlFor="iv-jd" className={LABEL}>Job description</label>
                <textarea
                  id="iv-jd"
                  value={jobDescription}
                  onChange={(e) => setJobDescription(e.target.value)}
                  rows={8}
                  maxLength={12000}
                  placeholder="Paste the job description: responsibilities, requirements, the stack…"
                  className={cn(FIELD, 'resize-y leading-relaxed')}
                />
                <p className="mt-1.5 text-[12px] text-white/45">Shristi plans questions from the overlap between this and your resume.</p>
              </div>

              <fieldset>
                <legend className={LABEL}>Difficulty</legend>
                <div className="grid gap-2 sm:grid-cols-3">
                  {LEVELS.map((l) => (
                    <label
                      key={l.id}
                      className={cn(
                        'cursor-pointer rounded-2xl px-4 py-4 ring-1 ring-inset transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[#B9F5C9]',
                        difficulty === l.id ? 'bg-white text-[#0B4A55] ring-white' : 'bg-white/[0.04] text-white ring-white/12 hover:bg-white/[0.08]'
                      )}
                    >
                      <input type="radio" name="iv-level" value={l.id} checked={difficulty === l.id} onChange={() => setDifficulty(l.id)} className="sr-only" />
                      <span className="block font-display text-[19px] tracking-[-0.02em]">{l.label}</span>
                      <span className={cn('mt-0.5 block text-[12.5px] leading-snug', difficulty === l.id ? 'text-[#0B4A55]/65' : 'text-white/50')}>{l.sub}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <button
                type="button"
                role="switch"
                aria-checked={liveVoice}
                onClick={() => setLiveVoice((v) => !v)}
                className={cn('flex items-center justify-between gap-4 rounded-2xl bg-white/[0.04] px-4 py-3.5 text-left ring-1 ring-inset ring-white/12', FOCUS)}
              >
                <span>
                  <span className="block text-[15px] font-medium">Real-time voice <span className="ml-1 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-white/70">Beta</span></span>
                  <span className="block text-[12.5px] text-white/50">Gemini Live, when it&apos;s available for your account. Otherwise standard voice.</span>
                </span>
                <span className={cn('relative h-7 w-12 shrink-0 rounded-full transition-colors', liveVoice ? 'bg-[#7DF0A6]' : 'bg-white/15')}>
                  <span className={cn('absolute top-1 size-5 rounded-full bg-white shadow transition-[left]', liveVoice ? 'left-6' : 'left-1')} />
                </span>
              </button>

              <div className="flex flex-col-reverse gap-3 pt-1 sm:flex-row sm:items-center sm:justify-between">
                <button type="button" onClick={() => setStep(0)} className={GHOST_BTN}>
                  <ArrowLeft className="size-4" /> Back
                </button>
                <button type="submit" disabled={launching} className={cn(PRIMARY_BTN, !step2Ready && 'opacity-60')}>
                  {launching ? <Loader2 className="size-4 animate-spin" /> : <Mic className="size-4" />} Begin the interview
                </button>
              </div>
              <p className="-mt-2 text-center text-[12px] text-white/45 sm:text-right">
                It opens full screen and uses your microphone. Find a quiet spot.
              </p>
            </motion.form>
          )}
        </AnimatePresence>
      </div>
    </OceanShell>
  );
};

export default InterviewSetup;
