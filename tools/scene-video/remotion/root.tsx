import React from 'react';
import { Composition } from 'remotion';
import { SceneVideo, type VideoSpec } from './scene-video';

const defaultProps: VideoSpec = {
  title: 'Antigravity Studio',
  width: 1280,
  height: 720,
  fps: 30,
  scenes: [{ heading: 'A rendered idea', body: 'Built from a trusted, parameterized composition.', accent: '#dff463', durationSeconds: 3 }],
};

export const RemotionRoot: React.FC = () => <Composition
  id="SceneVideo"
  component={SceneVideo}
  width={defaultProps.width}
  height={defaultProps.height}
  fps={defaultProps.fps}
  durationInFrames={defaultProps.fps * 3}
  defaultProps={defaultProps}
  calculateMetadata={({ props }) => ({
    width: props.width,
    height: props.height,
    fps: props.fps,
    durationInFrames: Math.ceil(props.scenes.reduce((total, scene) => total + scene.durationSeconds, 0) * props.fps),
  })}
/>;