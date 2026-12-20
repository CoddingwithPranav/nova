'use client';

import { useGestures } from './gesture-provider';

/**
 * The camera's input, and nothing an operator has to look at.
 *
 * There used to be a preview card pinned bottom-right — a mirrored video of
 * your own hand with a progress ring on it — and it was in the way on every
 * page whether or not you were gesturing. The vocabulary it also carried now
 * lives in Nova (`GestureNote`), where it is read when it is wanted rather
 * than shown permanently.
 *
 * The `<video>` itself has to stay: it is what `HandLandmarker` reads each
 * frame. It is hidden with size and clipping rather than `display: none` or
 * `hidden`, because a video that is not laid out is a video the browser may
 * stop decoding — and then the camera light is on and nothing is being read.
 *
 * That the camera is open is still never ambiguous: the lamp in the vitals
 * rail says so on every page, and it is the only thing that does now.
 */
export function GestureHud() {
  const { enabled, videoRef } = useGestures();

  if (!enabled) return null;

  return (
    <video
      ref={videoRef}
      muted
      playsInline
      aria-hidden
      tabIndex={-1}
      className="pointer-events-none fixed bottom-0 left-0 size-px opacity-0"
    />
  );
}
