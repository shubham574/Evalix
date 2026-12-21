import React from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'motion/react';
import { useQuery } from '@tanstack/react-query';
import { useUser } from '@clerk/clerk-react';
import { ArrowRight, FileSearch, Mic } from 'lucide-react';
import SEOHead from '../components/common/SEOHead';
import OceanShell from '@/components/start/OceanShell';
import { EASE, Float, Sprite } from '@/components/landing/primitives';
import { evalixV1 } from '@/api/evalixV1';
import { cn } from '@/lib/utils';

const ACTIONS = [
  {
    to: '/roast',
    icon: FileSearch,
    eyebrow: 'Resume',
    title: 'Roast my resume',
    body: 'An honest ATS score, the fixes that matter most, and a rebuilt resume you can download.',
    cta: 'Start a roast',
    piece: 'bear',
  },
  {
    to: '/interview',
    icon: Mic,
    eyebrow: 'Voice',
    title: 'Live interview',
    body: 'A spoken mock interview with Shristi, built from your resume and the job you want, with a report at the end.',
    cta: 'Start an interview',
    piece: 'otter',
  },
];

const formatDate = (value) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
    : '—';
};

const MODE_LABEL = {
  REALISTIC_MOCK: 'Realistic',
  FOCUSED_SKILL_PRACTICE: 'Focused',
  GUIDED_PRACTICE: 'Guided',
};

const ActionCard = ({ action, index }) => {
  const Icon = action.icon;
  return (
    <motion.div
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.7, ease: EASE, delay: 0.1 + index * 0.08 }}
    >
      <Link
        to={action.to}
        className="group relative flex h-full min-h-[260px] flex-col overflow-hidden rounded-[28px] bg-white/[0.06] p-7 ring-1 ring-inset ring-white/12 backdrop-blur-md transition-colors duration-300 hover:bg-white/[0.1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] sm:p-8"
      >
        <span className="inline-flex size-11 items-center justify-center rounded-full bg-white/10 ring-1 ring-inset ring-white/15">
          <Icon className="size-5 text-[#C6F8D5]" />
        </span>
        <p className="mt-6 font-mono text-[11px] uppercase tracking-[0.18em] text-white/50">{action.eyebrow}</p>
        <h2 className="mt-2 font-display text-[clamp(1.8rem,3.4vw,2.5rem)] font-medium leading-none tracking-[-0.045em]">{action.title}</h2>
        <p className="mt-3 max-w-[380px] text-[15px] leading-relaxed text-white/70">{action.body}</p>
        <span className="mt-auto inline-flex items-center gap-2 pt-8 text-[15px] font-medium text-white">
          {action.cta}
          <ArrowRight className="size-4 transition-transform duration-300 group-hover:translate-x-1 motion-reduce:transition-none" />
        </span>
        <Float dur={8} lift={-8} r0={-6} r1={4} delay={-index * 2} className="pointer-events-none absolute -bottom-3 right-4 w-[118px] sm:w-[140px]">
          <Sprite piece={action.piece} className="w-full opacity-90 drop-shadow-[0_20px_22px_rgba(0,20,26,0.45)]" />
        </Float>
      </Link>
    </motion.div>
  );
};

const Stat = ({ label, value }) => (
  <div className="rounded-[20px] bg-white/[0.05] px-5 py-4 ring-1 ring-inset ring-white/10">
    <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-white/50">{label}</p>
    <p className="mt-1 font-display text-[28px] font-medium tracking-[-0.04em]">{value}</p>
  </div>
);

const InterviewHistory = () => {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['practiceHistory'],
    queryFn: () => evalixV1.getMyPracticeHistory(),
    staleTime: 60 * 1000,
  });
  const attempts = [...(data?.attempts || [])].reverse(); // newest first
  const scores = attempts.map((a) => a.overallPracticePercent).filter((n) => typeof n === 'number');

  return (
    <section aria-labelledby="history-heading" className="mt-16">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 id="history-heading" className="font-display text-[clamp(1.6rem,3vw,2.2rem)] font-medium tracking-[-0.04em]">
            Your interviews
          </h2>
          <p className="mt-1 text-[15px] text-white/60">Every live interview you complete, with its practice score.</p>
        </div>
      </div>

      {isLoading && (
        <div className="mt-6 space-y-3" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-16 animate-pulse rounded-[18px] bg-white/[0.05]" />
          ))}
        </div>
      )}

      {isError && !isLoading && (
        <p role="alert" className="mt-6 rounded-[18px] bg-[#FF9B8F]/10 px-5 py-4 text-[14px] text-[#FFD2CB] ring-1 ring-inset ring-[#FF9B8F]/25">
          We couldn&apos;t load your interview history. Refresh to try again.
        </p>
      )}

      {!isLoading && !isError && attempts.length === 0 && (
        <div className="mt-6 rounded-[22px] bg-white/[0.04] px-6 py-10 text-center ring-1 ring-inset ring-white/10">
          <p className="text-[16px] text-white/80">No interviews yet.</p>
          <p className="mt-1 text-[14px] text-white/55">Finish a live interview and your report score shows up here.</p>
          <Link
            to="/interview"
            className="mt-5 inline-flex h-11 items-center gap-2 rounded-full bg-white px-6 text-[15px] font-medium text-[#0B4A55] transition-transform hover:scale-[1.02] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9]"
          >
            Start your first interview <ArrowRight className="size-4" />
          </Link>
        </div>
      )}

      {!isLoading && !isError && attempts.length > 0 && (
        <>
          <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Interviews" value={attempts.length} />
            <Stat label="Latest score" value={scores.length ? `${Math.round(scores[0])}%` : '—'} />
            <Stat label="Best score" value={scores.length ? `${Math.round(Math.max(...scores))}%` : '—'} />
          </div>
          <ul className="mt-4 divide-y divide-white/[0.07] overflow-hidden rounded-[22px] bg-white/[0.04] ring-1 ring-inset ring-white/10">
            {attempts.map((a) => {
              const pct = typeof a.overallPracticePercent === 'number' ? Math.round(a.overallPracticePercent) : null;
              return (
                <li key={a.reportId || a.sessionId} className="flex items-center gap-4 px-5 py-4">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-medium">{a.targetRole || 'Interview'}</p>
                    <p className="mt-0.5 text-[13px] text-white/55">
                      {formatDate(a.practicedAt)} · {MODE_LABEL[a.practiceMode] || 'Practice'}
                    </p>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-3 py-1 font-mono text-[13px] ring-1 ring-inset',
                      pct == null
                        ? 'text-white/55 ring-white/15'
                        : pct >= 70
                          ? 'bg-[#7DF0A6]/12 text-[#B9F5C9] ring-[#7DF0A6]/30'
                          : pct >= 45
                            ? 'bg-[#FBBF24]/10 text-[#FDE68A] ring-[#FBBF24]/30'
                            : 'bg-[#FF9B8F]/10 text-[#FFD2CB] ring-[#FF9B8F]/30'
                    )}
                  >
                    {pct == null ? 'No score' : `${pct}%`}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
};

/** Signed-in home: the two things Evalix does, and the interviews you have done. */
const Dashboard = () => {
  const { user } = useUser();
  const firstName = user?.firstName || '';

  return (
    <OceanShell>
      <SEOHead title="Dashboard · Evalix" description="Roast your resume or start a live interview." robots="noindex, nofollow" />
      <div className="mx-auto w-full max-w-[1120px] px-5 pb-24 pt-[104px] sm:px-8 sm:pt-[128px]">
        <motion.h1
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.8, ease: EASE }}
          className="font-display text-[clamp(2.4rem,6.4vw,4.6rem)] font-medium leading-[0.95] tracking-[-0.05em] [text-shadow:0_2px_24px_rgba(3,30,36,0.35)]"
        >
          {firstName ? `Welcome back, ${firstName}.` : 'Welcome back.'}
          <br />
          <span className="font-serif font-normal italic tracking-[-0.03em] text-[#C6F8D5]">What&apos;s next?</span>
        </motion.h1>

        <div className="mt-10 grid gap-5 md:grid-cols-2">
          {ACTIONS.map((action, i) => (
            <ActionCard key={action.to} action={action} index={i} />
          ))}
        </div>

        <InterviewHistory />
      </div>
    </OceanShell>
  );
};

export default Dashboard;
