import React, { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowRight, FileText, Flame, Mic, UploadCloud, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { EASE, Float, Penguin, Sprite } from '@/components/landing/primitives';
import { RESUME_ACCEPT, checkResumeFile, peekPendingResume, setPendingResume } from './startStore';
import { cn } from '@/lib/utils';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05313a]';

const CHOICES = [
  {
    id: 'roast',
    to: '/roast',
    icon: Flame,
    title: 'Roast my resume',
    line: 'An honest ATS score, the fixes, and a rebuilt resume.',
  },
  {
    id: 'interview',
    to: '/interview',
    icon: Mic,
    title: 'Live interview',
    line: 'A spoken interview with Shristi, built from this resume.',
  },
];

/**
 * The Start sheet: opened by the landing dock's "Start". Drop a resume once, then pick where it
 * goes: the roast or the live interview. Both pages pick the file up from startStore.
 */
const StartSheet = ({ open, onClose }) => {
  const navigate = useNavigate();
  const [file, setFile] = useState(() => peekPendingResume());
  const [drag, setDrag] = useState(false);
  const panelRef = useRef(null);
  const inputRef = useRef(null);
  const titleId = useId();
  const returnFocus = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    returnFocus.current = document.activeElement;
    const t = setTimeout(() => panelRef.current?.querySelector('[data-autofocus]')?.focus({ preventScroll: true }), 60);
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      // Keep Tab inside the dialog.
      if (e.key === 'Tab' && panelRef.current) {
        const f = [...panelRef.current.querySelectorAll('button:not([disabled]), [href], input, [tabindex]:not([tabindex="-1"])')].filter(
          (el) => el.offsetParent !== null || el.type === 'file'
        );
        const visible = f.filter((el) => el.type !== 'file');
        if (!visible.length) return;
        const first = visible[0];
        const last = visible[visible.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      returnFocus.current?.focus?.({ preventScroll: true });
    };
  }, [open, onClose]);

  const pick = (f) => {
    if (!f) return;
    const err = checkResumeFile(f);
    if (err) return toast.error(err);
    setFile(f);
  };

  const go = (choice) => {
    if (!file) {
      toast.error('Add your resume first.');
      inputRef.current?.click();
      return;
    }
    setPendingResume(file);
    onClose();
    navigate(choice.to);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="start-sheet"
          className="dark theme-ocean fixed inset-0 z-[80] flex items-end justify-center p-3 sm:items-center sm:p-6"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.3 }}
        >
          <button
            type="button"
            aria-label="Close"
            tabIndex={-1}
            onClick={onClose}
            className="absolute inset-0 cursor-default bg-[#021c22]/55 backdrop-blur-[6px]"
          />
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            initial={{ opacity: 0, y: 40, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 24, scale: 0.98 }}
            transition={{ duration: 0.5, ease: EASE }}
            className="relative w-full max-w-[640px] overflow-visible rounded-[34px] bg-[#06343c]/85 p-5 text-white shadow-[0_40px_90px_-30px_rgba(0,10,14,0.85)] ring-1 ring-inset ring-white/15 backdrop-blur-2xl sm:p-8"
          >
            {/* A couple of the pool's swimmers peeking over the rim. */}
            <div aria-hidden="true" className="pointer-events-none absolute -top-12 right-8 hidden w-[74px] sm:block">
              <Float dur={6.5} lift={-8} r0={-6} r1={4}>
                <Sprite piece="frog" className="w-full drop-shadow-[0_14px_14px_rgba(0,20,26,0.45)]" />
              </Float>
            </div>
            <div aria-hidden="true" className="pointer-events-none absolute -top-14 right-[118px] hidden w-[44px] sm:block">
              <Float dur={7.5} lift={-10} r0={5} r1={-4} delay={-2}>
                <Penguin className="w-full drop-shadow-[0_14px_14px_rgba(0,20,26,0.45)]" />
              </Float>
            </div>

            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <p className="mb-3 font-mono text-[11px] uppercase tracking-[0.2em] text-[#B9F5C9]/80">Start</p>
                <h2 id={titleId} className="font-display text-[clamp(2rem,6vw,2.9rem)] font-medium leading-[0.98] tracking-[-0.045em]">
                  Let&apos;s get you
                  <br />
                  <span className="font-serif font-normal italic tracking-[-0.02em] text-[#C6F8D5]">interview-ready.</span>
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className={cn('inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white/[0.08] ring-1 ring-inset ring-white/15 hover:bg-white/15', FOCUS)}
              >
                <X className="size-5" />
              </button>
            </div>

            {/* Resume drop */}
            <input
              ref={inputRef}
              id="start-resume"
              type="file"
              accept={RESUME_ACCEPT}
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                pick(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              data-autofocus
              onClick={() => inputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setDrag(true);
              }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDrag(false);
                pick(e.dataTransfer.files?.[0]);
              }}
              className={cn(
                'group flex w-full items-center gap-4 rounded-[26px] border border-dashed px-5 py-5 text-left transition-colors sm:px-6 sm:py-6',
                file ? 'border-[#7DF0A6]/45 bg-[#7DF0A6]/[0.07]' : 'border-white/25 bg-white/[0.04] hover:bg-white/[0.07]',
                drag && 'border-[#B9F5C9] bg-white/[0.1]',
                FOCUS
              )}
            >
              <span
                className={cn(
                  'inline-flex size-14 shrink-0 items-center justify-center rounded-2xl ring-1',
                  file ? 'bg-[#7DF0A6]/15 ring-[#7DF0A6]/30' : 'bg-white/[0.08] ring-white/15'
                )}
              >
                {file ? <FileText className="size-6 text-[#B9F5C9]" /> : <UploadCloud className="size-6 text-[#B9F5C9]" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-display text-[19px] tracking-[-0.02em]">
                  {file ? file.name : 'Drop your resume here'}
                </span>
                <span className="mt-0.5 block text-[13px] text-white/55">
                  {file ? `${Math.max(1, Math.round(file.size / 1024))} KB · tap to change` : 'or browse · PDF or DOCX, up to 5 MB'}
                </span>
              </span>
            </button>

            {/* The two paths */}
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              {CHOICES.map((c, i) => {
                const Icon = c.icon;
                const primary = i === 0;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => go(c)}
                    aria-disabled={!file}
                    className={cn(
                      'group relative flex min-h-[148px] flex-col justify-between overflow-hidden rounded-[26px] p-5 text-left transition-[transform,background-color,opacity] duration-200',
                      'hover:-translate-y-0.5 active:translate-y-0 motion-reduce:transition-none motion-reduce:hover:translate-y-0',
                      primary ? 'bg-white text-[#0B4A55]' : 'bg-white/[0.08] text-white ring-1 ring-inset ring-white/15 hover:bg-white/[0.12]',
                      !file && 'opacity-55',
                      FOCUS
                    )}
                  >
                    <span className="flex items-center justify-between">
                      <span
                        className={cn(
                          'inline-flex size-11 items-center justify-center rounded-full',
                          primary ? 'bg-[#0B4A55] text-white' : 'bg-[#7DF0A6]/15 text-[#B9F5C9] ring-1 ring-[#7DF0A6]/30'
                        )}
                      >
                        <Icon className="size-5" />
                      </span>
                      <ArrowRight className="size-5 opacity-50 transition-transform duration-200 group-hover:translate-x-1 group-hover:opacity-90 motion-reduce:transition-none" />
                    </span>
                    <span>
                      <span className="block font-display text-[22px] font-medium tracking-[-0.03em]">{c.title}</span>
                      <span className={cn('mt-1 block text-[13.5px] leading-snug', primary ? 'text-[#0B4A55]/70' : 'text-white/60')}>{c.line}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default StartSheet;
