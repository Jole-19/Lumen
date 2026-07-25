/**
 * Uploaded photo backgrounds.
 *
 * The <img> here is never displayed; it exists to decode a blob into something
 * drawable with known natural dimensions. `sky.ts` composites it into the scene
 * canvas, which keeps the lens sampling a single layer.
 *
 * Files arrive by drag-and-drop or paste and are kept in IndexedDB as blobs,
 * so the display survives a reload. Blob URLs are same-origin, which matters:
 * a cross-origin image would taint the canvas and silently kill the glass
 * effect for the entire root.
 */

import { srgbToLinear } from './palette';

const DB_NAME = 'lumen';
const DB_VERSION = 1;
const STORE = 'assets';
const KEY = 'background';

/** Absolute ceiling on a stored image's longest edge, in pixels. */
const MAX_EDGE = 2560;

export type BackgroundState = {
  active: boolean;
  /**
   * Mean relative luminance of the image region behind the clock, or null when
   * no photo is loaded. Drives the chrome's light/dark theme, since the
   * palette's own base color says nothing about an arbitrary photo.
   */
  luminance: number | null;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(blob: Blob): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(blob, KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbGet(): Promise<Blob | null> {
  const db = await openDb();
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(KEY);
    req.onsuccess = () => resolve((req.result as Blob) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return blob;
}

async function idbDelete(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/**
 * Shrink an oversized upload to roughly what the display can actually show.
 *
 * This is the single biggest performance win available here. The shader
 * resamples whatever is behind the lens on every frame the lens moves, and a
 * straight-from-camera 6000px photo makes each of those samples read from a huge
 * texture for no visible benefit — the image is only ever presented at viewport
 * size. Downscaling once on import makes every subsequent frame cheaper, and
 * shrinks what goes into IndexedDB as a side effect.
 */
async function downscale(blob: Blob): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return blob;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const target = Math.min(
    MAX_EDGE,
    Math.round(Math.max(window.innerWidth, window.innerHeight) * dpr),
  );
  const longest = Math.max(bitmap.width, bitmap.height);
  const scale = Math.min(1, target / longest);

  if (scale >= 1) {
    bitmap.close();
    return blob;
  }

  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const cx = c.getContext('2d')!;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();

  const out = await new Promise<Blob | null>((resolve) =>
    c.toBlob(resolve, 'image/webp', 0.92),
  );
  return out ?? blob;
}

/**
 * Average luminance of the middle of the image, replicating object-fit: cover
 * cropping so we measure the pixels that actually end up behind the lens.
 */
function sampleLuminance(img: HTMLImageElement): number {
  const size = 32;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const cx = c.getContext('2d', { willReadFrequently: true })!;

  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  const scale = Math.max(size / iw, size / ih);
  const sw = size / scale;
  const sh = size / scale;
  cx.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, size, size);

  const inset = size / 4;
  const data = cx.getImageData(inset, inset, size / 2, size / 2).data;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum +=
      0.2126 * srgbToLinear(data[i] / 255) +
      0.7152 * srgbToLinear(data[i + 1] / 255) +
      0.0722 * srgbToLinear(data[i + 2] / 255);
  }
  return sum / (data.length / 4);
}

export function createBackground(opts: {
  photo: HTMLImageElement;
  hint: HTMLElement;
  input: HTMLInputElement;
  onChange: (state: BackgroundState) => void;
}) {
  const { photo, hint, input, onChange } = opts;
  let url: string | null = null;
  let dragDepth = 0;

  async function show(blob: Blob, persist: boolean) {
    const next = URL.createObjectURL(blob);
    photo.src = next;
    try {
      await photo.decode();
    } catch {
      // Corrupt or unsupported file: drop it and leave the current
      // background alone rather than showing a broken image.
      URL.revokeObjectURL(next);
      if (!url) photo.removeAttribute('src');
      return;
    }

    if (url) URL.revokeObjectURL(url);
    url = next;

    let luminance: number | null = null;
    try {
      luminance = sampleLuminance(photo);
    } catch {
      /* Sampling is an optimization; fall back to the palette's own color. */
    }

    if (persist) {
      try {
        await idbPut(blob);
      } catch {
        /* Private-mode or quota failure just means it won't survive reload. */
      }
    }

    onChange({ active: true, luminance });
  }

  async function accept(file: File | null | undefined) {
    if (!file || !file.type.startsWith('image/')) return;
    // Store the shrunk version, so a reload doesn't pay for the original again.
    await show(await downscale(file), true);
  }

  async function clear() {
    if (!url) return;
    URL.revokeObjectURL(url);
    url = null;
    photo.removeAttribute('src');
    try {
      await idbDelete();
    } catch {
      /* Nothing to do; the in-memory state is already cleared. */
    }
    onChange({ active: false, luminance: null });
  }

  function setHint(on: boolean) {
    hint.classList.toggle('visible', on);
  }

  function onDragEnter(e: DragEvent) {
    e.preventDefault();
    dragDepth++;
    setHint(true);
  }

  function onDragOver(e: DragEvent) {
    // Required, or the browser navigates to the file instead of firing drop.
    e.preventDefault();
  }

  function onDragLeave(e: DragEvent) {
    e.preventDefault();
    // Counted rather than cleared on any leave: dragging across child
    // elements fires leave/enter pairs that would flicker the hint.
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setHint(false);
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragDepth = 0;
    setHint(false);
    void accept(e.dataTransfer?.files?.[0]);
  }

  function onPaste(e: ClipboardEvent) {
    const item = [...(e.clipboardData?.items ?? [])].find((i) =>
      i.type.startsWith('image/'),
    );
    void accept(item?.getAsFile());
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') void clear();
  }

  function onInputChange() {
    const file = input.files?.[0];
    // Reset first, so picking the same file twice in a row still fires change.
    input.value = '';
    void accept(file);
  }

  input.addEventListener('change', onInputChange);
  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('drop', onDrop);
  window.addEventListener('paste', onPaste);
  window.addEventListener('keydown', onKeyDown);

  return {
    /** Reinstate a previously dropped image. Await before init() so the first
     *  composed frame already has it. */
    async restore() {
      try {
        const blob = await idbGet();
        if (blob) await show(blob, false);
      } catch {
        /* No stored background, or IndexedDB unavailable. */
      }
    },
    clear,
    /** Open the native file picker. */
    open() {
      input.click();
    },
    destroy() {
      input.removeEventListener('change', onInputChange);
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('keydown', onKeyDown);
      if (url) URL.revokeObjectURL(url);
    },
  };
}
