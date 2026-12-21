import React from 'react';
import { ART, ATLAS, PIECE } from '@/components/ui/lazy-float-pool';
import { EASE_ZERO_OUT } from '@/components/studio/Gamify';
import { cn } from '@/lib/utils';

export const EASE = EASE_ZERO_OUT;

/**
 * One character from the pool's cast atlas, as a plain element: the same art as the WebGL scene,
 * served from the same (cached) file. Size it with a width class; the aspect ratio follows the piece.
 */
export const Sprite = ({ piece, className, style }) => {
  const [x, y, w, h] = PIECE[piece];
  const pos = (offset, size, total) => (total === size ? 0 : (offset / (total - size)) * 100);
  return (
    <span
      aria-hidden="true"
      className={cn('block bg-no-repeat', className)}
      style={{
        aspectRatio: `${w} / ${h}`,
        backgroundImage: `url(${ART})`,
        backgroundSize: `${(ATLAS.w / w) * 100}% ${(ATLAS.h / h) * 100}%`,
        backgroundPosition: `${pos(x, w, ATLAS.w)}% ${pos(y, h, ATLAS.h)}%`,
        ...style,
      }}
    />
  );
};

/** The swimmer with both flippers attached at the shoulders, resting along its sides. */
export const Penguin = ({ className }) => {
  // Geometry from the pool's cast: shoulders sit 165/426 out and 60/699 up from the body centre.
  const fl = PIECE.flipperL;
  const fr = PIECE.flipperR;
  const flipper = (piece, p, side) => ({
    width: `${(p[2] / 426) * 100}%`,
    left: `${((213 + side * 165 - (side < 0 ? 0.55 : 0.45) * p[2]) / 426) * 100}%`,
    top: `${((349.5 - 60 - 0.95 * p[3]) / 699) * 100}%`,
    transformOrigin: `${side < 0 ? 55 : 45}% 95%`,
    transform: `rotate(${side * 150}deg)`,
  });
  return (
    <span aria-hidden="true" className={cn('relative block', className)} style={{ aspectRatio: '426 / 699' }}>
      <Sprite piece="flipperL" className="absolute" style={flipper('flipperL', fl, -1)} />
      <Sprite piece="flipperR" className="absolute" style={flipper('flipperR', fr, 1)} />
      <Sprite piece="penguin" className="relative w-full" />
    </span>
  );
};

/** Gentle CSS bob around a child; vary duration and tilt so floaters never move in step. */
export const Float = ({ children, className, dur = 7, lift = -12, r0 = -3, r1 = 3, delay = 0 }) => (
  <span
    className={cn('evx-float block', className)}
    style={{ '--evx-dur': `${dur}s`, '--evx-lift': `${lift}px`, '--evx-r0': `${r0}deg`, '--evx-r1': `${r1}deg`, animationDelay: `${delay}s` }}
  >
    {children}
  </span>
);

/** A few bubbles drifting up through a deep section. Deterministic, CSS-only. */
const BUBBLES = [
  [8, 0, 6, 13], [17, 3.5, 4, 10], [29, 7, 8, 15], [43, 1.5, 5, 12], [58, 5, 7, 14],
  [66, 9, 4, 11], [78, 2.5, 6, 16], [88, 6, 5, 12], [94, 11, 3, 10],
];
export const Bubbles = ({ className }) => (
  <div aria-hidden="true" className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}>
    {BUBBLES.map(([left, delay, size, dur], i) => (
      <span
        key={i}
        className="evx-bubble absolute bottom-[-20px] rounded-full border border-white/30 bg-white/[0.06]"
        style={{ left: `${left}%`, width: size, height: size, '--evx-delay': `${delay}s`, '--evx-dur': `${dur}s`, '--evx-drift': `${(i % 2 ? -1 : 1) * (6 + i * 2)}px` }}
      />
    ))}
  </div>
);
