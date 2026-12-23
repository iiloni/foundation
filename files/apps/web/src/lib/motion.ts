import {
  cancelFrame,
  cubicBezier,
  frame,
  type MotionValue,
  spring,
  type Transition,
} from 'motion/react';

/**
 * Spring presets. Springs (rather than eased durations) keep animations interruptible: a new
 * target picks up the current velocity instead of snapping.
 */
export const springs = {
  /** Small controls: the tab indicator, press feedback, icon swaps. */
  snappy: { type: 'spring', visualDuration: 0.3, bounce: 0.2 },
  /** Surfaces that change size: a drawer, cards reflowing. */
  smooth: { type: 'spring', visualDuration: 0.4, bounce: 0.15 },
  /** Things that should feel thrown, like a surface popping open. */
  bouncy: { type: 'spring', visualDuration: 0.45, bounce: 0.28 },
  /**
   * A pane sliding in beside the page. No bounce, which would pull it off the edge. Also a
   * clipped surface changing height, where a bounce below the new height would cut off its
   * content.
   */
  pane: { type: 'spring', visualDuration: 0.45, bounce: 0 },
} satisfies Record<string, Transition>;

/**
 * A brief, gentle acceleration, then a long soft landing with no overshoot (Material's
 * "emphasized" curve). Starts calmer than a pure ease-out, which lurches off the mark.
 */
export const EASE_EMPHASIZED = [0.2, 0, 0, 1] as const;

/**
 * Eased curves for full-screen transitions, where a spring's overshoot would push the
 * surface past the screen edge, and for surfaces folding shut, where it would go below zero.
 * CSS uses the transitions' curve as `--ease-emphasized`.
 */
export const curves = {
  /** Content arriving during startup, with a gentle fade and no overshoot. */
  enter: { duration: 0.42, ease: [0.25, 0.1, 0.25, 1] as const },
  /** A card opening into its full screen. */
  expand: { duration: 0.55, ease: EASE_EMPHASIZED },
  /** The screen settling back into its card. */
  collapse: { duration: 0.5, ease: EASE_EMPHASIZED },
  /**
   * A surface folding away to nothing. A spring's bounce carries the height below zero, which
   * the browser ignores, so a sliver stayed drawn until it settled; without a bounce, its slow
   * settle reads as something left behind. This keeps some speed until the surface is gone.
   */
  fold: { duration: 0.35, ease: [0.3, 0, 0.6, 0.85] as const },
  /** Reduced motion's stand-in for a surface's transform: a short fade in place. */
  fade: { duration: 0.2, ease: [0.4, 0, 0.2, 1] as const },
  /**
   * Something just brought into view, lit and faded back: held long enough for a reading
   * glance, on `enter`'s gentle curve.
   */
  flash: { duration: 1.2, ease: [0.25, 0.1, 0.25, 1] as const },
} satisfies Record<string, Transition>;

const steady = new WeakMap<MotionValue<number>, () => void>();

/** The most a held-up frame moves a steady animation on, as Motion's frame loop limits it. */
const MAX_FRAME_MS = 40;

export function stopSteady(value: MotionValue<number>) {
  steady.get(value)?.();
}

/**
 * Runs one of the `curves` on a motion value by frames rather than by the clock: each frame
 * moves the animation on by the time since the last one, up to a limit, so a frame held up
 * by other work is followed by the next step, not by wherever the clock has got to. `animate`
 * keeps time, and opening a card mounts its editor while the surface grows: that work came
 * out of the start of the transition, which then jumped most of the way open in one frame.
 *
 * Resolves when the animation completes; never, if another one takes the value over first.
 */
export function animateSteady(
  value: MotionValue<number>,
  to: number,
  { duration, ease }: (typeof curves)[keyof typeof curves],
  delayMs = 0,
) {
  const eased = cubicBezier(ease[0], ease[1], ease[2], ease[3]);
  const length = duration * 1000;
  const progress = (elapsed: number) => ({
    value: eased(Math.min(1, elapsed / length)),
    done: elapsed >= length,
  });
  return steadily(value, to, progress, delayMs);
}

/**
 * Runs one of the `springs` on a motion value by frames, as `animateSteady` runs a curve. A
 * value already moving continues from where it is, so a reversal turns back without a jump. It
 * sets off from rest, though: only `animate` carries the velocity over.
 */
export function animateSteadySpring(
  value: MotionValue<number>,
  to: number,
  { visualDuration, bounce }: (typeof springs)[keyof typeof springs],
) {
  const generator = spring({ keyframes: [0, 1], visualDuration, bounce });
  return steadily(value, to, (elapsed) => generator.next(elapsed));
}

/** `progress` maps the time run so far (ms) to how far along the animation is. */
function steadily(
  value: MotionValue<number>,
  to: number,
  progress: (elapsed: number) => { value: number; done: boolean },
  delayMs = 0,
) {
  steady.get(value)?.();
  value.stop();
  const from = value.get();
  let elapsed = -delayMs;
  let last: number | undefined;
  return new Promise<void>((resolve) => {
    const stop = () => {
      cancelFrame(step);
      steady.delete(value);
    };
    // Steps in `setup`, which only the animation frame runs. Layout projection also runs
    // `update` after a React commit, between frames, and a step there moved the value on by
    // time no frame drew: a morph could jump a third of its way in one painted frame. The
    // frames' own timestamps keep the time, since that run resets the loop's `delta` clock.
    const step = ({ delta, timestamp }: { delta: number; timestamp: number }) => {
      elapsed += last === undefined ? delta : Math.min(Math.max(timestamp - last, 1), MAX_FRAME_MS);
      last = timestamp;
      if (elapsed <= 0) return;
      const { value: time, done } = progress(elapsed);
      value.set(from + (to - from) * (done ? 1 : time));
      if (!done) return;
      stop();
      resolve();
    };
    steady.set(value, stop);
    frame.setup(step, true);
  });
}

/**
 * Calls back once the browser has drawn the page as it is now, with the work that got it
 * there out of the way. Returns a function that cancels the call.
 */
export function afterPaint(callback: () => void) {
  let request = requestAnimationFrame(() => {
    request = requestAnimationFrame(callback);
  });
  return () => cancelAnimationFrame(request);
}
