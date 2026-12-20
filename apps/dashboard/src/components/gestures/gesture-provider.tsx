'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  readGesture,
  pointerFor,
  readSwipe,
  zoomFor,
  type Gesture,
  type Landmark,
  type WristSample,
} from '@homelab/shared';

/**
 * One camera, for the whole lab.
 *
 * Gestures used to belong to Nova's page. Driving the rest of the app with them
 * means the loop has to outlive any one page — and it means there must be
 * exactly one of it, because two consumers would fight over the device.
 *
 * Two things are deliberate and both are about trust. It is **off by default
 * and remembered per browser**, since whether this machine has a camera worth
 * pointing at you is a property of the machine. And while it is on there is a
 * lit indicator in the vitals rail, because a camera that can be open on every
 * page must never be ambiguous about whether it is.
 */

const STORAGE_KEY = 'homelab.gestures';

/**
 * Frames a pose must persist before it counts — **per gesture**.
 *
 * The hold exists so that a gesture cannot fire on the way to itself: a hand
 * closing towards a thumbs-up passes through a fist, and confirming a spend on
 * that would be the worst possible false positive. That reasoning applies to
 * the three gestures with consequences and to nothing else.
 *
 * It used to be six frames for everything, and that is why this felt slower
 * than the prototype it came from — the prototype fired on a *single* frame,
 * with the same 1500 ms cooldown these keep. Switching a theme or turning a
 * page costs nothing and is undone by doing it again, so those are quick;
 * confirming and declining are deliberate.
 */
const HOLD_FRAMES: Partial<Record<GestureAction, number>> = {
  thumbsUp: 6,
  thumbsDown: 6,
};
const DEFAULT_HOLD_FRAMES = 2;
const COOLDOWN_MS = 1500;
const RELEASE_FRAMES = 12;
/** How much wrist history a swipe is read from. */
const TRAIL = 12;

export type GestureAction = Gesture | 'swipeLeft' | 'swipeRight' | 'swipeUp' | 'swipeDown';

function holdFor(gesture: Gesture): number {
  return HOLD_FRAMES[gesture] ?? DEFAULT_HOLD_FRAMES;
}

type Handler = () => void;

interface GestureContextValue {
  enabled: boolean;
  setEnabled: (on: boolean) => void;
  active: boolean;
  error: string | null;
  /** The pose being held right now, for the HUD. */
  gesture: Gesture;
  /** 0..1 through the hold, so the HUD can show what is about to fire. */
  progress: number;
  /** Camera distance while a clamp is steering it. */
  zoom: number | null;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /**
   * Where a pointing finger is aiming, 0..1 across the viewport, or null when
   * nobody is pointing. A ref, not state: it changes every frame, and a
   * surface that aims with it reads it from its own animation loop rather
   * than re-rendering the whole shell thirty times a second.
   */
  pointerRef: React.RefObject<{ x: number; y: number } | null>;
  register: (action: GestureAction, handler: Handler) => () => void;
  /** What the most recently mounted binding for each action is called. */
  labels: Partial<Record<GestureAction, string>>;
  describe: (action: GestureAction, label: string) => () => void;
}

const GestureContext = createContext<GestureContextValue | null>(null);

/** A swipe's direction, as the action it fires. */
const SWIPE_ACTIONS = {
  left: 'swipeLeft',
  right: 'swipeRight',
  up: 'swipeUp',
  down: 'swipeDown',
} as const satisfies Record<string, GestureAction>;

/** Vertical swipes repeat, so they wait a fifth as long as the rest. */
const SCROLL_COOLDOWN_MS = 300;

export function GestureProvider({ children }: { children: ReactNode }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [enabled, setEnabledState] = useState(false);
  const [active, setActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gesture, setGesture] = useState<Gesture>('none');
  const [progress, setProgress] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [labels, setLabels] = useState<Partial<Record<GestureAction, string>>>({});

  const zoomRef = useRef<number | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);

  /**
   * A stack per action, because a binding is contextual.
   *
   * The Nova surface rebinds open-palm to "stop the turn" while it is open, and
   * the page underneath gets its own meaning back when it closes. Last mounted
   * wins, and unmounting pops rather than clears — otherwise closing one
   * overlay would silently disable a binding another still holds.
   */
  const bindings = useRef(new Map<GestureAction, Handler[]>());

  useEffect(() => {
    try {
      setEnabledState(window.localStorage.getItem(STORAGE_KEY) === 'on');
    } catch {
      // Site data blocked. Gestures simply start off.
    }
  }, []);

  const setEnabled = useCallback((on: boolean) => {
    setEnabledState(on);
    try {
      window.localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off');
    } catch {
      // Not a reason to refuse the toggle.
    }
  }, []);

  const register = useCallback((action: GestureAction, handler: Handler) => {
    const stack = bindings.current.get(action) ?? [];
    stack.push(handler);
    bindings.current.set(action, stack);
    return () => {
      const current = bindings.current.get(action) ?? [];
      const index = current.lastIndexOf(handler);
      if (index >= 0) current.splice(index, 1);
    };
  }, []);

  const describe = useCallback((action: GestureAction, label: string) => {
    setLabels((current) => ({ ...current, [action]: label }));
    return () => setLabels((current) => ({ ...current, [action]: undefined }));
  }, []);

  const fire = useCallback((action: GestureAction) => {
    const stack = bindings.current.get(action);
    stack?.[stack.length - 1]?.();
  }, []);

  useEffect(() => {
    if (!enabled) {
      setActive(false);
      setGesture('none');
      setProgress(0);
      zoomRef.current = null;
      setZoom(null);
      return;
    }

    let stopped = false;
    let frame = 0;
    let stream: MediaStream | null = null;
    let landmarker: {
      detectForVideo(video: HTMLVideoElement, t: number): { landmarks?: Landmark[][] };
      close(): void;
    } | null = null;
    let last: Gesture = 'none';

    let held: Gesture = 'none';
    let heldFor = 0;
    let missedFrames = 0;
    const lastFired = new Map<GestureAction, number>();
    const trail: WristSample[] = [];

    void (async () => {
      try {
        // A camera is a secure-context API: on plain http to a LAN address
        // `mediaDevices` is simply absent, and the failure used to read as a
        // generic "could not start".
        if (!navigator.mediaDevices?.getUserMedia) {
          setError('The camera needs HTTPS (or localhost). Open the lab on its https address.');
          return;
        }
        // Lazy, because the WASM bundle is megabytes and most sessions never
        // turn this on.
        const vision = await import('@mediapipe/tasks-vision');
        const files = await vision.FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm',
        );
        landmarker = await vision.HandLandmarker.createFromOptions(files, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
            // The CPU delegate reads a hand the same way on every machine.
            // GPU inference is faster and its landmarks differ enough at the
            // margins to move a threshold, and the thresholds in
            // `gestures.ts` were measured against a CPU read.
            delegate: 'CPU',
          },
          numHands: 1,
          runningMode: 'VIDEO',
          // **These were missing, and their absence is why the prototype read
          // hands better.** The prototype ran `modelComplexity: 1` with both
          // confidences at 0.65; this ran on the library defaults of 0.5,
          // which accepts a half-seen hand and hands `gestures.ts` landmarks
          // that were never a pose. The thresholds are downstream of this, so
          // it is fixed here before any of them is touched.
          minHandDetectionConfidence: 0.65,
          minHandPresenceConfidence: 0.65,
          minTrackingConfidence: 0.65,
        });

        if (stopped) {
          landmarker.close();
          return;
        }

        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
        // The cleanup may have run while the camera was being opened — React's
        // StrictMode double-mount does exactly that — and it saw no stream to
        // stop. Stop it here, or the camera light stays on with nobody reading.
        if (stopped) {
          for (const track of stream.getTracks()) track.stop();
          landmarker.close();
          return;
        }

        const video = videoRef.current;
        if (!video) {
          for (const track of stream.getTracks()) track.stop();
          setError('Gesture control could not find its camera element. Reload the page.');
          return;
        }
        video.srcObject = stream;
        await video.play();
        setActive(true);
        setError(null);

        const tick = () => {
          frame = requestAnimationFrame(tick);
          if (stopped || !landmarker || video.readyState < 2) return;

          // Nothing to read while the tab is hidden, and a camera running
          // behind a background tab is battery spent on nobody.
          if (document.hidden) return;

          const result = landmarker.detectForVideo(video, performance.now());
          const hand = result.landmarks?.[0];
          const current = readGesture(hand, last);
          last = current;
          setGesture(current);
          pointerRef.current = current === 'point' ? pointerFor(hand) : null;

          // A clamp steers continuously rather than firing once, so it is read
          // before the hold logic.
          if (current === 'clamp' && hand) {
            const target = zoomFor(hand);
            if (target !== null) {
              const previous = zoomRef.current;
              const next = previous === null ? target : previous + (target - previous) * 0.25;
              if (previous === null || Math.abs(next - previous) > 0.02) {
                zoomRef.current = next;
                setZoom(next);
              }
            }
            missedFrames = 0;
          } else if (current === 'none') {
            missedFrames += 1;
            if (missedFrames > RELEASE_FRAMES && zoomRef.current !== null) {
              zoomRef.current = null;
              setZoom(null);
            }
          } else {
            missedFrames = 0;
          }

          // A swipe is motion, so it is read from where the wrist has been
          // rather than from the pose alone. Anchored on a pointing hand: a
          // palm moving across the frame is somebody reaching for the mouse.
          const wrist = hand?.[0];
          if (current === 'point' && wrist) {
            trail.push({ x: wrist.x, y: wrist.y, at: performance.now() });
            if (trail.length > TRAIL) trail.shift();
            const direction = readSwipe(trail);
            if (direction) {
              const action = SWIPE_ACTIONS[direction];
              const now = Date.now();
              // Scrolling is a repeated gesture in a way that turning a page
              // is not: holding the full cooldown between flicks makes a long
              // list unusable, so the vertical pair get a shorter one.
              const wait = direction === 'up' || direction === 'down' ? SCROLL_COOLDOWN_MS : COOLDOWN_MS;
              if (now - (lastFired.get(action) ?? 0) > wait) {
                lastFired.set(action, now);
                trail.length = 0;
                fire(action);
              }
            }
          } else if (trail.length) {
            trail.length = 0;
          }

          if (current === held) {
            heldFor += 1;
          } else {
            held = current;
            heldFor = 1;
          }

          const needed = holdFor(current);
          setProgress(
            current === 'none' || current === 'clamp' ? 0 : Math.min(1, heldFor / needed),
          );

          if (heldFor === needed && current !== 'none' && current !== 'clamp') {
            const now = Date.now();
            if (now - (lastFired.get(current) ?? 0) > COOLDOWN_MS) {
              lastFired.set(current, now);
              fire(current);
            }
          }
        };
        tick();
      } catch (cause) {
        if (stopped) return;
        // The one place every start-up failure lands — the CDN, the WASM, the
        // model, the camera. Without the cause in the console each of them
        // read as the same sentence.
        console.error('Gesture control failed to start', cause);
        setActive(false);
        setError(
          cause instanceof Error && cause.name === 'NotAllowedError'
            ? 'The camera is blocked. Allow it in the address bar.'
            : 'Gesture control could not start.',
        );
      }
    })();

    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      pointerRef.current = null;
      for (const track of stream?.getTracks() ?? []) track.stop();
      landmarker?.close();
      landmarker = null;
      setActive(false);
    };
  }, [enabled, fire]);

  const value = useMemo<GestureContextValue>(
    () => ({
      enabled,
      setEnabled,
      active,
      error,
      gesture,
      progress,
      zoom,
      videoRef,
      pointerRef,
      register,
      labels,
      describe,
    }),
    [enabled, setEnabled, active, error, gesture, progress, zoom, register, labels, describe],
  );

  return <GestureContext.Provider value={value}>{children}</GestureContext.Provider>;
}

export function useGestures(): GestureContextValue {
  const value = useContext(GestureContext);
  if (!value) throw new Error('useGestures must be used inside GestureProvider');
  return value;
}

/**
 * Bind one gesture, for as long as the component is mounted.
 *
 * `label` is what the HUD says the gesture will do, so the operator can see the
 * meaning change when an overlay takes it over.
 */
export function useGestureBinding(action: GestureAction, label: string, handler: Handler): void {
  const { register, describe } = useGestures();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const unregister = register(action, () => handlerRef.current());
    const undescribe = describe(action, label);
    return () => {
      unregister();
      undescribe();
    };
  }, [action, label, register, describe]);
}
