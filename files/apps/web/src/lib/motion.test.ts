import { frameData, frameSteps, motionValue, spring } from 'motion/react';
import { describe, expect, it } from 'vitest';
import { animateSteady, animateSteadySpring, EASE_EMPHASIZED, springs, stopSteady } from './motion';

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function block(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

/** What Motion's frame loop runs in an animation frame, from its first step. */
function paint(timestamp: number, delta = 1000 / 60) {
  frameData.timestamp = timestamp;
  frameData.delta = delta;
  for (const step of ['setup', 'read', 'update', 'preRender', 'render'] as const)
    frameSteps[step].process(frameData);
}

/** What layout projection runs after a React commit, between frames. */
function flushProjection(timestamp: number) {
  frameData.delta = Math.min(1000 / 60, timestamp - frameData.timestamp);
  frameData.timestamp = timestamp;
  frameSteps.update.process(frameData);
  frameSteps.preRender.process(frameData);
  frameSteps.render.process(frameData);
}

describe('animateSteady', () => {
  it('runs the value to its target', async () => {
    const value = motionValue(0);
    await animateSteady(value, 1, { duration: 0.05, ease: EASE_EMPHASIZED });
    expect(value.get()).toBe(1);
  });

  it('carries on from where it was after a frame is held up', async () => {
    const value = motionValue(0);
    void animateSteady(value, 1, { duration: 1, ease: EASE_EMPHASIZED });
    await nextFrame();
    // By the clock the curve is nearly over after this; by frames it has barely begun.
    block(600);
    await nextFrame();
    expect(value.get()).toBeGreaterThan(0);
    expect(value.get()).toBeLessThan(0.5);
    await animateSteady(value, 0, { duration: 0, ease: EASE_EMPHASIZED });
  });

  it('gives the value up to the animation that follows', async () => {
    const value = motionValue(0);
    let finished = false;
    void animateSteady(value, 1, { duration: 0.2, ease: EASE_EMPHASIZED }).then(() => {
      finished = true;
    });
    await nextFrame();
    await animateSteady(value, 0, { duration: 0.05, ease: EASE_EMPHASIZED });
    expect(value.get()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(value.get()).toBe(0);
    expect(finished).toBe(false);
  });
});

describe('animateSteadySpring', () => {
  it('moves on only in painted frames, by at most 40 ms each', () => {
    const { visualDuration, bounce } = springs.smooth;
    const at = (ms: number) => spring({ keyframes: [0, 1], visualDuration, bounce }).next(ms).value;
    const value = motionValue(0);
    void animateSteadySpring(value, 1, springs.smooth);

    paint(1000);
    expect(value.get()).toBeCloseTo(at(1000 / 60), 6);
    // Commits laying out a new page hold the next frame up. None of them is drawn.
    flushProjection(1010);
    flushProjection(1020);
    flushProjection(1030);
    expect(value.get()).toBeCloseTo(at(1000 / 60), 6);
    paint(1200, 1200 - 1030);
    expect(value.get()).toBeCloseTo(at(1000 / 60 + 40), 6);
    paint(1200 + 1000 / 60);
    expect(value.get()).toBeCloseTo(at(2 * (1000 / 60) + 40), 6);
    stopSteady(value);
  });
});
