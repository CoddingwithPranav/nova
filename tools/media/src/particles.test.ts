import { describe, expect, it } from 'vitest';
import { PARTICLE_PRESETS } from '@homelab/shared';
import { particleField, renderParticleFrame } from './particles.js';
import { buildArgs } from './args.js';

describe('particles', () => {
  it.each(PARTICLE_PRESETS)('%s loops without a seam: the frame after the last is the first', (preset) => {
    const field = particleField(preset, 90, 160, 60, 7);
    const first = renderParticleFrame(field, 0);
    // Frame 60 is t = 1: every motion must have come back round. Within one
    // level of rounding, since y + whole wraps is not always exact in floats.
    const wrapped = renderParticleFrame(field, 60);
    const worst = first.reduce((most, value, at) => Math.max(most, Math.abs(value - wrapped[at]!)), 0);
    expect(worst).toBeLessThanOrEqual(2);
  });

  it.each(PARTICLE_PRESETS)('%s draws something, and moves', (preset) => {
    const field = particleField(preset, 90, 160, 60, 3);
    const a = renderParticleFrame(field, 0);
    const b = renderParticleFrame(field, 17);
    expect(a.some((value) => value > 0)).toBe(true);
    expect(a.equals(b)).toBe(false);
  });

  it('is deterministic for a seed, and differs between seeds', () => {
    const one = renderParticleFrame(particleField('snow', 90, 160, 30, 11), 5);
    const again = renderParticleFrame(particleField('snow', 90, 160, 30, 11), 5);
    const other = renderParticleFrame(particleField('snow', 90, 160, 30, 12), 5);
    expect(one.equals(again)).toBe(true);
    expect(one.equals(other)).toBe(false);
  });

  it('builds a breathing still with the layer from stdin, screened over it', () => {
    const args = buildArgs({ operation: 'particles', inputs: ['still.png'], output: 'o.mp4', options: { durationSeconds: 10, aspect: '9:16' } });
    expect(args).toContain('pipe:0');
    expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', '360x640']);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('zoompan=');
    expect(graph).toContain('sin(2*PI*on/300)');
    expect(graph).toContain('s=1080x1920');
    expect(graph).toContain('blend=all_mode=screen');
    expect(args.slice(args.indexOf('-frames:v'), args.indexOf('-frames:v') + 2)).toEqual(['-frames:v', '300']);
  });

  it('draws a long video at 16:9', () => {
    const args = buildArgs({ operation: 'particles', inputs: ['still.png'], output: 'o.mp4', options: { durationSeconds: 10, aspect: '16:9' } });
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('s=1920x1080');
    expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', '640x360']);
  });
});
