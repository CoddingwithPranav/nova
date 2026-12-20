import { describe, expect, test } from 'vitest';
import {
  MAX_SCENES,
  MAX_TOTAL_SECONDS,
  videoFrameCount,
  videoSpecFrom,
  videoSpecInputSchema,
} from './video-spec.js';

const scene = {
  heading: 'Ready',
  body: 'A safe parameterized scene.',
  accent: '#dff463',
  durationSeconds: 2,
};

const valid = { title: 'Launch story', format: '1280x720' as const, scenes: [scene] };

describe('a scene video specification', () => {
  test('resolves to trusted render parameters with the frame rate fixed', () => {
    expect(videoSpecFrom(videoSpecInputSchema.parse(valid))).toEqual({
      title: 'Launch story',
      width: 1280,
      height: 720,
      fps: 30,
      scenes: [scene],
    });
  });

  test.each(['1280x720', '720x1280', '1080x1080'])('accepts the %s frame', (format) => {
    expect(videoSpecInputSchema.parse({ ...valid, format }).format).toBe(format);
  });

  test('refuses a frame the composition is not laid out for', () => {
    expect(() => videoSpecInputSchema.parse({ ...valid, format: '1920x1080' })).toThrow();
  });

  test('refuses an accent that is not a six-digit hex colour', () => {
    expect(() =>
      videoSpecInputSchema.parse({ ...valid, scenes: [{ ...scene, accent: 'red' }] }),
    ).toThrow(/six-digit hex/);
  });

  test('refuses more scenes than the composition takes', () => {
    expect(() =>
      videoSpecInputSchema.parse({
        ...valid,
        scenes: Array.from({ length: MAX_SCENES + 1 }, () => scene),
      }),
    ).toThrow();
  });

  test('refuses a run longer than the ceiling, however few scenes it is', () => {
    expect(() =>
      videoSpecInputSchema.parse({
        ...valid,
        scenes: Array.from({ length: MAX_SCENES }, () => ({ ...scene, durationSeconds: 10 })),
      }),
    ).toThrow(new RegExp(`${MAX_TOTAL_SECONDS} seconds`));
  });

  test('refuses a scene shorter or longer than the composition animates for', () => {
    expect(() =>
      videoSpecInputSchema.parse({ ...valid, scenes: [{ ...scene, durationSeconds: 0.5 }] }),
    ).toThrow();
    expect(() =>
      videoSpecInputSchema.parse({ ...valid, scenes: [{ ...scene, durationSeconds: 11 }] }),
    ).toThrow();
  });

  /**
   * The security property, and the reason the spec is rebuilt field by field
   * rather than passed through: the composition renders only what is named
   * here, so no caller can hand Remotion a component name, a JSX tree or a
   * script by adding a key to the request.
   */
  test('drops anything it was not asked for', () => {
    const parsed = videoSpecInputSchema.parse({
      ...valid,
      component: 'ArbitraryCode',
      scenes: [{ ...scene, onRender: 'fetch("http://evil")' }],
    });

    expect('component' in parsed).toBe(false);
    expect('onRender' in parsed.scenes[0]!).toBe(false);
    expect('component' in videoSpecFrom(parsed)).toBe(false);
  });

  test('counts frames from the total duration and the fixed rate', () => {
    const spec = videoSpecFrom(
      videoSpecInputSchema.parse({
        ...valid,
        scenes: [scene, { ...scene, durationSeconds: 3 }],
      }),
    );
    expect(videoFrameCount(spec)).toBe(150);
  });

  test('trims the whitespace a textarea leaves behind', () => {
    const parsed = videoSpecInputSchema.parse({
      ...valid,
      title: '  Launch story  ',
      scenes: [{ ...scene, heading: ' Ready ' }],
    });
    expect(parsed.title).toBe('Launch story');
    expect(parsed.scenes[0]!.heading).toBe('Ready');
  });
});
