import type { FaceSample } from '@homelab/timeline';

/**
 * Where the face is, through a clip (docs/editor.md, Auto-reframe). Runs in
 * the browser on MediaPipe's face detector — the dashboard already ships
 * `@mediapipe/tasks-vision` for gestures — over frames sampled every `step`
 * seconds of the item. The answer feeds `reframeKeyframes`, which turns it
 * into a smoothed pan; nothing here edits the timeline.
 *
 * The video is read with `crossOrigin="use-credentials"`: the API serves it
 * with CORS for the dashboard's origin, and a canvas painted from a video
 * without it is tainted, which MediaPipe cannot read.
 */
export async function sampleFaces(
  url: string,
  range: { sourceStart: number; seconds: number; speed: number },
  onProgress: (fraction: number) => void,
  step = 0.4,
): Promise<{ samples: FaceSample[]; width: number; height: number }> {
  const vision = await import('@mediapipe/tasks-vision');
  const files = await vision.FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm');
  const detector = await vision.FaceDetector.createFromOptions(files, {
    baseOptions: {
      modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
      delegate: 'CPU',
    },
    runningMode: 'IMAGE',
    minDetectionConfidence: 0.5,
  });
  const video = document.createElement('video');
  video.crossOrigin = 'use-credentials';
  video.muted = true;
  video.preload = 'auto';
  video.src = url;
  try {
    await once(video, 'loadedmetadata');
    const width = video.videoWidth;
    const height = video.videoHeight;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 480 / width);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No 2D canvas in this browser');
    const samples: FaceSample[] = [];
    const count = Math.max(1, Math.ceil(range.seconds / step));
    for (let i = 0; i <= count; i += 1) {
      const t = Math.min(range.seconds, i * step);
      video.currentTime = Math.min(video.duration - 0.05, range.sourceStart + t * range.speed);
      await once(video, 'seeked');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const result = detector.detect(canvas);
      // The biggest face is the subject.
      const face = [...result.detections].sort((a, b) => (b.boundingBox?.width ?? 0) * (b.boundingBox?.height ?? 0) - (a.boundingBox?.width ?? 0) * (a.boundingBox?.height ?? 0))[0];
      const box = face?.boundingBox;
      if (box) samples.push({ t, cx: (box.originX + box.width / 2) / canvas.width, cy: (box.originY + box.height / 2) / canvas.height });
      onProgress((i + 1) / (count + 1));
    }
    return { samples, width, height };
  } finally {
    detector.close();
    video.removeAttribute('src');
    video.load();
  }
}

function once(target: HTMLVideoElement, event: 'loadedmetadata' | 'seeked'): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      target.removeEventListener(event, done);
      target.removeEventListener('error', fail);
      resolve();
    };
    const fail = () => {
      target.removeEventListener(event, done);
      target.removeEventListener('error', fail);
      reject(new Error('The video could not be read for reframing'));
    };
    target.addEventListener(event, done);
    target.addEventListener('error', fail);
  });
}
