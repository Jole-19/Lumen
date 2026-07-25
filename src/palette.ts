/**
 * Time-of-day palette.
 *
 * Four mood anchors placed on a circular 24h axis, interpolated
 * continuously so there is never a hard cut between moods. Each anchor
 * carries its glass parameters alongside its colors, so the dome's
 * brightness drifts with the sky rather than being tracked separately.
 */

export type Palette = {
  base: string;
  blobs: [string, string, string];
  glassBrightness: number;
  starOpacity: number;
};

type Anchor = {
  name: string;
  /** Center of the mood on a 24h axis; night sits at 25 (= 1am). */
  centerHour: number;
  base: string;
  blobs: [string, string, string];
  glassBrightness: number;
  starOpacity: number;
};

const ANCHORS: Anchor[] = [
  {
    name: 'morning',
    centerHour: 8,
    base: '#FFF3E0',
    blobs: ['#FFD9A0', '#FFB88C', '#F4A261'],
    glassBrightness: 0.02,
    starOpacity: 0,
  },
  {
    name: 'midday',
    centerHour: 14,
    base: '#F7FBFF',
    blobs: ['#DCEEFB', '#A9D6E5', '#F0F7FF'],
    glassBrightness: 0,
    starOpacity: 0,
  },
  {
    name: 'evening',
    centerHour: 19,
    base: '#3A2035',
    blobs: ['#F4845F', '#C86B85', '#8E4162'],
    glassBrightness: -0.1,
    starOpacity: 0.12,
  },
  {
    name: 'night',
    centerHour: 25,
    base: '#0B0B14',
    blobs: ['#1B1B3A', '#2D2A5E', '#0D0D1A'],
    glassBrightness: -0.25,
    starOpacity: 0.75,
  },
];

const STAR_COLOR = '#E8E8FF';

export { STAR_COLOR };

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Hermite ease between two edges; tolerates edge0 > edge1. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// ── sRGB <-> OKLab ────────────────────────────────────────────────
//
// Interpolating in OKLab rather than HSL keeps dawn and dusk blends
// perceptually even and sidesteps hue-wrap entirely: a shortest-arc HSL
// lerp from indigo to peach swings through magenta, which is pretty but
// unpredictable to tune.

type Rgb = [number, number, number];
type Lab = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const n =
    h.length === 3
      ? h
          .split('')
          .map((c) => c + c)
          .join('')
      : h;
  return [
    parseInt(n.slice(0, 2), 16) / 255,
    parseInt(n.slice(2, 4), 16) / 255,
    parseInt(n.slice(4, 6), 16) / 255,
  ];
}

export const srgbToLinear = (c: number) =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

const linearToSrgb = (c: number) =>
  c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

function rgbToOklab([r0, g0, b0]: Rgb): Lab {
  const r = srgbToLinear(r0);
  const g = srgbToLinear(g0);
  const b = srgbToLinear(b0);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToHex([L, A, B]: Lab): string {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;

  const rgb: Rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];

  return (
    '#' +
    rgb
      .map((c) => {
        const v = Math.round(clamp01(linearToSrgb(c)) * 255);
        return v.toString(16).padStart(2, '0');
      })
      .join('')
  );
}

/** Blend two hex colors in OKLab. */
export function mix(hexA: string, hexB: string, t: number): string {
  const a = rgbToOklab(hexToRgb(hexA));
  const b = rgbToOklab(hexToRgb(hexB));
  return oklabToHex([lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]);
}

/** Relative luminance, used to keep the chrome legible over the scene. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (
    0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
  );
}

// ── Time -> palette ───────────────────────────────────────────────

export function fractionalHour(date = new Date()): number {
  return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
}

/**
 * Interpolate the palette for a given fractional hour.
 *
 * Hours before the morning anchor are shifted onto [8, 32) so the
 * night -> morning leg is one continuous ramp instead of a wrap.
 */
export function paletteAt(hour: number): Palette {
  const h = hour < ANCHORS[0].centerHour ? hour + 24 : hour;

  // Segment bounds, with morning repeated at +24 to close the loop.
  const centers = [...ANCHORS.map((a) => a.centerHour), ANCHORS[0].centerHour + 24];

  let i = 0;
  while (i < centers.length - 2 && h >= centers[i + 1]) i++;

  const from = ANCHORS[i];
  const to = ANCHORS[(i + 1) % ANCHORS.length];
  const t = smoothstep(centers[i], centers[i + 1], h);

  const base = mix(from.base, to.base, t);
  const blobs = from.blobs.map((c, k) => mix(c, to.blobs[k], t)) as [
    string,
    string,
    string,
  ];

  return {
    base,
    blobs,
    glassBrightness: lerp(from.glassBrightness, to.glassBrightness, t),
    starOpacity: lerp(from.starOpacity, to.starOpacity, t),
  };
}
