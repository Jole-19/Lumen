/**
 * Lens motion and physics.
 *
 * Throw it and it travels ballistically, ricochets off the viewport edges with
 * restitution, bleeds speed to drag, and then eases back to center. Speed and
 * impacts also drive the glass itself: the faster it moves the more the
 * refraction distorts, and every bounce sends a decaying ripple through it.
 *
 * The return is a fixed-duration tween on a quintic smoothstep, not a spring.
 * A damped spring approaches its target asymptotically, which shows up as a
 * slow crawl over the last few pixels and no definite end -- exactly the
 * "returns slowly and isn't smooth" failure. Smootherstep has zero velocity AND
 * zero acceleration at both ends, so it leaves rest and arrives at rest without
 * a visible kink, finishes at a known time, and is frame-rate independent.
 *
 * This module owns `dome.style.transform` -- with one handoff. The library's own
 * drag handler writes `transform: translate(...)` directly, clobbering anything
 * else in the property, so while a drag is live we stop writing and let it
 * drive. On release we read the translation back out of the computed matrix and
 * resume.
 *
 * The library exposes no drag velocity, so we track the pointer in parallel to
 * get a real fling out of a flick.
 *
 * Movement is NOT picked up by the library on its own, which is easy to get
 * wrong: it does cache each glass's center and compare it, but that check sits
 * inside its per-element render path, behind a frame-level early-out that only
 * passes when something is explicitly dirty, something is `data-dynamic`, or its
 * *own* drag is active. Move a glass element yourself and the shader never
 * re-runs -- the last rendered texture just travels along with the element,
 * carrying a frozen slice of the background with it. So `moved()` reports when
 * the written position actually changed, and the caller marks the lens dirty.
 *
 * The breathing scale deliberately does not count as movement. It changes only
 * the scale, and the library sizes glass canvases from offsetWidth/offsetHeight
 * precisely so CSS transforms don't trigger re-renders -- which keeps the breath
 * a free GPU composite of already-rendered pixels instead of 60 shader passes a
 * second at rest.
 */

const BREATH_PERIOD_MS = 7000;
/**
 * Kept small for more than taste: the library samples the scene from the scaled
 * bounding rect but sizes its output canvas from offsetWidth, so a large scale
 * would drift the refracted image out of register with the lens. At 1% the
 * mismatch is a couple of pixels.
 */
const BREATH_AMOUNT = 0.01;

/** Fraction of speed kept per second while flying. Higher = more glide. */
const AIR_DRAG = 0.4;

/** Speed retained through a wall bounce. */
const RESTITUTION = 0.62;

/** Below this speed (px/s) the throw is considered spent. */
const BOUNCE_FLOOR = 110;

/** Breather between the throw dying down and the return starting. */
const RETURN_HOLD_MS = 260;

/** Return travel time. Long enough to read as deliberate, short enough not to drag. */
const RETURN_MS = 720;

/** Hard cap on a throw, so a dome wedged in a corner still comes home. */
const MAX_FLY_MS = 2400;

// ── Liquid response ───────────────────────────────────────────────

/**
 * Speed (px/s) treated as "fast" when scaling the distortion response.
 *
 * The amounts below are a taste call, not a budget one: the shader evaluates its
 * noise per pixel whatever the amplitude, so raising these is free. Past roughly
 * 0.15 it stops reading as liquid and starts reading as a glitch, which is the
 * only reason they're this restrained.
 */
const MAX_SPEED = 2200;
/** Added to `distortion` at full speed. */
const SPEED_DISTORTION = 0.1;
/** Added to `refraction` at full speed. */
const SPEED_REFRACTION = 0.12;
/** Peak `distortion` added by an impact ripple, scaled by impact strength. */
const IMPACT_DISTORTION = 0.14;
const RIPPLE_HZ = 6.5;
const RIPPLE_DECAY_S = 0.42;

export type Dynamics = {
  /** Additive micro-distortion, on top of the configured base. */
  distortion: number;
  /** Additive refraction, on top of the configured base. */
  refraction: number;
};

type Phase = 'idle' | 'dragging' | 'flying' | 'returning';

/** Quintic smoothstep: flat in velocity and acceleration at both ends. */
const smootherstep = (t: number) => t * t * t * (t * (6 * t - 15) + 10);

export function createMotion(
  root: HTMLElement,
  dome: HTMLElement,
  opts: { reducedMotion?: boolean } = {},
) {
  let phase: Phase = 'idle';
  let tx = 0;
  let ty = 0;
  let vx = 0;
  let vy = 0;
  let releasedAt = 0;
  let lastNow = 0;

  /** Tween state for the return leg. */
  let fromX = 0;
  let fromY = 0;
  let returnT = 0;

  /** Speed measured from actual movement, so it's correct in every phase. */
  let prevTx = 0;
  let prevTy = 0;
  let measuredSpeed = 0;
  /** Whether this frame wrote a different position than the last one. */
  let moved = false;

  /** Impact ripple: amplitude 0..1 and seconds since the hit. */
  let rippleAmp = 0;
  let rippleAge = 0;

  // Smoothed pointer velocity in px/s, sampled during drag.
  let trackX = 0;
  let trackY = 0;
  let trackTime = 0;

  const reduced = opts.reducedMotion ?? false;
  const breathAmount = reduced ? 0 : BREATH_AMOUNT;
  const returnSeconds = (reduced ? 240 : RETURN_MS) / 1000;

  /**
   * Mirrors the library's own hit test exactly (box from offsetWidth centered
   * on the visual rect). If our idea of "a drag started" ever diverged from the
   * library's, both would write transform in the same frame and fight.
   */
  function hitsDome(e: PointerEvent): boolean {
    const rect = dome.getBoundingClientRect();
    const elW = dome.offsetWidth;
    const elH = dome.offsetHeight;
    const left = rect.left + (rect.width - elW) / 2;
    const top = rect.top + (rect.height - elH) / 2;
    return (
      e.clientX >= left &&
      e.clientX <= left + elW &&
      e.clientY >= top &&
      e.clientY <= top + elH
    );
  }

  function readTranslate(): [number, number] {
    const m = getComputedStyle(dome).transform;
    if (!m || m === 'none') return [0, 0];
    const parts = m.match(/matrix\(([^)]+)\)/);
    if (parts) {
      const n = parts[1].split(',').map((v) => parseFloat(v.trim()));
      return [n[4] || 0, n[5] || 0];
    }
    return [0, 0];
  }

  /** Half-extent of travel available to the dome's center, per axis. */
  function bounds(): [number, number] {
    const half = dome.offsetWidth / 2;
    return [
      Math.max(0, window.innerWidth / 2 - half),
      Math.max(0, window.innerHeight / 2 - half),
    ];
  }

  function onPointerDown(e: PointerEvent) {
    if (!hitsDome(e)) return;
    // Pick up wherever the previous animation left it, so grabbing the lens
    // mid-flight or mid-return doesn't snap.
    [tx, ty] = readTranslate();
    prevTx = tx;
    prevTy = ty;
    phase = 'dragging';
    vx = 0;
    vy = 0;
    trackX = e.clientX;
    trackY = e.clientY;
    trackTime = performance.now();
    dome.classList.add('dragging');
  }

  function onPointerMove(e: PointerEvent) {
    if (phase !== 'dragging') return;
    const now = performance.now();
    const dt = (now - trackTime) / 1000;
    if (dt > 0.002) {
      // Exponential smoothing: raw per-event deltas are far too jumpy to seed
      // a throw with.
      const instX = (e.clientX - trackX) / dt;
      const instY = (e.clientY - trackY) / dt;
      vx = vx * 0.7 + instX * 0.3;
      vy = vy * 0.7 + instY * 0.3;
      trackX = e.clientX;
      trackY = e.clientY;
      trackTime = now;
    }
  }

  function onPointerUp() {
    if (phase !== 'dragging') return;
    [tx, ty] = readTranslate();
    phase = 'flying';
    releasedAt = performance.now();
    dome.classList.remove('dragging');
  }

  function startReturn() {
    fromX = tx;
    fromY = ty;
    returnT = 0;
    // Zeroed so the ballistic integrator can't fight the tween.
    vx = 0;
    vy = 0;
    phase = 'returning';
  }

  /** Reflect off a wall, losing energy and sending a ripple through the glass. */
  function bounceAxis(pos: number, vel: number, limit: number): [number, number] {
    if (pos > limit) {
      // Mirror the overshoot back inside so a fast throw doesn't visibly clip
      // through the edge before reversing.
      return [limit - (pos - limit) * RESTITUTION, -vel * RESTITUTION];
    }
    if (pos < -limit) {
      return [-limit + (-limit - pos) * RESTITUTION, -vel * RESTITUTION];
    }
    return [pos, vel];
  }

  function registerImpact(speed: number) {
    if (reduced) return;
    const strength = Math.min(Math.abs(speed) / MAX_SPEED, 1);
    if (strength < 0.04) return;
    // Take the stronger of the existing and new ripple rather than summing, so
    // a burst of rapid bounces can't stack into a wobble spike.
    rippleAmp = Math.max(rippleAmp * Math.exp(-rippleAge / RIPPLE_DECAY_S), strength);
    rippleAge = 0;
  }

  function tick(now: number) {
    const dt = lastNow ? Math.min((now - lastNow) / 1000, 0.05) : 0;
    lastNow = now;
    rippleAge += dt;

    if (phase === 'dragging') {
      // The library is writing transform this frame; stay out of its way. It
      // also re-renders the lens itself while its own drag is live, so there's
      // nothing for the caller to mark.
      measuredSpeed = Math.hypot(vx, vy);
      moved = false;
      return;
    }

    if (phase === 'flying') {
      tx += vx * dt;
      ty += vy * dt;

      const [limX, limY] = bounds();
      const preX = vx;
      const preY = vy;
      [tx, vx] = bounceAxis(tx, vx, limX);
      [ty, vy] = bounceAxis(ty, vy, limY);
      if (vx !== preX) registerImpact(preX);
      if (vy !== preY) registerImpact(preY);

      const decay = Math.pow(AIR_DRAG, dt);
      vx *= decay;
      vy *= decay;

      const spent = Math.hypot(vx, vy) < BOUNCE_FLOOR;
      const elapsed = now - releasedAt;
      if ((spent && elapsed > RETURN_HOLD_MS) || elapsed > MAX_FLY_MS) startReturn();
    } else if (phase === 'returning') {
      returnT += dt;
      const p = Math.min(returnT / returnSeconds, 1);
      const k = 1 - smootherstep(p);
      tx = fromX * k;
      ty = fromY * k;
      if (p >= 1) {
        tx = 0;
        ty = 0;
        phase = 'idle';
      }
    }

    const dx = tx - prevTx;
    const dy = ty - prevTy;
    // Well below the 0.5px shift the library needs to consider a glass moved,
    // so this can't miss a change that would have mattered.
    moved = Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01;
    if (dt > 0) measuredSpeed = Math.hypot(dx, dy) / dt;
    prevTx = tx;
    prevTy = ty;

    const breath = 1 + breathAmount * Math.sin((now / BREATH_PERIOD_MS) * Math.PI * 2);
    dome.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${breath.toFixed(4)})`;
  }

  /**
   * Current glass response to motion. Read every frame by the config writer,
   * which quantizes it -- both values fall to zero at rest, so the writes stop
   * on their own once the lens settles.
   */
  function dynamics(): Dynamics {
    if (reduced) return { distortion: 0, refraction: 0 };

    const speedNorm = Math.min(measuredSpeed / MAX_SPEED, 1);
    // Eased so slow drags stay clean and only real speed ripples the glass.
    const eased = speedNorm * speedNorm;

    const ripple =
      rippleAmp > 0.001
        ? rippleAmp *
          Math.exp(-rippleAge / RIPPLE_DECAY_S) *
          Math.sin(rippleAge * RIPPLE_HZ * Math.PI * 2)
        : 0;

    return {
      distortion: Math.max(0, eased * SPEED_DISTORTION + ripple * IMPACT_DISTORTION),
      refraction: eased * SPEED_REFRACTION,
    };
  }

  root.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);

  return {
    tick,
    dynamics,
    isDragging: () => phase === 'dragging',
    /** True whenever the lens is moving, so callers can shed work per frame. */
    isActive: () => phase !== 'idle',
    /**
     * True on frames where we moved the lens ourselves, meaning its refraction
     * is now stale and the caller must mark it dirty. False during drag, when
     * the library renders on its own.
     */
    moved: () => moved,
    /** Reset the internal clock so a hidden tab doesn't resume with a huge dt. */
    resume: () => {
      lastNow = 0;
    },
    destroy() {
      root.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    },
  };
}
