import { LiquidGlass } from '@ybouane/liquidglass';

import {
  fractionalHour,
  paletteAt,
  relativeLuminance,
  type Palette,
} from './palette';
import { createSky, SCRIM_CENTER_MIX } from './sky';
import { createMotion, type Dynamics } from './motion';
import { createBackground } from './background';

/** Sky repaint rate. The drift is slow enough that 10fps reads as smooth. */
const SKY_INTERVAL_MS = 100;

/** Multiplier on blob drift time. Lower is calmer. */
const DRIFT_SCALE = 1;

/**
 * Lens diameter as a fraction of the smaller viewport axis, and its bounds.
 *
 * Area is the *only* performance lever that exists for the lens. Nothing in the
 * glass config reduces per-pixel work: the shader always takes six texture
 * samples per pixel and always evaluates its noise, whatever `chromAberration`,
 * `blurAmount` and `distortion` are set to. So when frames are short, the only
 * real answer is fewer pixels -- which is what the governor below does.
 */
const DOME_SCALE = 0.4;
const DOME_MAX = 380;
const DOME_MIN = 220;

/**
 * Adaptive resolution. Frame cost depends on the display's DPR and the GPU, and
 * neither is knowable up front, so the lens is measured under load and resized
 * to fit the budget rather than guessed at.
 *
 * The gap between the two thresholds is the hysteresis that stops it hunting: a
 * lens that lands between them after an adjustment is left alone.
 */
const SLOW_FRAME_MS = 20; // below ~50fps
const FAST_FRAME_MS = 13.5; // comfortably above 60fps
const QUALITY_MIN = 0.6;
const QUALITY_STEP = 0.1;
/** Frames of measured motion required before trusting a verdict. */
const QUALITY_SAMPLES = 24;

let quality = 1;

/** Idle delay before the chrome fades out of the way. */
const UI_IDLE_MS = 4000;

const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
/** ?hour=21.5 freezes the palette, for previewing moods without waiting. */
const FROZEN_HOUR = (() => {
  const raw = parseFloat(params.get('hour') ?? '');
  // A malformed value has to fall through to the real clock rather than
  // propagate NaN into every interpolation downstream.
  return Number.isFinite(raw) && raw >= 0 && raw < 24 ? raw : null;
})();

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const root = document.querySelector<HTMLElement>('#root')!;
const skyCanvas = document.querySelector<HTMLCanvasElement>('#sky')!;
const photo = document.querySelector<HTMLImageElement>('#photo')!;
const dome = document.querySelector<HTMLElement>('#dome')!;
const ui = document.querySelector<HTMLElement>('#ui')!;
const emptyState = document.querySelector<HTMLElement>('#empty')!;
const pickBtn = document.querySelector<HTMLButtonElement>('#pick')!;
const clearBtn = document.querySelector<HTMLButtonElement>('#clear')!;
const fileInput = document.querySelector<HTMLInputElement>('#file')!;
const dropHint = document.querySelector<HTMLElement>('#drop-hint')!;
const fpsEl = document.querySelector<HTMLElement>('#fps')!;

const sky = createSky(skyCanvas);

let metrics = computeMetrics();

function computeMetrics() {
  const vmin = Math.min(window.innerWidth, window.innerHeight);
  const ideal = Math.min(DOME_MAX, vmin * DOME_SCALE);
  const domeSize = Math.round(Math.max(DOME_MIN, ideal * quality));
  return { domeSize, domeRadius: domeSize / 2 };
}

function applyMetrics() {
  metrics = computeMetrics();
  const s = document.documentElement.style;
  s.setProperty('--dome-size', `${metrics.domeSize}px`);
  s.setProperty('--dome-radius', `${metrics.domeRadius}px`);
  sky.resize();
}

const BASE_REFRACTION = 0.62;

/**
 * Bevel depth as a fraction of the radius.
 *
 * This is the optics knob, and it's easy to overdo. At 0.72 with refraction
 * above 1.0 the ray bending is so extreme that the sampled image folds back on
 * itself and the lens reads as a smear rather than a magnifier -- and every one
 * of those samples still costs shader time. 0.42 with a moderate refraction
 * gives a clean magnified center that bends toward the rim.
 */
const BEVEL_DEPTH = 0.42;

/**
 * bevelMode 1 with cornerRadius == the element's radius gives the dome its
 * half-sphere silhouette.
 *
 * This is the single writer of data-config. Both the time-of-day brightness and
 * the motion-driven distortion feed through here, because two independent
 * writers would overwrite each other's values.
 */
function domeConfig(brightness: number, dyn: Dynamics) {
  return JSON.stringify({
    bevelMode: 1,
    cornerRadius: metrics.domeRadius,
    zRadius: Math.round(metrics.domeRadius * BEVEL_DEPTH),
    refraction: BASE_REFRACTION + dyn.refraction,
    distortion: dyn.distortion,
    blurAmount: 0,
    // Free, as it turns out: the shader samples all three color channels at
    // offset coordinates whatever this is set to, so zeroing it saves nothing.
    // Purely a look decision.
    chromAberration: 0.035,
    edgeHighlight: 0.06,
    specular: 0.4,
    fresnel: 1.1,
    // Neutral glass on purpose: the scene carries the color, the lens only
    // bends it and shifts brightness with the hour.
    tintStrength: 0,
    saturation: 0,
    brightness,
    shadowOpacity: 0.18,
    shadowSpread: 28,
    shadowOffsetY: 10,
    floating: true,
  });
}

function currentHour() {
  return FROZEN_HOUR ?? fractionalHour();
}

/** Everything about a palette that the sky layer actually draws. */
function keyOf(p: Palette) {
  return `${p.base}|${p.blobs.join(',')}|${p.starOpacity.toFixed(2)}`;
}

let photoActive = false;
let photoLuminance: number | null = null;

/**
 * Keep the chrome readable over whatever is behind it. Over a generated sky the
 * palette knows its own background; over a photo it doesn't, so the sampled
 * photo luminance is blended toward the palette base by however much the scrim
 * covers it.
 */
function applyUiTheme(p: Palette) {
  const lum =
    photoActive && photoLuminance !== null
      ? photoLuminance * (1 - SCRIM_CENTER_MIX) +
        relativeLuminance(p.base) * SCRIM_CENTER_MIX
      : relativeLuminance(p.base);

  const light = lum > 0.4;
  const s = document.documentElement.style;
  s.setProperty('--ui-fg', light ? '#16161a' : '#f5f5f7');
  s.setProperty('--ui-fg-dim', light ? 'rgb(22 22 26 / 60%)' : 'rgb(245 245 247 / 62%)');
  s.setProperty('--ui-panel', light ? 'rgb(255 255 255 / 46%)' : 'rgb(255 255 255 / 10%)');
  s.setProperty(
    '--ui-panel-hover',
    light ? 'rgb(255 255 255 / 62%)' : 'rgb(255 255 255 / 16%)',
  );
  s.setProperty('--ui-edge', light ? 'rgb(0 0 0 / 12%)' : 'rgb(255 255 255 / 20%)');
  s.setProperty('--ui-shadow', light ? 'rgb(0 0 0 / 14%)' : 'rgb(0 0 0 / 28%)');
}

async function boot() {
  applyMetrics();

  // Webfonts must be resolved before init(): the library embeds font CSS up
  // front so its captures use the same glyph metrics as the live DOM.
  try {
    await Promise.all([
      document.fonts.load('200 17px Inter'),
      document.fonts.load('300 13px Inter'),
    ]);
    await document.fonts.ready;
  } catch {
    /* Fall back to system-ui rather than blocking the scene. */
  }

  const drift = reducedMotion ? 0 : DRIFT_SCALE;

  let palette = paletteAt(currentHour());
  let elapsed = 0;
  // Held in a mutable binding rather than closed over as a const, so the
  // background callback below can safely fire before init() resolves.
  let instance: LiquidGlass | null = null;

  // Over a photo the scrim is held still: two blobs at 16% alpha drifting under
  // an image is invisible, and animating it would mean repainting -- and
  // re-shading the lens -- forever for nothing.
  const paintSky = () => sky.paint(palette, elapsed, photoActive ? 0 : drift, photoActive);

  const background = createBackground({
    photo,
    hint: dropHint,
    input: fileInput,
    onChange: (state) => {
      photoActive = state.active;
      photoLuminance = state.luminance;
      emptyState.classList.toggle('hidden', state.active);
      clearBtn.hidden = !state.active;
      applyUiTheme(palette);
      // Hands the decoded image to the scene canvas, which also resizes it:
      // viewport resolution with a photo to magnify, 512px without.
      sky.setPhoto(state.active ? photo : null);
      paintSky();
      instance?.markChanged();
      wake();
    },
  });

  // Awaited before init(), so a remembered background is already on screen for
  // the library's first capture instead of popping in a frame later.
  await background.restore();

  applyUiTheme(palette);
  paintSky();
  document.body.style.background = palette.base;
  dome.dataset.config = domeConfig(palette.glassBrightness, {
    distortion: 0,
    refraction: 0,
  });

  instance = await LiquidGlass.init({ root, glassElements: [dome] });
  const glass = instance;
  const motion = createMotion(root, dome, { reducedMotion });

  pickBtn.addEventListener('click', () => background.open());
  clearBtn.addEventListener('click', () => void background.clear());

  if (DEBUG) fpsEl.hidden = false;

  const t0 = performance.now();
  let lastSky = 0;
  let lastFps = 0;
  let lastBase = palette.base;
  let paletteKey = keyOf(palette);
  let configKey = '';
  let rafId = 0;
  let lastFrame = 0;
  let frameAvg = 0;
  let samples = 0;

  /**
   * Resize the lens to whatever this machine can actually sustain.
   *
   * Frame time is only sampled while the lens is moving, since that's the only
   * time the full pipeline runs, and the verdict is only acted on once it comes
   * to rest -- resizing mid-flight would realloc the shader canvas and pop the
   * lens visibly.
   */
  function governQuality() {
    if (samples < QUALITY_SAMPLES) return;

    const next =
      frameAvg > SLOW_FRAME_MS
        ? quality - QUALITY_STEP
        : frameAvg < FAST_FRAME_MS
          ? quality + QUALITY_STEP
          : quality;

    samples = 0;
    frameAvg = 0;

    const clamped = Math.max(QUALITY_MIN, Math.min(1, next));
    if (clamped === quality) return;

    quality = clamped;
    applyMetrics();
    // The radius drives the bevel geometry, so the config has to be rewritten.
    configKey = '';
    syncConfig();
    paintSky();
    glass.markChanged();
  }

  /**
   * Rewrite data-config only when a quantized value actually moves. The
   * attribute is observed and re-parsed on every string change, so writing it
   * unconditionally would re-shade the lens every frame forever. Both dynamics
   * fall to zero at rest, which lets the writes stop on their own.
   *
   * Quantized coarsely on purpose: this fires during a throw, which is exactly
   * when the frame budget is tightest.
   */
  function syncConfig() {
    const dyn = motion.dynamics();
    const b = Math.round(palette.glassBrightness * 100) / 100;
    const d = Math.round(dyn.distortion * 20) / 20;
    const r = Math.round(dyn.refraction * 20) / 20;
    const key = `${b}|${d}|${r}`;
    if (key === configKey) return;
    configKey = key;
    dome.dataset.config = domeConfig(b, { distortion: d, refraction: r });
  }

  function frame(now: number) {
    motion.tick(now);
    elapsed = (now - t0) / 1000;
    syncConfig();

    // The scene behind the lens hasn't changed, but which part of it the lens
    // covers has, so the shader has to re-run against the new sample region.
    // Without this the library never re-renders a lens we moved ourselves and
    // the old refraction rides along with it, carrying a frozen slice of the
    // background across the screen. Dragging looked fine only because the
    // library re-renders unconditionally while its own drag is live.
    if (motion.moved()) glass.markChanged(dome);

    const moving = motion.isActive();
    if (lastFrame) {
      const dt = now - lastFrame;
      // Anything longer than this is a background tab or a stall, not a slow
      // frame, and would poison the average.
      if (moving && dt < 200) {
        frameAvg += (dt - frameAvg) / ++samples;
      }
    }
    lastFrame = now;
    if (!moving) governQuality();

    // Skipped while the lens is in flight. A moving lens already forces a
    // shader pass every frame, and repainting the background on top of that is
    // what makes a throw stutter. Pausing the drift for under a second is
    // imperceptible; a janky throw is not.
    if (!moving && now - lastSky >= SKY_INTERVAL_MS) {
      lastSky = now;
      palette = paletteAt(currentHour());
      const key = keyOf(palette);

      // With a photo the scrim is static, so it only needs redrawing when the
      // palette itself moves -- which is minutes apart. Every repaint drags a
      // shader pass along with it, so skipping them takes the idle cost from
      // ten passes a second down to none.
      if (!photoActive || key !== paletteKey) {
        paintSky();
        glass.markChanged(skyCanvas);
      }
      paletteKey = key;

      if (palette.base !== lastBase) {
        lastBase = palette.base;
        document.body.style.background = palette.base;
        applyUiTheme(palette);
      }
    }

    if (DEBUG && now - lastFps >= 500) {
      lastFps = now;
      fpsEl.textContent = `${Math.round(glass.fps)} FPS · ${metrics.domeSize}px · q${quality.toFixed(1)}`;
    }

    rafId = requestAnimationFrame(frame);
  }
  rafId = requestAnimationFrame(frame);

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      applyMetrics();
      // The lens radius changed, so the bevel geometry has to be rewritten.
      configKey = '';
      syncConfig();
      paintSky();
      glass.markChanged();
    }, 150);
  });

  // This is meant to be left running for hours on a spare display; there's no
  // reason to burn cycles while it's hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    } else if (!rafId) {
      motion.resume();
      lastSky = 0;
      // Otherwise the first frame back carries the whole hidden duration.
      lastFrame = 0;
      rafId = requestAnimationFrame(frame);
    }
  });
}

// ── Chrome auto-hide ──────────────────────────────────────────────

let idleTimer = 0;

function wake() {
  ui.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => ui.classList.add('idle'), UI_IDLE_MS);
}

// Listeners are passive: none of them need to block scrolling or dragging, and
// this path runs on every pointer move.
for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const) {
  window.addEventListener(ev, wake, { passive: true });
}
wake();

boot();
