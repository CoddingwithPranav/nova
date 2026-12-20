/**
 * Raster → SVG, ported from vectorize-studio's pure core.
 *
 * One engine: visioncortex vtracer. Its npm package *is* a Node wasm-bindgen
 * build, so it loads here with no bundler plugin, and its `bw` clustering with
 * adaptive thresholding covers the line-art case the studio sent to Potrace —
 * `esm-potrace-wasm` is browser-only and throws on `require` under Node
 * (tried, 2026-09-26).
 */

/** Options understood by vtracer (camelCase, see @visioncortex/vtracer's index.d.ts). */
export interface VtracerOptions {
  clustering: 'color-cluster' | 'bw';
  hierarchical: 'stacked' | 'cutout';
  mode: 'spline' | 'polygon' | 'pixel';
  /** Discard patches smaller than N px. */
  filterSpeckle: number;
  /** Significant bits per RGB channel (1–8). More = more colours. */
  colorPrecision: number;
  /** Colour difference between gradient layers (0–255). Less = more layers. */
  layerDifference: number;
  /** Min angle (deg) to be treated as a corner. */
  cornerThreshold: number;
  lengthThreshold: number;
  maxIterations: number;
  spliceThreshold: number;
  /** Decimal places in path coordinates. */
  pathPrecision: number;
  /** `bw` only: Bradley–Roth adaptive thresholding, for uneven lighting. */
  adaptive?: boolean;
}

export interface VectorizeParams {
  options: VtracerOptions;
  /** Downscale the input so its longest side is at most this. */
  maxSide: number;
}

const base: VtracerOptions = {
  clustering: 'color-cluster',
  hierarchical: 'stacked',
  mode: 'spline',
  filterSpeckle: 4,
  colorPrecision: 6,
  layerDifference: 16,
  cornerThreshold: 60,
  lengthThreshold: 4,
  maxIterations: 10,
  spliceThreshold: 45,
  pathPrecision: 2,
};

const vt = (o: Partial<VtracerOptions>, maxSide = 2048): VectorizeParams => ({ options: { ...base, ...o }, maxSide });

export const PRESETS = {
  logo: {
    label: 'Logo — flat colours, crisp corners, small file',
    value: vt({ colorPrecision: 5, layerDifference: 24, filterSpeckle: 6, cornerThreshold: 60 }, 1600),
  },
  illustration: {
    label: 'Illustration — many colours, smooth curves',
    value: vt({ colorPrecision: 7, layerDifference: 12, filterSpeckle: 4, cornerThreshold: 90 }),
  },
  photo: {
    label: 'Photo — painterly, keeps gradients as layers',
    value: vt({ colorPrecision: 8, layerDifference: 32, filterSpeckle: 10, cornerThreshold: 180 }, 1280),
  },
  pixel: {
    label: 'Pixel art — exact square pixels',
    value: vt({ mode: 'pixel', colorPrecision: 8, layerDifference: 0, filterSpeckle: 0 }, 512),
  },
  lineart: {
    label: 'Line art (black & white) — ink, text and sketches',
    value: vt({ clustering: 'bw', adaptive: true, filterSpeckle: 2, cornerThreshold: 60 }, 3000),
  },
} as const satisfies Record<string, { label: string; value: VectorizeParams }>;

export type PresetId = keyof typeof PRESETS;
export const PRESET_IDS = Object.keys(PRESETS) as [PresetId, ...PresetId[]];

/**
 * A starting preset from the image itself: distinct colours (4 bits per
 * channel) among opaque pixels of a ~16k sample. Flat art has few; photos
 * have thousands.
 */
export function suggestPresetId(rgba: Uint8Array, width: number, height: number): 'logo' | 'illustration' | 'photo' {
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor((width * height) / 16384)) * 4;
  for (let i = 0; i + 3 < rgba.length; i += step) {
    if (rgba[i + 3]! < 128) continue;
    seen.add(((rgba[i]! >> 4) << 8) | ((rgba[i + 1]! >> 4) << 4) | (rgba[i + 2]! >> 4));
  }
  if (seen.size <= 48) return 'logo';
  if (seen.size <= 400) return 'illustration';
  return 'photo';
}

export const countPaths = (svg: string): number =>
  (svg.match(/<(path|rect|circle|ellipse|polygon|polyline)\b/g) ?? []).length;

/** Make sure an SVG has a viewBox so it scales, using the given size when missing. */
export function ensureViewBox(svg: string, width: number, height: number): string {
  if (/viewBox=/i.test(svg)) return svg;
  return svg.replace(/<svg\b/i, `<svg viewBox="0 0 ${width} ${height}"`);
}

/** Paints transparent pixels onto white, in place — `bw` thresholding reads a clear pixel as black. */
export function flattenAlpha(rgba: Uint8Array): void {
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3]! / 255;
    if (a === 1) continue;
    rgba[i] = Math.round(rgba[i]! * a + 255 * (1 - a));
    rgba[i + 1] = Math.round(rgba[i + 1]! * a + 255 * (1 - a));
    rgba[i + 2] = Math.round(rgba[i + 2]! * a + 255 * (1 - a));
    rgba[i + 3] = 255;
  }
}

export interface VectorResult {
  svg: string;
  width: number;
  height: number;
  paths: number;
  preset: PresetId;
}

/**
 * Encoded image in, SVG out: decode + downscale with sharp, trace, viewBox,
 * SVGO. vtracer is synchronous and holds the event loop for its run — 0.2 s
 * for a logo, ~1.4 s for a 1600×2000 photo on two cores, which is why every
 * preset caps the longest side.
 */
export async function vectorizeImage(
  bytes: Buffer,
  choice: PresetId | 'auto',
  overrides: { maxSide?: number | undefined; optimize: boolean },
): Promise<VectorResult> {
  const sharp = (await import('sharp')).default;
  const probeSide = overrides.maxSide ?? 2048;
  const decoded = await sharp(bytes)
    .rotate()
    .resize({ width: probeSide, height: probeSide, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let pixels = new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
  let { width, height } = decoded.info;
  const preset: PresetId = choice === 'auto' ? suggestPresetId(pixels, width, height) : choice;
  const params = PRESETS[preset].value;
  const maxSide = overrides.maxSide ?? params.maxSide;

  if (Math.max(width, height) > maxSide) {
    const smaller = await sharp(decoded.data, { raw: { width, height, channels: 4 } })
      .resize({ width: maxSide, height: maxSide, fit: 'inside' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    pixels = new Uint8Array(smaller.data.buffer, smaller.data.byteOffset, smaller.data.byteLength);
    ({ width, height } = smaller.info);
  }

  if (params.options.clustering === 'bw') flattenAlpha(pixels);

  const vtracer = await loadVtracer();
  let svg = ensureViewBox(vtracer.convertPixels(pixels, width, height, params.options), width, height);
  if (overrides.optimize) svg = await optimizeSvg(svg);

  return { svg, width, height, paths: countPaths(svg), preset };
}

/** SVGO multipass; preset-default keeps the viewBox in v4, so output stays scalable. */
export async function optimizeSvg(svg: string, floatPrecision = 2): Promise<string> {
  try {
    const { optimize } = await import('svgo');
    return optimize(svg, { multipass: true, floatPrecision, plugins: ['preset-default'] }).data;
  } catch {
    return svg; // never lose a result to the optimiser
  }
}

interface Vtracer {
  convertPixels(rgba: Uint8Array, width: number, height: number, options?: object): string;
}

export async function loadVtracer(): Promise<Vtracer> {
  // A CommonJS wasm-bindgen module: the functions arrive on `default`.
  const mod = (await import('@visioncortex/vtracer')) as unknown as Vtracer & { default?: Vtracer };
  return mod.default ?? mod;
}
