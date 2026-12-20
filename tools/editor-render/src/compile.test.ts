import { describe, expect, it } from 'vitest';
import { emptyTimeline, type MediaItem, type Timeline } from '@homelab/shared';
import { atempoChain, compileTimeline, whyNotFfmpeg } from './compile.js';

function media(id: string, from: number, duration: number, extra: Partial<MediaItem> = {}): MediaItem {
  return {
    id, trackId: 'v1', from, durationInFrames: duration, type: 'media', mediaKind: 'video', assetId: id,
    sourceInFrames: 0, speed: 1, volume: 1, fadeInFrames: 0, fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 },
    keyframes: {},
    ...extra,
  };
}

const probe = { durationSeconds: 10, width: 1920, height: 1080, fps: 30, hasVideo: true, hasAudio: true };
const files = { a: { path: '/a.mp4', probe }, b: { path: '/b.mp4', probe }, m: { path: '/m.mp3', probe: { ...probe, hasVideo: false, width: null, height: null } } };

describe('whyNotFfmpeg', () => {
  it('accepts plain cuts with music', () => {
    const t: Timeline = { ...emptyTimeline(), items: [media('a', 0, 60), media('b', 60, 30), { ...media('m', 0, 90), trackId: 'a1', mediaKind: 'audio' }] };
    expect(whyNotFfmpeg(t)).toBeNull();
  });

  it('refuses what only the Player draws', () => {
    expect(whyNotFfmpeg({ ...emptyTimeline(), items: [media('a', 0, 60, { transform: { x: 5, y: 0, scale: 1, rotation: 0, opacity: 1 } })] })).toMatch(/moved/);
    expect(whyNotFfmpeg({ ...emptyTimeline(), items: [{ id: 't', trackId: 't1', from: 0, durationInFrames: 30, type: 'text', text: 'hi', style: { font: 'Inter', size: 72, weight: 800, color: '#fff', stroke: '#000', strokeWidth: 6, align: 'center', animation: 'typewriter' }, transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, keyframes: {} }] })).toMatch(/types/);
    const overlay = { ...emptyTimeline(), tracks: [...emptyTimeline().tracks, { id: 'v2', kind: 'overlay' as const, name: 'O', muted: false, locked: false, hidden: false }], items: [media('a', 0, 60), { ...media('b', 0, 60), trackId: 'v2' }] };
    expect(whyNotFfmpeg(overlay)).toMatch(/more than one track/);
  });
});

describe('atempoChain', () => {
  it('chains outside 0.5–2', () => {
    expect(atempoChain(1)).toEqual([]);
    expect(atempoChain(4)).toEqual(['atempo=2', 'atempo=2']);
    expect(atempoChain(0.25)).toEqual(['atempo=0.5', 'atempo=0.5']);
    expect(atempoChain(1.5)).toEqual(['atempo=1.5']);
  });
});

describe('compileTimeline', () => {
  it('fills gaps, trims sources and mixes sound', () => {
    const t: Timeline = {
      ...emptyTimeline('9:16', 30),
      items: [media('a', 30, 60, { sourceInFrames: 15 }), media('b', 90, 30, { speed: 2 }), { ...media('m', 0, 150), trackId: 'a1', mediaKind: 'audio', volume: 0.5 }],
    };
    const args = compileTimeline({ timeline: t, files, output: '/out.mp4', quality: 'draft', format: 'mp4' });
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // A leading gap, two clips, a trailing gap to the music's end.
    expect(graph).toContain('color=c=0x000000:s=1080x1920:r=30:d=1,format=yuv420p,setsar=1[g0]');
    expect(graph).toContain('[g0][v1][v2][g3]concat=n=4:v=1:a=0[vout]');
    // Clip a seeks to its in-point; clip b reads twice its length at 2×.
    expect(args.join(' ')).toContain('-ss 0.5 -t 2 -i /a.mp4');
    expect(args.join(' ')).toContain('-ss 0 -t 2 -i /b.mp4');
    expect(graph).toContain('setpts=(PTS-STARTPTS)/2');
    expect(graph).toContain('adelay=1000|1000');
    expect(graph).toContain('atempo=2');
    expect(graph).toContain('volume=0.5');
    expect(graph).toContain('amix=inputs=3');
    expect(args.slice(-3)).toEqual(['-t', '5', '/out.mp4']);
  });

  it('is silent when nothing has sound', () => {
    const silent = { a: { path: '/a.mp4', probe: { ...probe, hasAudio: false } } };
    const args = compileTimeline({ timeline: { ...emptyTimeline(), items: [media('a', 0, 30)] }, files: silent, output: '/o.mp4', quality: 'final', format: 'mp4' });
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('anullsrc');
  });
});
