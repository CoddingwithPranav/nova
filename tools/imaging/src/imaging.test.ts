import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { alphaChannel, refineMask } from './background-core.js';
import { ASPECT_PIXELS, pollinationsUrl } from './generate.js';
import { stemOf } from './common.js';
import { countPaths, ensureViewBox, flattenAlpha, PRESETS, suggestPresetId, vectorizeImage } from './vector-core.js';

/** Two flat colour halves — a logo, as far as any heuristic is concerned. */
async function twoTone(width = 64, height = 48): Promise<Buffer> {
  const left = await sharp({ create: { width: width / 2, height, channels: 3, background: '#e11d48' } }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: '#2563eb' } })
    .composite([{ input: left, left: 0, top: 0 }])
    .png()
    .toBuffer();
}

describe('svg helpers', () => {
  it('adds a viewBox only when missing', () => {
    expect(ensureViewBox('<svg width="10" height="5"></svg>', 10, 5)).toBe('<svg viewBox="0 0 10 5" width="10" height="5"></svg>');
    const has = '<svg viewBox="0 0 1 1"></svg>';
    expect(ensureViewBox(has, 9, 9)).toBe(has);
  });

  it('counts shapes', () => expect(countPaths('<svg><path d=""/><rect/><path d=""/><g/></svg>')).toBe(3));

  it('flattens transparency onto white', () => {
    const px = new Uint8Array([0, 0, 0, 0, 10, 20, 30, 255]);
    flattenAlpha(px);
    expect([...px]).toEqual([255, 255, 255, 255, 10, 20, 30, 255]);
  });
});

describe('preset suggestion', () => {
  it('calls flat art a logo and noise a photo', () => {
    const flat = new Uint8Array(64 * 64 * 4).fill(255);
    expect(suggestPresetId(flat, 64, 64)).toBe('logo');

    const noisy = new Uint8Array(128 * 128 * 4);
    let state = 12345;
    const next = () => (state = (state * 1103515245 + 12345) % 2 ** 31) >> 16 & 255;
    for (let i = 0; i < noisy.length; i += 4) {
      noisy[i] = next();
      noisy[i + 1] = next();
      noisy[i + 2] = next();
      noisy[i + 3] = 255;
    }
    expect(suggestPresetId(noisy, 128, 128)).toBe('photo');
  });

  it('ignores transparent pixels', () => {
    const clear = new Uint8Array(32 * 32 * 4);
    expect(suggestPresetId(clear, 32, 32)).toBe('logo');
  });

  it('keeps line art on black-and-white clustering', () => {
    expect(PRESETS.lineart.value.options.clustering).toBe('bw');
  });
});

describe('vectorizeImage', () => {
  it('traces a PNG into a scalable SVG with both colours', async () => {
    const result = await vectorizeImage(await twoTone(), 'auto', { optimize: true });
    expect(result.preset).toBe('logo');
    expect(result.svg).toMatch(/viewBox="0 0 64 48"/);
    expect(result.svg.toLowerCase()).toContain('e11d48');
    expect(result.svg.toLowerCase()).toContain('2563eb');
    expect(result.paths).toBeGreaterThanOrEqual(1);
    expect(result.width).toBe(64);
  });

  it('downscales to the requested side', async () => {
    const result = await vectorizeImage(await twoTone(400, 200), 'logo', { maxSide: 100, optimize: false });
    expect(result.width).toBe(100);
    expect(result.height).toBe(50);
  });

  it('traces line art', async () => {
    const result = await vectorizeImage(await twoTone(), 'lineart', { optimize: false });
    expect(result.preset).toBe('lineart');
    expect(result.svg).toMatch(/<svg/);
  });
});

describe('mask', () => {
  it('leaves the matte alone at hardness 0 and thresholds it at 1', () => {
    const mask = { data: new Uint8Array([0, 100, 128, 200, 255]), width: 5, height: 1 };
    expect(refineMask(mask, 0)).toBe(mask);
    expect([...refineMask(mask, 1).data]).toEqual([0, 0, 255, 255, 255]);
  });

  it('reads the alpha of interleaved pixels', () => {
    expect([...alphaChannel([1, 2, 3, 9, 4, 5, 6, 8], 2, 1, 4)]).toEqual([9, 8]);
  });
});

describe('pollinations', () => {
  it('builds the anonymous URL with the aspect in pixels', () => {
    const url = new URL(pollinationsUrl('a fox & a hen', { aspect: '9:16', seed: 7, model: 'sana' }));
    expect(url.host).toBe('image.pollinations.ai');
    expect(decodeURIComponent(url.pathname)).toBe('/prompt/a fox & a hen');
    expect(url.searchParams.get('width')).toBe(String(ASPECT_PIXELS['9:16'][0]));
    expect(url.searchParams.get('height')).toBe('1344');
    expect(url.searchParams.get('seed')).toBe('7');
    expect(url.searchParams.get('nologo')).toBe('true');
  });
});

describe('stemOf', () => {
  it('strips the extension and unsafe characters', () => {
    expect(stemOf('my logo (final).png', 'x')).toBe('my-logo-final');
    expect(stemOf('.png', 'image')).toBe('image');
  });
});
