'use client';

import clsx from 'clsx';
import { Hand } from 'lucide-react';
import { useGestures, type GestureAction } from '../gestures/gesture-provider';

/**
 * What a hand can do, and what this one is doing.
 *
 * This used to be a card pinned to the corner of every page with a live video
 * of the operator in it. The camera does not need to be *watched* to work, and
 * a preview that is always there is always in the way — so the vocabulary
 * moved here, where it is read when someone wants to know, and the fact that
 * the camera is open stays where it belongs: the lit lamp in the vitals rail.
 *
 * The labels are the live ones. An overlay that takes a gesture over — a page
 * with a text field rebinding `peace` to "Dictate" — changes what this says,
 * which is the whole reason the binding stack reports its labels at all.
 */
export function GestureNote() {
  const { enabled, setEnabled, active, error, gesture, progress, labels } = useGestures();

  const status = !enabled
    ? 'Control the lab with a hand'
    : (error ?? (active ? 'Camera on — show a hand' : 'Starting the camera'));

  return (
    <div className="px-3 py-2">
      <CameraSwitch enabled={enabled} onChange={setEnabled} status={status} />
      {!enabled ? null : (
        <ul className="mt-1.5 space-y-0.5">
          {VOCABULARY.map(({ action, pose }) => {
            const held = pose === gesture;
            return (
              <li
                key={action}
                className={clsx(
                  'flex items-center justify-between gap-2 text-[11px]',
                  held ? 'text-signal' : 'text-text-dim',
                )}
              >
                <span className="truncate">{POSES[action]}</span>
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-right">{labels[action] ?? DEFAULT_LABELS[action]}</span>
                  {/* The hold, filling. Six frames is long enough to see it
                      start and change your mind, which is the point. */}
                  <span className="h-1 w-6 shrink-0 overflow-hidden rounded-full bg-line">
                    <span
                      className="block h-full bg-signal transition-[width] duration-75"
                      style={{ width: held ? `${progress * 100}%` : '0%' }}
                    />
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The camera, on or off, from here.
 *
 * There used to be a button that turned it **on** and nothing that turned it
 * off — the only way back was the lamp in the vitals rail, on a different part
 * of the screen from the panel describing what the camera is doing. A control
 * that appears only while a thing is off is a control that cannot be undone
 * where it was done.
 *
 * `role="switch"` rather than a button, and the same shape as `CameraLamp` in
 * the rail, because they set the same state and disagreeing about how they look
 * would suggest they do not.
 */
function CameraSwitch({
  enabled,
  onChange,
  status,
}: {
  enabled: boolean;
  onChange: (on: boolean) => void;
  status: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={clsx(
        'flex w-full items-center gap-2 rounded-sm text-left text-[11px]',
        enabled ? 'text-text-dim' : 'text-text-dim hover:text-text',
      )}
    >
      <Hand size={12} aria-hidden className={enabled ? 'text-signal' : undefined} />
      <span className="tabular truncate">{status}</span>
      <span
        className={clsx(
          'ml-auto flex h-3.5 w-6 shrink-0 items-center rounded-full border px-px transition-colors',
          enabled ? 'border-signal bg-signal-dim' : 'border-line bg-panel',
        )}
        aria-hidden
      >
        <span
          className={clsx(
            'size-2.5 rounded-full transition-transform',
            enabled ? 'translate-x-2.5 bg-signal' : 'translate-x-0 bg-text-faint',
          )}
        />
      </span>
      <span className="sr-only">Gesture control</span>
    </button>
  );
}

/**
 * The vocabulary, deliberately small.
 *
 * Every shape here has to be distinguishable from every other one by a camera,
 * in a room with ordinary lighting, by someone who is not thinking about it. A
 * longer list reads better here and worse in a kitchen.
 */
const VOCABULARY: { action: GestureAction; pose: string }[] = [
  { action: 'point', pose: 'point' },
  { action: 'thumbsUp', pose: 'thumbsUp' },
  { action: 'thumbsDown', pose: 'thumbsDown' },
  { action: 'clamp', pose: 'clamp' },
];

const POSES: Partial<Record<GestureAction, string>> = {
  peace: 'Two fingers',
  point: 'One finger — aim, swipe',
  fist: 'Closed fist',
  open: 'Open palm',
  thumbsUp: 'Thumb up',
  thumbsDown: 'Thumb down',
  clamp: 'Thumb and finger',
};

/** What each does with nothing overriding it. */
const DEFAULT_LABELS: Record<GestureAction, string> = {
  open: 'Stop',
  thumbsUp: 'Confirm or open',
  thumbsDown: 'Decline',
  peace: 'Next theme',
  fist: 'Open Nova',
  point: 'Swipe to move',
  clamp: 'Zoom',
  none: '',
  swipeLeft: 'Previous page',
  swipeRight: 'Next page',
  swipeUp: 'Previous item',
  swipeDown: 'Next item',
};
