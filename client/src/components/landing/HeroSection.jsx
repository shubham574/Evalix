import React, { useEffect, useRef } from 'react';
import { motion, useMotionValue, useReducedMotion, useScroll, useSpring, useTransform } from 'motion/react';
import LazyFloatPool from '@/components/ui/lazy-float-pool';
import { EASE } from './primitives';
import { cn } from '@/lib/utils';

/**
 * Where the floaters swim, in the canvas's CSS px. The text owns the upper-left of the hero
 * (and on small screens the whole upper half), so the cast is solved inside the remaining
 * water: right/lower on desktop, the lower band on tablet and phone. It also stays above the dock.
 * Kept in step with the text positions below, which use the same fractions of the hero.
 */
const heroCastBox = (W, H) => {
  const inset = Math.round(Math.max(16, Math.min(W, H) * 0.075)); // the pool's wall inset
  const floorBottom = H - Math.max(inset + 8, 108); // clear of the floating dock
  if (W >= 1024) {
    const x = Math.max(W * 0.38, inset + 8);
    const y = H * 0.47;
    return { x, y, w: W - inset - 8 - x, h: floorBottom - y };
  }
  const y = H * (W >= 640 ? 0.44 : 0.47);
  return { x: inset + 8, y, w: W - 2 * (inset + 8), h: floorBottom - y };
};

const PARAGRAPH =
  'Practice out loud with Shristi, your AI interview partner. Get thoughtful follow-ups, real conversations and feedback that makes every answer stronger.';

const TEXT_SHADOW = '[text-shadow:0_2px_28px_rgba(3,32,40,0.55),0_1px_2px_rgba(3,32,40,0.35)]';

export const HeroSection = () => {
  const ref = useRef(null);
  const reduce = useReducedMotion();

  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end start'] });
  const sceneY = useTransform(scrollYProgress, [0, 1], reduce ? ['0%', '0%'] : ['0%', '16%']);
  const textY = useTransform(scrollYProgress, [0, 1], reduce ? ['0%', '0%'] : ['0%', '-26%']);
  const textO = useTransform(scrollYProgress, [0, 0.75], [1, 0]);

  // Cursor: the type drifts a few px against the pointer (fine pointers only).
  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  const sx = useSpring(mx, { stiffness: 60, damping: 20, mass: 0.6 });
  const sy = useSpring(my, { stiffness: 60, damping: 20, mass: 0.6 });
  const textX = useTransform(sx, (v) => v * -10);
  const textYc = useTransform(sy, (v) => v * -6);

  useEffect(() => {
    if (reduce || typeof window.matchMedia !== 'function' || !window.matchMedia('(pointer: fine)').matches) return undefined;
    const onMove = (e) => {
      mx.set((e.clientX / window.innerWidth - 0.5) * 2);
      my.set((e.clientY / window.innerHeight - 0.5) * 2);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, [reduce, mx, my]);

  const line = (content, i) => (
    <span key={i} className="block overflow-hidden pb-[0.1em] -mb-[0.04em] px-[0.08em] -mx-[0.08em]">
      <motion.span
        className="block"
        initial={{ y: '108%' }}
        animate={{ y: '0%' }}
        transition={{ duration: 1.25, ease: EASE, delay: 0.2 + i * 0.14 }}
      >
        {content}
      </motion.span>
    </span>
  );

  return (
    <section ref={ref} id="hero" aria-label="Introduction" className="relative h-[100svh] min-h-[720px] overflow-hidden bg-[#0d5a66]">
      <motion.div className="absolute inset-0" style={{ y: sceneY }}>
        <LazyFloatPool height="100%" touch="scroll" castBox={heroCastBox} />
      </motion.div>

      {/* Local shade only where the words sit; the rest of the water stays bright. */}
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0',
          'bg-[radial-gradient(85%_38%_at_30%_26%,rgba(3,38,46,0.5),transparent_72%)]',
          'lg:bg-[radial-gradient(50%_34%_at_32%_29%,rgba(3,38,46,0.5),transparent_72%),radial-gradient(26%_20%_at_19%_66%,rgba(3,38,46,0.42),transparent_76%)]'
        )}
      />
      {/* The pool's lip melts into the deep water of the next section. */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-b from-transparent to-[#063f49]/80" />

      <motion.div style={{ y: textY, opacity: textO }} className="pointer-events-none absolute inset-0 z-10">
        <motion.div style={{ x: textX, y: textYc }} className="absolute inset-0">
          <div className={cn('absolute left-[6vw] right-[6vw] top-[12%] sm:top-[13%] lg:top-[15%]', TEXT_SHADOW)}>
            <h1
              className={cn(
                'font-display font-normal text-white leading-[0.95] tracking-[-0.055em]',
                'text-[min(10.6vw,4.4rem)] sm:text-[min(9vw,6rem)] lg:text-[min(8.4vw,13.5vh,9.5rem)]'
              )}
            >
              {line('Find your flow.', 0)}
              {line(
                <span className="serif italic tracking-[-0.025em] text-[#C6F8D5] lg:pl-[13vw]">
                  Own the <br className="sm:hidden" />
                  interview.
                </span>,
                1
              )}
            </h1>

            {/* Phone & tablet: the copy follows the headline. */}
            <motion.p
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 1, ease: EASE, delay: 0.6 }}
              className="lg:hidden mt-5 sm:mt-7 max-w-[30rem] text-[15px] sm:text-lg leading-[1.6] text-white/90 text-pretty"
            >
              {PARAGRAPH}
            </motion.p>
          </div>

          {/* Desktop: the copy sits apart, lower-left, under a short mint rule. */}
          <motion.div
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 1.1, ease: EASE, delay: 0.7 }}
            className={cn('hidden lg:block absolute left-[6vw] top-[57%] w-[min(26rem,30vw)]', TEXT_SHADOW)}
          >
            <span aria-hidden="true" className="mb-6 block h-px w-14 bg-[#B9F5C9]/80" />
            <p className="text-[17px] xl:text-lg leading-[1.65] text-white/90 text-pretty">{PARAGRAPH}</p>
          </motion.div>
        </motion.div>
      </motion.div>
    </section>
  );
};

export default HeroSection;
