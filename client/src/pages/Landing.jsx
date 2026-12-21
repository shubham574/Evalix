import React, { useCallback, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { SignedIn, SignedOut, UserButton } from '@clerk/clerk-react';
import SEOHead from '../components/common/SEOHead';
import Dock from '@/components/studio/Dock';
import { isMotionOff, toggleMotion } from '@/components/studio/Gamify';
import HeroSection from '@/components/landing/HeroSection';
import StartSheet from '@/components/start/StartSheet';
import { cn } from '@/lib/utils';

/** Dark translucent glass pill used by the header's auth buttons. */
const HEADER_GLASS_BTN =
  'inline-flex h-10 sm:h-11 items-center rounded-full px-5 sm:px-6 text-[15px] font-medium text-white ' +
  'bg-[#04303a]/45 ring-1 ring-inset ring-white/20 backdrop-blur-md shadow-[0_6px_20px_-10px_rgba(0,0,0,0.5)] ' +
  'transition-[background-color,transform] duration-200 hover:bg-[#04303a]/65 hover:-translate-y-px active:translate-y-0 ' +
  'motion-reduce:transition-none motion-reduce:hover:translate-y-0 ' +
  'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9]';

/**
 * Landing — one full-screen scene: the pool, the headline and the floating dock.
 * Signed-in visitors start from the dock's "Start", which opens the Start sheet: drop a resume,
 * then choose Roast my resume or Live interview. `/?start=1` opens it directly.
 */
const Landing = () => {
  const [params, setParams] = useSearchParams();
  const [startOpen, setStartOpen] = useState(() => params.get('start') === '1');
  const closeStart = useCallback(() => {
    setStartOpen(false);
    if (params.get('start')) setParams({}, { replace: true });
  }, [params, setParams]);

  return (
    <div className="min-h-screen bg-[#0d5a66] font-body text-white overflow-x-clip">
      <SEOHead
        title="Evalix — Practice Technical & Voice Interviews with AI"
        description="Practice interviews out loud with Shristi, an AI interviewer that plans questions from your resume and the job description, follows up on your answers and gives feedback by competency."
        canonicalUrl="https://interview-ai-ten-psi.vercel.app/"
      />
      {/* ═══ Minimal header: wordmark left, auth right (navigation lives in the dock) ═══ */}
      <header
        className={cn(
          'fixed inset-x-0 top-0 z-50 flex h-[72px] items-center justify-between text-white sm:h-[80px]',
          'pl-[max(20px,env(safe-area-inset-left))] pr-[max(20px,env(safe-area-inset-right))] sm:pl-8 sm:pr-8',
          'bg-gradient-to-b from-[#032a33]/55 via-[#032a33]/20 to-transparent'
        )}
      >
        <Link
          to="/"
          aria-label="Evalix home"
          className="rounded-md font-display text-[22px] font-semibold tracking-[-0.04em] text-white outline-none transition-opacity [text-shadow:0_1px_12px_rgba(3,30,36,0.55)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-4 focus-visible:ring-offset-transparent sm:text-[24px]"
        >
          Evalix
        </Link>
        <div className="flex items-center gap-2">
          <SignedOut>
            <Link to="/login" className={HEADER_GLASS_BTN}>Sign in</Link>
          </SignedOut>
          <SignedIn>
            <Link to="/dashboard" className={HEADER_GLASS_BTN}>Dashboard</Link>
            <UserButton afterSignOutUrl="/" />
          </SignedIn>
        </div>
      </header>

      <Dock
        links={[{ label: isMotionOff() ? 'Turn motion on' : 'Reduce motion', onClick: toggleMotion }]}
        startLabel="Start practicing"
        signedInStartLabel="Start"
        onSignedInStart={() => setStartOpen(true)}
        help={
          <>
            <p className="mb-2 font-display text-xl tracking-[-0.03em] text-white">What is Evalix?</p>
            Drop in your resume, then roast it for ATS readiness and get it rebuilt, or take a live spoken interview with
            Shristi, an AI interviewer that follows up on your answers and gives feedback by competency. Free to start.
          </>
        }
      />

      <main id="main-content">
        <HeroSection />
      </main>

      <SignedIn>
        <StartSheet open={startOpen} onClose={closeStart} />
      </SignedIn>

      {/* Static film grain over everything but the controls. */}
      <div aria-hidden="true" className="evx-grain pointer-events-none fixed inset-0 z-[45] opacity-[0.06]" />
    </div>
  );
};

export default Landing;
