/**
 * The layer underneath the lens: either soft mood blobs drifting across a
 * low-resolution canvas, or an uploaded photo with a light wash over it.
 *
 * This canvas is the *only* thing the lens samples, and that's deliberate.
 * Every frame the lens moves, the library re-composes each root child that sits
 * behind it, and its `<img>` path is markedly more expensive than its canvas
 * path -- it calls `getComputedStyle` per frame to resolve `object-fit`, then
 * scales from the full-size source. Compositing the photo in here ourselves
 * turns two children into one, drops that per-frame style resolution, and leaves
 * the library with a straight 1:1 canvas blit, which is the fastest path it has.
 *
 * With no photo the canvas stays deliberately tiny (512px wide): the browser's
 * smooth upscale supplies the softness for free and the repaint costs almost
 * nothing. With a photo it's sized to the viewport so the lens has real detail
 * to magnify.
 */

import { STAR_COLOR, type Palette } from './palette';

const SKY_W = 512;
const BLOB_COUNT = 4;
const STAR_COUNT = 140;

/**
 * Ceiling on the composited backdrop's device-pixel resolution.
 *
 * The library renders the lens at the display's full DPR with no cap of its own,
 * and every stage of its pipeline scales with that squared. Feeding it a backdrop
 * beyond 2x buys detail no one can see at the cost of frames everyone can feel.
 */
const MAX_DPR = 2;

/**
 * Flat palette wash laid over an uploaded photo — light, on purpose.
 *
 * This used to be far heavier, plus a pool of color concentrated in the middle,
 * because the clock had to stay legible on top of an arbitrary image. With the
 * clock gone that justification went with it, and all the wash was doing was
 * muddying the photo. Now it's a whisper of the time-of-day mood and nothing
 * more.
 */
const SCRIM_ALPHA = 0.1;

/** Corner darkening. Frames the image and helps the lens read against it. */
const SCRIM_VIGNETTE_ALPHA = 0.22;

/**
 * How far the scrim pulls the photo toward the palette base at the center, where
 * only the flat wash applies. Exported so the chrome's contrast can be judged
 * from the *composited* luminance rather than the raw photo's.
 */
export const SCRIM_CENTER_MIX = SCRIM_ALPHA;

type Blob = {
  /** Non-harmonic frequency pairs, so the drift never visibly loops. */
  fx1: number;
  fx2: number;
  fy1: number;
  fy2: number;
  fr: number;
  phase: number;
  radius: number;
  colorIndex: number;
};

type Star = { x: number; y: number; r: number; phase: number; freq: number };

/** Deterministic PRNG so star fields are stable across repaints. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBlobs(): Blob[] {
  const rand = mulberry32(0x10c1);
  const blobs: Blob[] = [];
  for (let i = 0; i < BLOB_COUNT; i++) {
    blobs.push({
      fx1: 0.0091 + rand() * 0.0064,
      fx2: 0.0203 + rand() * 0.0118,
      fy1: 0.0077 + rand() * 0.0059,
      fy2: 0.0169 + rand() * 0.0101,
      fr: 0.0113 + rand() * 0.0087,
      phase: rand() * Math.PI * 2,
      radius: 0.42 + rand() * 0.3,
      colorIndex: i % 3,
    });
  }
  return blobs;
}

function makeStars(): Star[] {
  const rand = mulberry32(0x5eed);
  const stars: Star[] = [];
  for (let i = 0; i < STAR_COUNT; i++) {
    stars.push({
      x: rand(),
      y: rand() * 0.92,
      r: 0.35 + rand() * 0.85,
      phase: rand() * Math.PI * 2,
      freq: 0.18 + rand() * 0.55,
    });
  }
  return stars;
}

export function createSky(canvas: HTMLCanvasElement) {
  // Opaque: this layer always covers itself completely, either with the palette
  // base or with a cover-fitted photo. Skipping the alpha channel spares the
  // compositor a blend over the whole canvas on every frame the lens moves.
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const blobs = makeBlobs();
  const stars = makeStars();

  let w = SKY_W;
  let h = SKY_W;
  let photo: HTMLImageElement | null = null;

  /** Hand over the decoded upload to composite, or null to go back to blobs. */
  function setPhoto(img: HTMLImageElement | null) {
    photo = img;
    resize();
  }

  function resize() {
    if (photo) {
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      w = Math.max(1, Math.round(window.innerWidth * dpr));
      h = Math.max(1, Math.round(window.innerHeight * dpr));
    } else {
      const aspect = window.innerHeight / Math.max(window.innerWidth, 1);
      w = SKY_W;
      h = Math.max(200, Math.round(SKY_W * aspect));
    }
    canvas.width = w;
    canvas.height = h;
  }

  /**
   * @param t     Seconds since boot, scaled by the caller for drift speed.
   * @param drift 0 disables motion entirely (reduced-motion).
   * @param scrim When a photo is loaded this layer becomes a translucent wash
   *              over it instead of an opaque generated sky.
   */
  function paint(palette: Palette, t: number, drift = 1, scrim = false) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';

    if (scrim) {
      paintScrim(palette);
      return;
    }

    ctx.fillStyle = palette.base;
    ctx.fillRect(0, 0, w, h);

    const span = Math.max(w, h);

    ctx.filter = 'blur(14px)';
    for (const b of blobs) {
      const tt = t * drift;
      const cx =
        (0.5 + 0.3 * Math.sin(tt * b.fx1 + b.phase) + 0.13 * Math.sin(tt * b.fx2)) * w;
      const cy =
        (0.5 + 0.28 * Math.sin(tt * b.fy1 + b.phase * 1.7) + 0.12 * Math.cos(tt * b.fy2)) *
        h;
      const r = span * b.radius * (1 + 0.12 * Math.sin(tt * b.fr + b.phase));

      const color = palette.blobs[b.colorIndex];
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      // Extra midpoint stops: a bare two-stop radial gradient reads as a
      // visible ring once it's magnified by the dome.
      grad.addColorStop(0, hexWithAlpha(color, 0.72));
      grad.addColorStop(0.45, hexWithAlpha(color, 0.34));
      grad.addColorStop(0.75, hexWithAlpha(color, 0.1));
      grad.addColorStop(1, hexWithAlpha(color, 0));
      ctx.fillStyle = grad;
      // Only the blob's own box, not the whole canvas: this is a blurred
      // draw, and blurring four full canvases per repaint is wasted work.
      // The gradient already reaches zero alpha at r, so nothing clips.
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    }
    ctx.filter = 'none';

    if (palette.starOpacity > 0.01) {
      ctx.fillStyle = STAR_COLOR;
      for (const s of stars) {
        // Scaled by drift too, so reduced-motion stills the twinkle as well
        // as the blobs.
        const twinkle = 0.55 + 0.45 * Math.sin(t * drift * s.freq + s.phase);
        ctx.globalAlpha = palette.starOpacity * twinkle * 0.7;
        ctx.beginPath();
        ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }
  }

  /**
   * The photo, cover-fitted, with the mood tinted over it: a light palette wash
   * and a vignette that darkens toward the corners.
   *
   * The vignette pushes color to the *edges* rather than the middle, which is
   * the opposite of what this did when it had a clock to keep legible. Framing
   * the image leaves the subject clean, where a center pool muted exactly the
   * part you actually want to look at.
   *
   * The drifting blobs that used to run here are gone. Their whole purpose was
   * to keep the scene alive, and since the drift is now frozen over a photo (so
   * the lens isn't re-shaded ten times a second for an invisible change) they
   * were contributing nothing but haze.
   */
  function paintScrim(palette: Palette) {
    if (!photo || !photo.complete || photo.naturalWidth === 0) {
      ctx.fillStyle = palette.base;
      ctx.fillRect(0, 0, w, h);
      return;
    }

    // object-fit: cover, by hand. The library used to derive this from computed
    // style every frame; done once here it costs nothing per frame.
    const scale = Math.max(w / photo.naturalWidth, h / photo.naturalHeight);
    const dw = photo.naturalWidth * scale;
    const dh = photo.naturalHeight * scale;
    ctx.drawImage(photo, (w - dw) / 2, (h - dh) / 2, dw, dh);

    ctx.globalAlpha = SCRIM_ALPHA;
    ctx.fillStyle = palette.base;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 1;

    const span = Math.hypot(w, h) / 2;
    const vignette = ctx.createRadialGradient(
      w / 2,
      h / 2,
      span * 0.42,
      w / 2,
      h / 2,
      span,
    );
    vignette.addColorStop(0, hexWithAlpha(palette.base, 0));
    vignette.addColorStop(1, hexWithAlpha(palette.base, SCRIM_VIGNETTE_ALPHA));
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, w, h);
  }

  resize();
  return { canvas, resize, paint, setPhoto };
}

function hexWithAlpha(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
