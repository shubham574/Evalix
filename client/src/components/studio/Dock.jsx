import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Play, Menu, X, HelpCircle, ArrowUpRight, ArrowRight } from 'lucide-react';
import { SignedIn, SignedOut } from '@clerk/clerk-react';
import { cn } from '@/lib/utils';

const EASE_OUT = [0.2, 0.715, 0.205, 0.99];

/** Evalix mark — a rounded "zero-ring" with the brand gradient. */
export const EvalixMark = ({ className, size = 24 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="evx-g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#36C267" />
        <stop offset="0.55" stopColor="#1D9E4B" />
        <stop offset="1" stopColor="#2496ED" />
      </linearGradient>
    </defs>
    <ellipse cx="12" cy="12" rx="8.2" ry="9.6" fill="none" stroke="url(#evx-g)" strokeWidth="3.6" />
    <circle cx="16.6" cy="5.6" r="2.1" fill="#FFD21E" />
  </svg>
);

const FOCUS_RING =
  'outline-none focus-visible:ring-2 focus-visible:ring-[#B9F5C9] focus-visible:ring-offset-2 focus-visible:ring-offset-[#06343c]';

/** Circular dark-teal glass control used for the menu and help buttons. */
const GLASS_ICON = cn(
  'inline-flex size-[52px] sm:size-[58px] shrink-0 items-center justify-center rounded-full cursor-pointer',
  'bg-white/[0.08] text-white ring-1 ring-inset ring-white/15',
  'transition-[transform,background-color] duration-200 ease-out hover:bg-white/[0.16] hover:-translate-y-0.5 active:translate-y-0 active:scale-95',
  'motion-reduce:transition-none motion-reduce:hover:translate-y-0',
  FOCUS_RING
);

/**
 * Dock — the floating bottom-centre glass tray: primary Start, a navigation menu and help.
 * Springs up on load. `links` = [{ label, onClick | to }] for the menu sheet; `help` = string or node;
 * `helpAction` = { label, onClick } shown under the help text (e.g. jump to the FAQ).
 */
const Dock = ({ links = [], help, helpAction, startLabel = 'Start', signedInStartLabel, signedInTo = '/live-interview', onSignedInStart, className }) => {
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(null); // 'menu' | 'help' | null
  const panelRef = useRef(null);
  const menuBtnRef = useRef(null);
  const helpBtnRef = useRef(null);
  const lastOpen = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => setReady(true), 350);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (open) {
      lastOpen.current = open;
      // Move focus into the panel so keyboard users land on the first option.
      const t = setTimeout(() => panelRef.current?.querySelector('a, button')?.focus(), 60);
      const onKey = (e) => e.key === 'Escape' && setOpen(null);
      window.addEventListener('keydown', onKey);
      return () => {
        clearTimeout(t);
        window.removeEventListener('keydown', onKey);
      };
    }
    // Closed: hand focus back to the control that opened the panel.
    if (lastOpen.current) {
      (lastOpen.current === 'menu' ? menuBtnRef : helpBtnRef).current?.focus({ preventScroll: true });
      lastOpen.current = null;
    }
    return undefined;
  }, [open]);

  const close = () => setOpen(null);

  // With `onAction` the key is a button (it opens something on this page) instead of a link.
  const startKey = (to, label = startLabel, onAction = null) => {
    const Key = onAction ? 'button' : Link;
    const keyProps = onAction
      ? { type: 'button', 'aria-haspopup': 'dialog', onClick: () => { close(); onAction(); } }
      : { to, onClick: close };
    return (
    <Key
      {...keyProps}
      className={cn(
        'group inline-flex h-[52px] sm:h-[58px] min-w-0 flex-1 sm:flex-none sm:min-w-[230px] items-center justify-between gap-3 rounded-full',
        'bg-white pl-2 pr-4 sm:pr-5 text-[#0B4A55] shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45),inset_0_-2px_0_rgba(11,74,85,0.08)]',
        'transition-[transform,box-shadow] duration-200 ease-out hover:-translate-y-0.5 hover:shadow-[0_16px_36px_-14px_rgba(0,0,0,0.5)] active:translate-y-0 active:scale-[0.98]',
        'motion-reduce:transition-none motion-reduce:hover:translate-y-0',
        FOCUS_RING
      )}
    >
      <span className="inline-flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full bg-[#0B4A55] text-white">
        <Play className="size-3.5 translate-x-[1px] fill-current" />
      </span>
      <span className="font-display text-[16px] sm:text-[17px] font-medium tracking-[-0.02em] whitespace-nowrap">{label}</span>
      <ArrowUpRight className="size-4 shrink-0 opacity-55 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-90 motion-reduce:transition-none" />
    </Key>
    );
  };

  const itemClass = cn(
    'flex w-full items-center justify-between rounded-[16px] px-4 py-3.5 text-left text-white cursor-pointer',
    'transition-colors hover:bg-white/10',
    FOCUS_RING
  );

  return (
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            key="scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25 }}
            className="fixed inset-0 z-[60] bg-[#03222a]/35 backdrop-blur-[3px]"
            onClick={close}
            aria-hidden="true"
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {open && (
          <motion.div
            ref={panelRef}
            key={open}
            id="dock-panel"
            role="dialog"
            aria-modal="false"
            aria-label={open === 'menu' ? 'Menu' : 'Help'}
            initial={{ opacity: 0, y: 16, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={{ duration: 0.35, ease: EASE_OUT }}
            className={cn(
              'fixed left-1/2 -translate-x-1/2 z-[70] w-[min(calc(100vw-24px),420px)] rounded-[28px] p-2.5',
              'bg-[#06343c]/80 backdrop-blur-2xl backdrop-saturate-150 ring-1 ring-inset ring-white/15',
              'shadow-[0_30px_60px_-20px_rgba(0,0,0,0.55)]'
            )}
            style={{ bottom: 'calc(max(16px, env(safe-area-inset-bottom)) + 84px)' }}
          >
            {open === 'menu' ? (
              <nav aria-label="Primary Navigation" className="flex flex-col">
                {links.map((l, i) =>
                  l.to ? (
                    <Link key={l.label} to={l.to} onClick={close} className={itemClass}>
                      <span className="font-display text-[21px] tracking-[-0.035em]">{l.label}</span>
                      <ArrowUpRight className="size-4 text-white/55" />
                    </Link>
                  ) : (
                    <button
                      key={l.label}
                      type="button"
                      onClick={() => {
                        close();
                        l.onClick?.();
                      }}
                      className={itemClass}
                    >
                      <span className="font-display text-[21px] tracking-[-0.035em]">{l.label}</span>
                      <span className="font-mono text-xs text-[#B9F5C9]/70">0{i + 1}</span>
                    </button>
                  )
                )}
                <div className="mt-2 grid grid-cols-2 gap-2 border-t border-white/10 p-1 pt-3">
                  <SignedOut>
                    <Link
                      to="/login"
                      onClick={close}
                      className={cn('inline-flex h-11 items-center justify-center rounded-full bg-white/10 text-[15px] text-white ring-1 ring-inset ring-white/15 hover:bg-white/15', FOCUS_RING)}
                    >
                      Sign in
                    </Link>
                    <Link
                      to="/register"
                      onClick={close}
                      className={cn('inline-flex h-11 items-center justify-center rounded-full bg-white text-[15px] font-medium text-[#0B4A55] hover:bg-[#E9FBF0]', FOCUS_RING)}
                    >
                      Create account
                    </Link>
                  </SignedOut>
                  <SignedIn>
                    <Link
                      to="/dashboard"
                      onClick={close}
                      className={cn('col-span-2 inline-flex h-11 items-center justify-center rounded-full bg-white text-[15px] font-medium text-[#0B4A55] hover:bg-[#E9FBF0]', FOCUS_RING)}
                    >
                      Open dashboard
                    </Link>
                  </SignedIn>
                </div>
              </nav>
            ) : (
              <div className="p-3 text-[15px] leading-relaxed text-white/80">
                {help}
                {helpAction && (
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      helpAction.onClick?.();
                    }}
                    className={cn(
                      'mt-4 flex w-fit items-center gap-2 rounded-full bg-white px-4 py-2.5 text-[15px] font-medium text-[#0B4A55] cursor-pointer',
                      'transition-transform hover:-translate-y-0.5 motion-reduce:transition-none motion-reduce:hover:translate-y-0',
                      FOCUS_RING
                    )}
                  >
                    {helpAction.label}
                    <ArrowRight className="size-4" />
                  </button>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <div
        className={cn(
          'fixed left-1/2 z-[80] flex w-max max-w-[calc(100vw-24px)] items-center gap-2 sm:gap-2.5 rounded-[34px] p-2',
          'bg-[#06343c]/70 backdrop-blur-xl backdrop-saturate-150 ring-1 ring-inset ring-white/15',
          'shadow-[0_24px_50px_-18px_rgba(2,30,36,0.7),inset_0_1px_0_rgba(255,255,255,0.08)]',
          'transition-[transform,opacity] duration-[800ms] ease-[cubic-bezier(0.2,0.715,0.205,0.99)] motion-reduce:transition-none',
          ready ? '-translate-x-1/2 translate-y-0 opacity-100' : '-translate-x-1/2 translate-y-[170%] opacity-0',
          className
        )}
        style={{ bottom: 'max(16px, env(safe-area-inset-bottom))' }}
      >
        <SignedIn>{startKey(signedInTo, signedInStartLabel || startLabel, onSignedInStart)}</SignedIn>
        <SignedOut>{startKey('/register')}</SignedOut>
        <button
          ref={menuBtnRef}
          type="button"
          aria-label={open === 'menu' ? 'Close menu' : 'Open menu'}
          aria-expanded={open === 'menu'}
          aria-controls={open === 'menu' ? 'dock-panel' : undefined}
          aria-haspopup="dialog"
          onClick={() => setOpen(open === 'menu' ? null : 'menu')}
          className={GLASS_ICON}
        >
          {open === 'menu' ? <X className="size-5" /> : <Menu className="size-5" />}
        </button>
        {help && (
          <button
            ref={helpBtnRef}
            type="button"
            aria-label={open === 'help' ? 'Close help' : 'Help'}
            aria-expanded={open === 'help'}
            aria-controls={open === 'help' ? 'dock-panel' : undefined}
            aria-haspopup="dialog"
            onClick={() => setOpen(open === 'help' ? null : 'help')}
            className={GLASS_ICON}
          >
            {open === 'help' ? <X className="size-5" /> : <HelpCircle className="size-5" />}
          </button>
        )}
      </div>
    </>
  );
};

export default Dock;
