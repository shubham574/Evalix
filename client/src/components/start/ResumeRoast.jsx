import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle, ArrowRight, Check, CheckCircle2, ClipboardCopy, Download, FileText, Flame, Loader2,
  Mic, RefreshCw, Sparkles, UploadCloud, Wand2, X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import api from '@/api/axios';
import { API } from '@/api/endpoints';
import { cn } from '@/lib/utils';
import { EASE } from '@/components/landing/primitives';
import { ResumePaper, resumeToHtml } from './ResumeDocument';

const ACCEPT = '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_BYTES = 5 * 1024 * 1024;
const OK_TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);

const SEVERITY = {
  critical: { label: 'Critical', chip: 'bg-[#FF9B8F]/15 text-[#FFB8AE] ring-[#FF9B8F]/30' },
  major: { label: 'Major', chip: 'bg-[#FBD38D]/15 text-[#FCE0AC] ring-[#FBD38D]/30' },
  minor: { label: 'Minor', chip: 'bg-white/10 text-white/75 ring-white/15' },
};
const SECTION_LABELS = { formatting: 'Formatting', keywords: 'Keywords', impact: 'Impact', structure: 'Structure' };
const ROAST_STEPS = ['Reading your resume', 'Parsing it like an ATS would', 'Checking keywords and impact', 'Sharpening the roast'];
const FIX_STEPS = ['Applying your fixes', 'Rewriting bullets', 'Weaving in keywords', 'Tidying the format'];

const GLASS = 'rounded-[28px] bg-white/[0.06] ring-1 ring-inset ring-white/12 backdrop-blur-xl shadow-[0_30px_60px_-30px_rgba(0,12,16,0.7)]';
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05313a]';
const PRIMARY_BTN =
  'inline-flex h-12 items-center justify-center gap-2 rounded-full bg-white px-6 font-display text-[15px] font-medium tracking-[-0.01em] text-[#0B4A55] ' +
  'shadow-[0_18px_40px_-18px_rgba(0,0,0,0.6)] transition-[transform,opacity] duration-200 hover:-translate-y-0.5 active:translate-y-0 ' +
  'disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:hover:translate-y-0 ' + FOCUS;
const GHOST_BTN =
  'inline-flex h-11 items-center justify-center gap-2 rounded-full bg-white/[0.07] px-5 text-[14px] font-medium text-white ring-1 ring-inset ring-white/15 ' +
  'transition-colors duration-200 hover:bg-white/[0.13] disabled:pointer-events-none disabled:opacity-50 ' + FOCUS;
const FIELD =
  'w-full rounded-2xl bg-[#04262e]/55 px-4 py-3 text-[15px] text-white placeholder:text-white/35 ring-1 ring-inset ring-white/12 ' +
  'transition-shadow focus:outline-none focus:ring-2 focus:ring-[#B9F5C9]/70';

const errorMessage = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const scoreTone = (v) => (v >= 80 ? '#7DF0A6' : v >= 60 ? '#B9F5C9' : v >= 40 ? '#FBD38D' : '#FF9B8F');
const scoreWord = (v) => (v >= 80 ? 'Recruiter-ready' : v >= 60 ? 'Getting there' : v >= 40 ? 'Needs work' : 'Getting filtered out');

/** Cycling status line while the model works. */
const Working = ({ steps, title }) => {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % steps.length), 2200);
    return () => clearInterval(t);
  }, [steps]);
  return (
    <div role="status" aria-live="polite" className={cn(GLASS, 'flex flex-col items-center px-6 py-16 text-center sm:py-24')}>
      <span className="relative mb-7 inline-flex size-20 items-center justify-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-[#7DF0A6]/15 motion-reduce:animate-none" />
        <span className="relative inline-flex size-20 items-center justify-center rounded-full bg-[#7DF0A6]/12 ring-1 ring-[#7DF0A6]/30">
          <Loader2 className="size-8 animate-spin text-[#B9F5C9] motion-reduce:animate-none" />
        </span>
      </span>
      <p className="font-display text-2xl tracking-[-0.03em] text-white sm:text-3xl">{title}</p>
      <AnimatePresence mode="wait">
        <motion.p
          key={i}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.35, ease: EASE }}
          className="mt-3 font-mono text-[12px] uppercase tracking-[0.18em] text-[#B9F5C9]/80"
        >
          {steps[i]}…
        </motion.p>
      </AnimatePresence>
      <p className="mt-6 max-w-sm text-[14px] text-white/55">This usually takes 15–40 seconds.</p>
    </div>
  );
};

/** Circular score with the number in the middle. */
const Ring = ({ value, size = 168, stroke = 12 }) => {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <div className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.1)" strokeWidth={stroke} fill="none" />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={scoreTone(value)}
          strokeWidth={stroke}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={c}
          initial={{ strokeDashoffset: c }}
          animate={{ strokeDashoffset: c * (1 - value / 100) }}
          transition={{ duration: 1.4, ease: EASE }}
        />
      </svg>
      <span className="absolute flex flex-col items-center">
        <span className="font-display text-5xl font-medium tracking-[-0.05em] text-white">{value}</span>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-white/50">ATS score</span>
      </span>
    </div>
  );
};

const Bar = ({ label, value }) => (
  <div>
    <div className="mb-1.5 flex items-baseline justify-between text-[13px]">
      <span className="text-white/75">{label}</span>
      <span className="font-mono text-white">{value}</span>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
      <motion.div
        className="h-full rounded-full"
        style={{ backgroundColor: scoreTone(value) }}
        initial={{ width: 0 }}
        animate={{ width: `${value}%` }}
        transition={{ duration: 1.1, ease: EASE }}
      />
    </div>
  </div>
);

/* ─────────────────────────── Step 1: upload ─────────────────────────── */
const UploadStep = ({ file, setFile, targetRole, setTargetRole, jobDescription, setJobDescription, onSubmit, tailorDefault = false }) => {
  const inputRef = useRef(null);
  const [drag, setDrag] = useState(false);
  const [tailor, setTailor] = useState(Boolean(jobDescription) || tailorDefault);

  const pick = (f) => {
    if (!f) return;
    if (!OK_TYPES.has(f.type) && !/\.(pdf|docx)$/i.test(f.name)) return toast.error('Upload a PDF or DOCX file.');
    if (f.size > MAX_BYTES) return toast.error('That file is over 5 MB.');
    setFile(f);
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="grid gap-5 lg:grid-cols-[1.15fr_1fr]"
    >
      <div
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
          GLASS,
          'relative flex min-h-[300px] flex-col items-center justify-center overflow-hidden px-6 py-10 text-center transition-[box-shadow,background-color]',
          drag && 'bg-white/[0.1] ring-2 ring-[#B9F5C9]/70'
        )}
      >
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT}
          className="sr-only"
          id="roast-file"
          onChange={(e) => pick(e.target.files?.[0])}
        />
        {file ? (
          <>
            <span className="mb-5 inline-flex size-16 items-center justify-center rounded-2xl bg-[#7DF0A6]/15 ring-1 ring-[#7DF0A6]/30">
              <FileText className="size-7 text-[#B9F5C9]" />
            </span>
            <p className="max-w-full truncate font-display text-xl tracking-[-0.02em] text-white">{file.name}</p>
            <p className="mt-1 text-[13px] text-white/50">{(file.size / 1024).toFixed(0)} KB · ready to roast</p>
            <button type="button" onClick={() => setFile(null)} className={cn(GHOST_BTN, 'mt-6 h-10')}>
              <X className="size-4" /> Choose another file
            </button>
          </>
        ) : (
          <>
            <span className="mb-5 inline-flex size-16 items-center justify-center rounded-2xl bg-white/[0.08] ring-1 ring-white/15">
              <UploadCloud className="size-7 text-[#B9F5C9]" />
            </span>
            <p className="font-display text-2xl tracking-[-0.03em] text-white">Drop your resume here</p>
            <p className="mt-2 text-[14px] text-white/55">PDF or DOCX, up to 5 MB. Text-based files work best.</p>
            <label htmlFor="roast-file" className={cn(GHOST_BTN, 'mt-6 cursor-pointer')}>
              Browse files
            </label>
          </>
        )}
      </div>

      <div className={cn(GLASS, 'flex flex-col gap-5 p-6 sm:p-7')}>
        <div>
          <label htmlFor="roast-role" className="mb-2 block font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80">
            Target role <span className="text-white/40">· optional</span>
          </label>
          <input
            id="roast-role"
            value={targetRole}
            onChange={(e) => setTargetRole(e.target.value)}
            maxLength={120}
            placeholder="e.g. Frontend Engineer"
            className={FIELD}
          />
        </div>

        <div>
          <button
            type="button"
            role="switch"
            aria-checked={tailor}
            onClick={() => setTailor((t) => !t)}
            className={cn('flex w-full items-center justify-between gap-4 rounded-2xl text-left', FOCUS)}
          >
            <span>
              <span className="block text-[15px] font-medium text-white">Tailor to a job posting</span>
              <span className="block text-[13px] text-white/55">Score keywords against a specific job description.</span>
            </span>
            <span className={cn('relative h-7 w-12 shrink-0 rounded-full transition-colors', tailor ? 'bg-[#7DF0A6]' : 'bg-white/15')}>
              <span className={cn('absolute top-1 size-5 rounded-full bg-white shadow transition-[left]', tailor ? 'left-6' : 'left-1')} />
            </span>
          </button>
          <AnimatePresence initial={false}>
            {tailor && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.35, ease: EASE }}
                className="overflow-hidden"
              >
                <label htmlFor="roast-jd" className="sr-only">Job description</label>
                <textarea
                  id="roast-jd"
                  value={jobDescription}
                  onChange={(e) => setJobDescription(e.target.value)}
                  rows={6}
                  maxLength={12000}
                  placeholder="Paste the job description…"
                  className={cn(FIELD, 'mt-4 resize-y')}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="mt-auto flex flex-col gap-3 pt-2">
          <button type="submit" disabled={!file} className={cn(PRIMARY_BTN, 'w-full')}>
            <Flame className="size-4" /> Roast my resume
          </button>
          <p className="text-center text-[12px] leading-relaxed text-white/45">
            Your file is read to produce this review and is not stored on our servers.
          </p>
        </div>
      </div>
    </form>
  );
};

/* ─────────────────────────── Step 2: the roast ─────────────────────────── */
const IssueCard = ({ issue, selected, onToggle }) => {
  const sev = SEVERITY[issue.severity] || SEVERITY.minor;
  return (
    <li className={cn('rounded-3xl bg-white/[0.045] p-5 ring-1 ring-inset transition-colors sm:p-6', selected ? 'ring-[#7DF0A6]/45' : 'ring-white/10')}>
      <div className="flex items-start gap-4">
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Include fix: ${issue.title}`}
          onClick={onToggle}
          className={cn(
            'mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset transition-colors',
            selected ? 'bg-[#7DF0A6] text-[#05313a] ring-[#7DF0A6]' : 'bg-transparent text-transparent ring-white/30 hover:ring-white/60',
            FOCUS
          )}
        >
          <Check className="size-4" strokeWidth={3} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className={cn('rounded-full px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] ring-1 ring-inset', sev.chip)}>{sev.label}</span>
            <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-white/45">{issue.category}</span>
          </div>
          <h4 className="font-display text-[19px] tracking-[-0.02em] text-white">{issue.title}</h4>
          {issue.problem && <p className="mt-1.5 text-[14px] leading-relaxed text-white/65">{issue.problem}</p>}
          <p className="mt-3 flex gap-2 text-[14px] leading-relaxed text-[#CFF8DD]">
            <Wand2 className="mt-0.5 size-4 shrink-0 text-[#7DF0A6]" />
            <span>{issue.fix}</span>
          </p>
          {(issue.before || issue.after) && (
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {issue.before && (
                <div className="rounded-2xl bg-[#FF9B8F]/[0.07] p-3.5 ring-1 ring-inset ring-[#FF9B8F]/15">
                  <p className="mb-1 font-mono text-[10px] uppercase tracking-[0.16em] text-[#FFB8AE]/80">Before</p>
                  <p className="text-[13px] leading-relaxed text-white/70 line-through decoration-[#FF9B8F]/40">{issue.before}</p>
                </div>
              )}
              {issue.after && (
                <div className="rounded-2xl bg-[#7DF0A6]/[0.07] p-3.5 ring-1 ring-inset ring-[#7DF0A6]/20">
                  <p className="mb-1 font-mono text-[10px] uppercase tracking-[0.16em] text-[#B9F5C9]/80">After</p>
                  <p className="text-[13px] leading-relaxed text-white">{issue.after}</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
};

const RoastResult = ({ roast, selected, setSelected, onFix, onReset, onTailor, onPractice }) => {
  const allIds = roast.issues.map((i) => i.id);
  const allOn = selected.size === allIds.length && allIds.length > 0;
  const toggle = (id) =>
    setSelected((s) => {
      const next = new Set(s);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)] lg:items-start">
      {/* Scorecard */}
      <aside className={cn(GLASS, 'p-6 sm:p-7 lg:sticky lg:top-[104px]')}>
        <div className="flex flex-col items-start gap-5 sm:flex-row sm:items-center lg:flex-col lg:items-start">
          <Ring value={roast.atsScore} size={148} />
          <div className="min-w-0">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em]" style={{ color: scoreTone(roast.atsScore) }}>
              {scoreWord(roast.atsScore)}
            </p>
            {roast.verdict && (
              <p className="mt-2 font-serif text-[22px] italic leading-snug tracking-[-0.01em] text-white">“{roast.verdict}”</p>
            )}
          </div>
        </div>
        {roast.summary && <p className="mt-5 text-[14px] leading-relaxed text-white/65">{roast.summary}</p>}
        <div className="mt-6 space-y-3.5">
          {Object.entries(SECTION_LABELS).map(([k, label]) => (
            <Bar key={k} label={label} value={roast.sectionScores?.[k] ?? 0} />
          ))}
        </div>
        {roast.strengths.length > 0 && (
          <div className="mt-7">
            <p className="mb-2.5 font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80">What works</p>
            <ul className="space-y-2">
              {roast.strengths.map((s) => (
                <li key={s} className="flex gap-2 text-[14px] leading-relaxed text-white/75">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#7DF0A6]" /> {s}
                </li>
              ))}
            </ul>
          </div>
        )}
        {roast.missingKeywords.length > 0 && (
          <div className="mt-7">
            <p className="mb-2.5 font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80">
              Missing keywords{roast.tailored ? '' : ' · for this field'}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {roast.missingKeywords.map((k) => (
                <span key={k} className="rounded-full bg-white/[0.07] px-3 py-1 text-[12px] text-white/80 ring-1 ring-inset ring-white/12">{k}</span>
              ))}
            </div>
          </div>
        )}
        <div className="mt-7 flex flex-wrap gap-2">
          <button type="button" onClick={onTailor} className={GHOST_BTN}>
            <Wand2 className="size-4" /> {roast.tailored ? 'Change the job' : 'Tailor to a job'}
          </button>
          <button type="button" onClick={onReset} className={GHOST_BTN}>
            <RefreshCw className="size-4" /> New resume
          </button>
          <button type="button" onClick={onPractice} className={GHOST_BTN}>
            <Mic className="size-4" /> Practise interview
          </button>
        </div>
      </aside>

      {/* Fix list */}
      <section aria-labelledby="roast-fixes" className="min-w-0">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3 px-1">
          <div>
            <h3 id="roast-fixes" className="font-display text-3xl tracking-[-0.04em] text-white sm:text-4xl">
              The roast <span className="font-serif italic text-[#C6F8D5]">& the fixes.</span>
            </h3>
            <p className="mt-1 text-[14px] text-white/55">Tick the fixes you want, and Evalix rebuilds your resume with them.</p>
          </div>
          {allIds.length > 0 && (
            <button
              type="button"
              onClick={() => setSelected(allOn ? new Set() : new Set(allIds))}
              className={cn('rounded-full px-3 py-1.5 text-[13px] text-[#B9F5C9] hover:bg-white/[0.06]', FOCUS)}
            >
              {allOn ? 'Clear all' : 'Select all'}
            </button>
          )}
        </div>
        {roast.issues.length === 0 ? (
          <div className={cn(GLASS, 'p-8 text-center text-white/70')}>No fixes needed. This resume is in great shape.</div>
        ) : (
          <ul className="space-y-3">
            {roast.issues.map((issue) => (
              <IssueCard key={issue.id} issue={issue} selected={selected.has(issue.id)} onToggle={() => toggle(issue.id)} />
            ))}
          </ul>
        )}
        {roast.issues.length > 0 && (
          <div className="sticky bottom-4 z-10 mt-5 flex justify-center sm:justify-end">
            <button type="button" onClick={onFix} disabled={selected.size === 0} className={PRIMARY_BTN}>
              <Sparkles className="size-4" />
              Rebuild with {selected.size === allIds.length ? 'every fix' : `${selected.size} fix${selected.size === 1 ? '' : 'es'}`}
              <ArrowRight className="size-4 opacity-60" />
            </button>
          </div>
        )}
      </section>
    </div>
  );
};

/* ─────────────────────────── Step 3: the fixed resume ─────────────────────────── */
const FixedResult = ({ fixed, onBack, onRecheck, onPractice, baseName }) => {
  const [text, setText] = useState(fixed.improvedResume);
  const [mode, setMode] = useState('preview'); // preview | edit
  useEffect(() => setText(fixed.improvedResume), [fixed.improvedResume]);

  const saveBlob = (blob, name) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copied to clipboard');
    } catch {
      toast.error('Copy failed. Switch to Edit, select the text and copy it.');
    }
  };
  const downloadPdf = () => {
    // The browser's print dialog saves a real, selectable-text PDF ("Save as PDF").
    const w = window.open('', '_blank', 'width=900,height=1100');
    if (!w) return toast.error('Allow pop-ups to save the PDF.');
    w.document.open();
    w.document.write(resumeToHtml(text, `${baseName}-resume`));
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 350);
  };
  const downloadWord = () =>
    saveBlob(new Blob(['\ufeff', resumeToHtml(text, `${baseName}-resume`)], { type: 'application/msword' }), `${baseName}-ats.doc`);
  const downloadTxt = () => saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${baseName}-ats.txt`);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,360px)] lg:items-start">
      <section aria-labelledby="fixed-title" className="min-w-0">
        <div className="mb-5 flex flex-wrap items-end justify-between gap-4 px-1">
          <div>
            <h3 id="fixed-title" className="font-display text-3xl tracking-[-0.04em] text-white sm:text-4xl">
              Rebuilt, <span className="font-serif italic text-[#C6F8D5]">ATS-friendly.</span>
            </h3>
            <p className="mt-1 text-[14px] text-white/55">Single column, standard headings, keyword-rich bullets. Fill the highlighted placeholders.</p>
          </div>
          <div role="tablist" aria-label="View" className="inline-flex rounded-full bg-[#04262e]/70 p-1 ring-1 ring-inset ring-white/12">
            {['preview', 'edit'].map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => setMode(m)}
                className={cn(
                  'h-9 rounded-full px-4 text-[14px] font-medium capitalize transition-colors',
                  mode === m ? 'bg-white text-[#0B4A55]' : 'text-white/70 hover:text-white',
                  FOCUS
                )}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

        {mode === 'preview' ? (
          <ResumePaper text={text} />
        ) : (
          <>
            <label htmlFor="fixed-text" className="sr-only">Rebuilt resume text</label>
            <textarea
              id="fixed-text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck
              className="min-h-[70vh] w-full resize-y rounded-[24px] bg-[#04262e]/70 p-6 font-mono text-[13px] leading-[1.75] text-white/90 ring-1 ring-inset ring-white/12 focus:outline-none focus:ring-2 focus:ring-[#B9F5C9]/60"
            />
            <p className="mt-2 px-1 text-[12px] text-white/45">UPPERCASE lines become headings, lines starting with “- ” become bullets.</p>
          </>
        )}
      </section>

      <aside className="space-y-4 lg:sticky lg:top-[104px]">
        <div className={cn(GLASS, 'p-5 sm:p-6')}>
          <p className="mb-4 font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80">Take it with you</p>
          <button type="button" onClick={downloadPdf} className={cn(PRIMARY_BTN, 'w-full')}>
            <Download className="size-4" /> Download PDF
          </button>
          <div className="mt-2 grid grid-cols-3 gap-2">
            <button type="button" onClick={downloadWord} className={cn(GHOST_BTN, 'h-10 px-2')}>Word</button>
            <button type="button" onClick={downloadTxt} className={cn(GHOST_BTN, 'h-10 px-2')}>.txt</button>
            <button type="button" onClick={copy} className={cn(GHOST_BTN, 'h-10 px-2')}>
              <ClipboardCopy className="size-4" /> Copy
            </button>
          </div>
          <div className="mt-5 grid gap-2 border-t border-white/10 pt-5">
            <button type="button" onClick={() => onRecheck(text)} className={cn(GHOST_BTN, 'w-full')}>
              <Flame className="size-4" /> Re-check the score
            </button>
            <button type="button" onClick={onPractice} className={cn(GHOST_BTN, 'w-full')}>
              <Mic className="size-4" /> Practise a live interview
            </button>
            <button type="button" onClick={onBack} className={cn('h-10 rounded-full text-[14px] text-white/60 hover:text-white', FOCUS)}>
              Back to the roast
            </button>
          </div>
        </div>
        {fixed.placeholders.length > 0 && (
          <div className={cn(GLASS, 'p-5 sm:p-6')}>
            <p className="mb-3 flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.18em] text-[#FCE0AC]">
              <AlertTriangle className="size-4" /> Fill these in
            </p>
            <ul className="space-y-2 text-[14px] leading-relaxed text-white/75">
              {fixed.placeholders.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
            <p className="mt-3 text-[12px] text-white/45">Evalix never invents numbers: put in the real figure, or remove it.</p>
          </div>
        )}
        {fixed.changes.length > 0 && (
          <div className={cn(GLASS, 'p-5 sm:p-6')}>
            <p className="mb-3 font-mono text-[11px] uppercase tracking-[0.18em] text-[#B9F5C9]/80">What changed</p>
            <ol className="space-y-4">
              {fixed.changes.map((c, i) => (
                <li key={i} className="border-l border-[#7DF0A6]/30 pl-4">
                  {c.section && <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/45">{c.section}</p>}
                  {c.after && <p className="mt-1 text-[14px] leading-relaxed text-white">{c.after}</p>}
                  {c.reason && <p className="mt-1 text-[13px] leading-relaxed text-white/55">{c.reason}</p>}
                </li>
              ))}
            </ol>
            {fixed.notes && <p className="mt-4 border-t border-white/10 pt-4 text-[13px] leading-relaxed text-white/60">{fixed.notes}</p>}
          </div>
        )}
      </aside>
    </div>
  );
};

/**
 * Roast my resume: upload → ATS score with a ranked list of fixes → a rebuilt resume applying the
 * fixes the candidate ticks → re-check. With `initialFile` (from the Start sheet) the roast starts
 * straight away. `onStageChange` reports the step so the page can show progress.
 */
const ResumeRoast = ({ onPractice, initialFile = null, onStageChange }) => {
  const [stage, setStage] = useState(initialFile ? 'roasting' : 'upload'); // upload | roasting | roast | fixing | fixed
  const [file, setFile] = useState(initialFile);
  const [targetRole, setTargetRole] = useState('');
  const [jobDescription, setJobDescription] = useState('');
  const [roast, setRoast] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [fixed, setFixed] = useState(null);
  const [tailorIntent, setTailorIntent] = useState(false);
  const topRef = useRef(null);
  const autoStarted = useRef(false);

  useEffect(() => onStageChange?.(stage), [stage, onStageChange]);

  const baseName = useMemo(() => (file?.name || 'resume').replace(/\.(pdf|docx)$/i, '').replace(/[^\w-]+/g, '-'), [file]);

  const toTop = () => topRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' });

  const runRoast = useCallback(
    async ({ resumeText = '', fileToSend = file, fallback = 'upload' } = {}) => {
      setStage('roasting');
      toTop();
      try {
        const form = new FormData();
        if (resumeText) form.append('resumeText', resumeText);
        else form.append('resume', fileToSend);
        if (targetRole.trim()) form.append('targetRole', targetRole.trim());
        if (jobDescription.trim()) form.append('jobDescription', jobDescription.trim());
        const { data } = await api.post(API.RESUME.ROAST, form);
        const result = data.data;
        setRoast(result);
        // Pre-select the fixes that matter most; the rest are one tick away.
        setSelected(new Set(result.issues.filter((i) => i.severity !== 'minor').map((i) => i.id)));
        setFixed(null);
        setStage('roast');
      } catch (err) {
        toast.error(errorMessage(err, 'Could not review that resume.'));
        setStage(fallback);
      }
    },
    [file, targetRole, jobDescription]
  );

  // Arrived from the Start sheet with a file: roast it right away (once, even under StrictMode).
  useEffect(() => {
    if (initialFile && !autoStarted.current) {
      autoStarted.current = true;
      runRoast({ fileToSend: initialFile });
    }
  }, [initialFile, runRoast]);

  const runFix = async () => {
    setStage('fixing');
    toTop();
    try {
      const issues = roast.issues.filter((i) => selected.has(i.id));
      const { data } = await api.post(API.RESUME.FIX, {
        resumeText: roast.resumeText,
        issues,
        jobDescription: jobDescription.trim(),
        targetRole: targetRole.trim(),
      });
      setFixed(data.data);
      setStage('fixed');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not rebuild the resume.'));
      setStage('roast');
    }
  };

  const reset = () => {
    setStage('upload');
    setFile(null);
    setRoast(null);
    setFixed(null);
    setSelected(new Set());
  };

  const practice = () => onPractice?.({ jobRole: targetRole.trim(), skills: jobDescription.trim() });

  return (
    <div ref={topRef} className="scroll-mt-28">
      <AnimatePresence mode="wait">
        <motion.div
          key={stage}
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -10 }}
          transition={{ duration: 0.45, ease: EASE }}
        >
          {stage === 'upload' && (
            <UploadStep
              file={file}
              setFile={setFile}
              targetRole={targetRole}
              setTargetRole={setTargetRole}
              jobDescription={jobDescription}
              setJobDescription={setJobDescription}
              onSubmit={() => file && runRoast()}
              tailorDefault={tailorIntent}
            />
          )}
          {stage === 'roasting' && <Working steps={ROAST_STEPS} title="Roasting your resume" />}
          {stage === 'fixing' && <Working steps={FIX_STEPS} title="Rebuilding your resume" />}
          {stage === 'roast' && roast && (
            <RoastResult
              roast={roast}
              selected={selected}
              setSelected={setSelected}
              onFix={runFix}
              onReset={reset}
              onTailor={() => {
                setTailorIntent(true);
                setStage('upload');
              }}
              onPractice={practice}
            />
          )}
          {stage === 'fixed' && fixed && (
            <FixedResult
              fixed={fixed}
              baseName={baseName}
              onBack={() => setStage('roast')}
              onRecheck={(text) => runRoast({ resumeText: text, fallback: 'fixed' })}
              onPractice={practice}
            />
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
};

export default ResumeRoast;
