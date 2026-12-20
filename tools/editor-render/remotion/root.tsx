import React from 'react';
import { Composition } from 'remotion';
import { durationOf, emptyTimeline } from '@homelab/shared';
import { TimelineComposition, type TimelineCompositionProps } from './timeline-composition';

const defaultProps: TimelineCompositionProps = { timeline: emptyTimeline('9:16'), assets: {}, showPending: false };

export const RemotionRoot: React.FC = () => (
  <Composition
    id="EditorTimeline"
    component={TimelineComposition}
    width={1080}
    height={1920}
    fps={30}
    durationInFrames={30}
    defaultProps={defaultProps}
    calculateMetadata={({ props }) => ({
      width: props.timeline.width,
      height: props.timeline.height,
      fps: props.timeline.fps,
      durationInFrames: durationOf(props.timeline),
    })}
  />
);
