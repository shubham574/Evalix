import React, { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'motion/react';
import { Check } from 'lucide-react';
import SEOHead from '../components/common/SEOHead';
import OceanShell from '@/components/start/OceanShell';
import ResumeRoast from '@/components/start/ResumeRoast';
import { peekPendingResume } from '@/components/start/startStore';
import { EASE, Float, Sprite } from '@/components/landing/primitives';
import { cn } from '@/lib/utils';

const STEPS = [
  { id: 'roast', label: 'Roast', stages: ['upload', 'roasting'] },
  { id: 'fix', label: 'Pick fixes', stages: ['roast'] },
  { id: 'rebuild', label: 'Rebuild', stages: ['fixing', 'fixed'] },
];

/** Roast my resume: its own ocean page, reached from the Start sheet with the resume already picked. */
const Roast = () => {
  const navigate = useNavigate();
  const [initialFile] = useState(() => peekPendingResume());
  const [stage, setStage] = useState(initialFile ? 'roasting' : 'upload');
  const onStageChange = useCallback((s) => setStage(s), []);
  const current = STEPS.findIndex((s) => s.stages.includes(stage));

  return (
    <OceanShell>
      <SEOHead title="Roast my resume · Evalix" description="An honest ATS score, ranked fixes and a rebuilt resume." robots="noindex, nofollow" />
      <div className="mx-auto w-full max-w-[1320px] px-5 pb-24 pt-[104px] sm:px-8 sm:pt-[120px]">
        <div className="relative mb-10 grid items-end gap-8 lg:grid-cols-[1fr_auto]">
          <div className="max-w-[760px]">
            <motion.h1
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.8, ease: EASE }}
              className="font-display text-[clamp(2.6rem,7.4vw,5.5rem)] font-medium leading-[0.94] tracking-[-0.05em] [text-shadow:0_2px_24px_rgba(3,30,36,0.35)]"
            >
              The resume
              <br />
              <span className="font-serif font-normal italic tracking-[-0.03em] text-[#C6F8D5]">roast.</span>
            </motion.h1>
            <p className="mt-5 max-w-[540px] text-[16px] leading-relaxed text-white/75 sm:text-[17px]">
              An honest read of how applicant tracking systems and recruiters see your resume, the fixes that matter most, and a rebuilt version you can download.
            </p>

            {/* Progress: Roast → Pick fixes → Rebuild */}
            <ol aria-label="Progress" className="mt-8 flex flex-wrap items-center gap-2">
              {STEPS.map((s, i) => {
                const done = i < current;
                const on = i === current;
                return (
                  <li key={s.id} className="flex items-center gap-2">
                    <span
                      aria-current={on ? 'step' : undefined}
                      className={cn(
                        'inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] font-medium ring-1 ring-inset transition-colors',
                        on ? 'bg-white text-[#0B4A55] ring-white' : done ? 'bg-[#7DF0A6]/15 text-[#B9F5C9] ring-[#7DF0A6]/30' : 'bg-white/[0.05] text-white/55 ring-white/12'
                      )}
                    >
                      <span
                        className={cn(
                          'inline-flex size-5 items-center justify-center rounded-full font-mono text-[10px]',
                          on ? 'bg-[#0B4A55] text-white' : done ? 'bg-[#7DF0A6] text-[#05313a]' : 'bg-white/10'
                        )}
                      >
                        {done ? <Check className="size-3" strokeWidth={3} /> : i + 1}
                      </span>
                      {s.label}
                    </span>
                    {i < STEPS.length - 1 && <span aria-hidden="true" className="h-px w-5 bg-white/20" />}
                  </li>
                );
              })}
            </ol>
          </div>
          <div aria-hidden="true" className="relative hidden h-[200px] w-[300px] lg:block">
            <Float dur={8} lift={-10} r0={-8} r1={4} className="absolute left-4 top-2 w-[150px]">
              <Sprite piece="bear" className="w-full drop-shadow-[0_24px_24px_rgba(0,20,26,0.45)]" />
            </Float>
            <Float dur={7} lift={-8} r0={-3} r1={6} delay={-3} className="absolute right-0 top-[86px] w-[84px]">
              <Sprite piece="frog" className="w-full drop-shadow-[0_18px_18px_rgba(0,20,26,0.45)]" />
            </Float>
          </div>
        </div>

        <ResumeRoast
          initialFile={initialFile}
          onStageChange={onStageChange}
          onPractice={(state) => navigate('/interview', { state })}
        />
      </div>
    </OceanShell>
  );
};

export default Roast;
