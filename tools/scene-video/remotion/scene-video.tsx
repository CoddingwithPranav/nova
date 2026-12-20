import React from 'react';
import { AbsoluteFill, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';

export type VideoScene = { heading: string; body: string; accent: string; durationSeconds: number };
export type VideoSpec = { title: string; width: number; height: number; fps: number; scenes: VideoScene[] };

const Scene: React.FC<{ scene: VideoScene; index: number }> = ({ scene, index }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const entrance = spring({ frame, fps, config: { damping: 18, stiffness: 110 } });
  const exit = interpolate(frame, [durationInFrames - 12, durationInFrames], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return <AbsoluteFill style={{ backgroundColor: '#111814', color: '#f6f8f3', overflow: 'hidden', fontFamily: 'sans-serif' }}>
    <div style={{ position: 'absolute', inset: 0, opacity: 0.18, backgroundImage: 'radial-gradient(circle at 1px 1px, #ffffff 1px, transparent 0)', backgroundSize: '32px 32px' }} />
    <div style={{ position: 'absolute', top: 54, left: 68, width: 54, height: 8, background: scene.accent }} />
    <div style={{ position: 'absolute', top: 50, right: 68, color: '#8f9b91', fontSize: 22 }}>{String(index + 1).padStart(2, '0')}</div>
    <div style={{ margin: 'auto 9%', opacity: exit, transform: `translateY(${(1 - entrance) * 70}px)` }}>
      <h1 style={{ maxWidth: 1040, margin: 0, fontSize: 76, lineHeight: 1.02, fontWeight: 700, letterSpacing: 0 }}>{scene.heading}</h1>
      <p style={{ maxWidth: 850, margin: '30px 0 0', color: '#c6cec7', fontSize: 31, lineHeight: 1.45, letterSpacing: 0 }}>{scene.body}</p>
    </div>
  </AbsoluteFill>;
};

export const SceneVideo: React.FC<VideoSpec> = ({ scenes, fps }) => {
  let from = 0;
  return <AbsoluteFill>{scenes.map((scene, index) => {
    const durationInFrames = Math.ceil(scene.durationSeconds * fps);
    const sequence = <Sequence key={`${index}-${scene.heading}`} from={from} durationInFrames={durationInFrames}><Scene scene={scene} index={index} /></Sequence>;
    from += durationInFrames;
    return sequence;
  })}</AbsoluteFill>;
};