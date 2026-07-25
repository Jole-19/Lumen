# Lumen

Drop in a photo and inspect it through a floating dome of liquid glass. The lens
is a real WebGL refraction of whatever sits behind it, and it can be thrown
around the screen — it bounces off the edges, ripples with the impact, and eases
its way back to center.

Built on [LiquidGlass](https://liquid-glass.ybouane.com/).

## Running it

```bash
pnpm install
pnpm dev
```

Then open the printed URL (`http://localhost:5173` by default). A dev server is
required — the library embeds font CSS for its DOM captures, which needs
CORS-friendly font loading and won't work off `file://`.

`pnpm build` typechecks and produces a static bundle in `dist/`.

### Install it with pnpm, not npm

`@ybouane/liquidglass` ships a `postinstall` that runs `patch-package`, which
isn't among its dependencies. Under npm this doesn't fail cleanly — it hangs
indefinitely partway through extracting the tree. pnpm surfaces it as a plain
error instead, and `package.json` lists the package under
`pnpm.neverBuiltDependencies` so the script is skipped entirely.

If you must use npm, `npm install --ignore-scripts` works. The postinstall isn't
needed: the published `dist/` is already built.

## Interaction

| Action | Effect |
| --- | --- |
| **Choose image** | Opens a file picker |
| Drop an image on the window | Same, by drag and drop |
| Paste an image | Same, from the clipboard |
| **Clear** / `Escape` | Remove the photo and fall back to the generated sky |
| Drag the lens | Throw it. It flies, bounces off the edges, and eases home |

Uploads persist across reloads. The chrome fades out after four seconds of
inactivity and any pointer movement brings it back.

## How it fits together

```
#root                     position: relative, never captured by the shader
├── #sky    <canvas>      the entire scene, and the only layer the lens samples
│                         mood blobs at 512px, or the photo at viewport res
└── #dome   .glass        empty; the library injects its shader canvas here

#photo  <img>             outside #root, display:none — a decoder, not a layer
```

Only the scene lives in `#root`, and only as direct children — the library's
compositor walks root's immediate children and gives `canvas`/`img`/`video` a fast
`drawImage` path that skips `html-to-image` entirely.

`#root` holds exactly one layer under the lens, and that's a performance decision
rather than a simplification. Every frame the lens moves, the library re-composes
each child behind it, and its `<img>` path is markedly worse than its canvas path:
it calls `getComputedStyle` per frame to resolve `object-fit`, then rescales from
the full-size source. `#sky` composites the photo itself, so the library is left
with a single 1:1 canvas blit — the fastest path it has.

### All chrome lives outside #root

The buttons, wordmark, hint text and drop indicator are deliberately *not* in
`#root`. Anything inside would be rasterized through `html-to-image` every time
it changed, and re-captured whenever the lens passed over it. Outside, it costs
the shader nothing.

That's also why the buttons are CSS `backdrop-filter` rather than real glass
elements. A second glass element would mean another shader pass every frame, and
the dome needs that budget to stay smooth while it's being thrown. Real WebGL
glass for the hero, cheap frosted CSS for the furniture.

### The uploaded image

The `<img>` is a decoder, not a layer. Setting `.src` and awaiting `decode()`
yields a drawable source with known natural dimensions; `#sky` then composites it
with cover-fit done by hand in canvas coordinates.

Files are stored in IndexedDB as blobs. Blob URLs are same-origin, which
matters — a cross-origin image would taint the canvas and silently disable the
glass effect for the whole root. That's also why there's no `?image=` parameter
for remote URLs.

Oversized uploads are downscaled once on import, to the longest edge the display
can actually resolve (viewport × DPR, capped at 2560px), and the shrunk version is
what gets stored. Reading samples out of a 6000px texture buys nothing when the
image is only ever shown at viewport size.

The scene canvas is capped at 2× DPR for the same reason. The library renders the
lens at the display's full `devicePixelRatio` with no ceiling of its own, and every
stage of its pipeline scales with that squared.

With a photo loaded, `#sky` composites the image plus a light scrim: a 10% palette
wash and a vignette that darkens toward the corners. Both used to be far heavier,
with the extra color pooled in the *middle* — that existed to keep the clock legible
over an arbitrary image, and once the clock was gone it was only muddying the photo.
Pushing the color to the edges instead frames the image and leaves the subject clean.

The scrim is also held still when a photo is loaded, and only redrawn when the
palette itself moves — minutes apart. Every background repaint drags a shader pass
along with it, and animating two blobs at 16% alpha underneath a photo was costing
ten passes a second for a change nobody could see.

The chrome's light/dark theme can't come from the palette in this mode, since the
palette knows nothing about your photo. Instead the image is sampled down to
32x32 (replicating `cover` cropping), the mean luminance of the center region is
measured and blended toward the palette base by however much the scrim covers it,
and the theme is picked from that. Drop a bright photo and the chrome goes dark;
drop a dark one and it goes light.

## Motion and physics

Throwing is ballistic with wall bounces: velocity is integrated per frame,
reflected at the viewport edges with `RESTITUTION` energy retained, and bled off
by `AIR_DRAG`. Overshoot past an edge is mirrored back inside so a hard throw
doesn't visibly clip through before reversing.

**The return is a fixed-duration tween on a quintic smoothstep, not a spring.** A
damped spring approaches its target asymptotically, which shows up as a slow
crawl over the last few pixels with no definite end. Smootherstep
(`6t⁵ − 15t⁴ + 10t³`) has zero velocity *and* zero acceleration at both ends, so
the lens leaves rest and arrives at rest without a visible kink, finishes at a
known time, and is frame-rate independent.

Motion also drives the glass itself. `motion.ts` exposes a `dynamics()` reading
that maps speed onto additive `distortion` and `refraction`, quadratically eased
so slow drags stay clean and only real speed ripples the lens. Each bounce
registers an impact that adds a decaying sine ripple on top, so you can watch the
hit travel through the glass. Speed is measured from actual frame-to-frame
movement rather than the physics velocity, so it stays correct during the tween
as well as the throw.

### Keeping a throw smooth

Three things exist purely to protect the frame budget while the lens moves:

- **The background repaint is skipped while the lens is in flight.** A moving
  lens already forces a shader pass every frame; repainting the sky on top of
  that is what makes a throw stutter. Pausing a very slow drift for under a
  second is imperceptible.
- **`data-config` writes are quantized coarsely.** The attribute is observed and
  re-parsed on every string change, so `syncConfig()` writes only when a
  quantized value actually moves. Both dynamics decay to zero at rest, so the
  writes stop by themselves once the lens settles.
- **`domeConfig()` is the single writer of `data-config`.** Time-of-day
  brightness and motion dynamics both feed through it; two independent writers
  would overwrite each other.

### Moving the lens *does* need invalidation

This one is a trap. The library caches each glass's center and compares it to
detect movement — but that check lives inside its per-element render path, behind a
frame-level early-out that only passes when something is explicitly dirty,
something is `data-dynamic`, or **its own** drag is active. Move a glass element
yourself and the shader never re-runs. The already-rendered canvas simply travels
with the element, so the lens carries a frozen slice of the background across the
screen instead of refracting what's actually behind it.

It's a confusing bug to chase, because dragging looks perfect: the library
re-renders unconditionally while it owns the drag. Only throws and the return leg
show it. So `motion.ts` reports whether it wrote a new position, and the frame loop
marks the lens dirty when it did.

The breathing scale is the deliberate exception. It changes only the scale, and
glass canvases are sized from `offsetWidth`/`offsetHeight` specifically so CSS
transforms don't trigger re-renders — which keeps a ±1% breath a free GPU composite
of already-rendered pixels rather than 60 shader passes a second at rest.

### Transform ownership

`motion.ts` owns `dome.style.transform`, with one handoff: the library's drag
handler writes `transform: translate(...)` directly and would clobber the
breathing scale, so while a drag is live we stop writing and let it drive, then
read the translation back out of the computed matrix on release. Our hit test
mirrors the library's exactly so the two can never disagree about whether a drag
is happening. The library exposes no drag velocity, so the pointer is tracked in
parallel to give a flick real inertia.

Because both we and the library overwrite `transform` wholesale, the dome is
centered with `left`/`top` calc rather than `translate(-50%, -50%)`.

## What actually costs frames

Worth stating plainly, because it's easy to guess wrong: **no value in the glass
config reduces per-pixel work.** Reading the shader source settles it — every pixel
takes six `texture2D` samples (three from the sharp texture, three from the blur
texture) and evaluates two hash calls for the micro-distortion noise, all of it
branchless. `chromAberration: 0`, `blurAmount: 0` and `distortion: 0` change what
those samples *look* like, not how many there are.

`blurAmount: 0` is the one real saving, and it's upstream of the shader: it skips
twelve Gaussian blur passes in `uploadAndBlur`. The shader still reads the blur
texture regardless, it just finds an unblurred copy there.

So the only lever is pixels, and per moving frame the pipeline touches the lens
area about five times over — a white fill of the scene canvas, a blit of each
contributing child, a full copy into the crop canvas, a `texImage2D` upload, and a
final copy of the WebGL output back into the panel's 2D canvas. Nearly all of that
is CPU-side canvas traffic and cross-context copying rather than shading, and all
of it scales with area × DPR².

Which is why the levers that exist here are: fewer pixels (lens size, the 2× DPR
cap), fewer contributing children (one), and fewer frames that need shading at all
(the frozen scrim).

Note the asymmetry that falls out of this: a *moving* lens has to re-shade every
frame no matter what, because the region it samples changed. A *still* lens
re-shades only when the scene under it changes. That's why the sky repaint is
skipped during a throw but the dirty mark is not — one is optional, the other is
what makes the refraction correct.

### Adaptive resolution

Frame cost depends on the display's DPR and the GPU, and neither is knowable up
front, so the lens is measured rather than guessed. Frame time is sampled only
while the lens is moving — the one time the full pipeline runs — and averaged; if it
comes out above 20ms the lens shrinks a step, below 13.5ms it grows one, to a floor
of 60%. The gap between the thresholds is hysteresis, so a lens that lands between
them is left alone instead of hunting.

Adjustments are applied only once the lens is at rest. Resizing mid-flight would
reallocate the shader canvas and pop the lens visibly. `?debug` shows the current
diameter and quality factor alongside the FPS.

## URL parameters

| Param | Effect |
| --- | --- |
| `?debug` | FPS readout, plus the current lens diameter and adaptive quality factor |
| `?hour=21.5` | Freezes the palette at that fractional hour, for previewing moods |

## Tuning

| Where | Knob |
| --- | --- |
| `main.ts` | `DOME_SCALE` / `DOME_MAX` — **the only real performance lever**, since area is the one thing that changes how much work happens. `QUALITY_MIN`, `SLOW_FRAME_MS` and `FAST_FRAME_MS` tune the governor riding on top of it. |
| `main.ts` `domeConfig()` | `BEVEL_DEPTH` is bevel depth as a fraction of the radius, at `0.42`, and `BASE_REFRACTION` scales the bend. Easy to overdo: much past this the ray bending folds the sampled image back on itself and the lens reads as a smear rather than a magnifier. Free either way — purely a look decision. |
| `motion.ts` | `RETURN_MS` (return travel time), `RETURN_HOLD_MS`, `RESTITUTION` (bounciness), `AIR_DRAG` (glide), `BOUNCE_FLOOR` |
| `motion.ts` liquid | `SPEED_DISTORTION`, `SPEED_REFRACTION`, `IMPACT_DISTORTION`, `RIPPLE_HZ`, `RIPPLE_DECAY_S`, `MAX_SPEED`. Free to raise — the noise is evaluated per pixel whatever the amplitude — so this is a taste call. Past ~0.15 it reads as a glitch rather than as liquid. |
| `motion.ts` breath | `BREATH_PERIOD_MS`, `BREATH_AMOUNT`. Keep the amount small: the library samples from the scaled bounding rect but sizes its canvas from `offsetWidth`, so a large scale drifts the refraction out of register. |
| `sky.ts` | `SCRIM_ALPHA`, `SCRIM_VIGNETTE_ALPHA` — how strongly a photo is tempered |
| `palette.ts` | `ANCHORS` — each mood's colors, glass brightness and starlight, plus its `centerHour`. Colors interpolate in OKLab and moods are bracketed on a circular 24h axis, so there are no hard cuts. |

`prefers-reduced-motion` disables the breathing, freezes the sky drift,
suppresses the liquid wobble and shortens the return, and the render loop pauses
entirely while the tab is hidden.
