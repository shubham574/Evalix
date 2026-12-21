import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { UserButton } from '@clerk/clerk-react';
import { Bubbles } from '@/components/landing/primitives';
import { cn } from '@/lib/utils';

export const HEADER_GLASS_BTN =
  'inline-flex h-10 sm:h-11 items-center rounded-full px-5 sm:px-6 text-[15px] font-medium text-white ' +
  'bg-[#04303a]/45 ring-1 ring-inset ring-white/20 backdrop-blur-md transition-colors duration-200 hover:bg-[#04303a]/65 ' +
  'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9]';

/** The deep-water backdrop shared by every page past the landing: surface light fading into the deep. */
export const OceanBackdrop = ({ className }) => (
  <div aria-hidden="true" className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}>
    <div className="absolute inset-0 bg-[radial-gradient(120%_70%_at_50%_-10%,#1b8a96_0%,#0d5a66_34%,#052f38_72%,#03222a_100%)]" />
    <div className="absolute -top-24 left-[8%] h-[640px] w-[180px] rotate-[14deg] bg-gradient-to-b from-white/[0.10] to-transparent blur-2xl" />
    <div className="absolute -top-24 left-[40%] h-[560px] w-[120px] rotate-[8deg] bg-gradient-to-b from-white/[0.07] to-transparent blur-2xl" />
    <div className="absolute -top-24 right-[12%] h-[680px] w-[220px] rotate-[-10deg] bg-gradient-to-b from-white/[0.08] to-transparent blur-2xl" />
    <Bubbles />
  </div>
);

/**
 * Page chrome for the signed-in ocean pages (Roast, Interview setup): the landing page's minimal
 * header (wordmark left; Dashboard and avatar right), the water and the film grain.
 */
const OceanShell = ({ children, headerRight, className }) => {
  // Once content scrolls under it, the header picks up a glass backing so nothing collides with it.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  return (
  <div className={cn('dark theme-ocean relative min-h-screen overflow-x-clip bg-[#052f38] font-body text-white', className)}>
    <OceanBackdrop className="fixed" />
    <header className={cn('fixed inset-x-0 top-0 z-50 flex h-[72px] items-center justify-between transition-[background-color,box-shadow] duration-300', scrolled ? 'bg-[#04262e]/75 shadow-[0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-xl backdrop-saturate-150' : 'bg-transparent', 'pl-[max(20px,env(safe-area-inset-left))] pr-[max(20px,env(safe-area-inset-right))] sm:h-[80px] sm:pl-8 sm:pr-8')}>
      <Link
        to="/"
        aria-label="Evalix home"
        className="rounded-md font-display text-[22px] font-semibold tracking-[-0.04em] text-white outline-none hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[#B9F5C9] sm:text-[24px]"
      >
        Evalix
      </Link>
      <div className="flex items-center gap-2">
        {headerRight}
        <Link to="/dashboard" className={HEADER_GLASS_BTN}>Dashboard</Link>
        <UserButton afterSignOutUrl="/" />
      </div>
    </header>
    <main id="main-content" className="relative z-10">{children}</main>
    <div aria-hidden="true" className="evx-grain pointer-events-none fixed inset-0 z-[45] opacity-[0.05]" />
  </div>
  );
};

export default OceanShell;
