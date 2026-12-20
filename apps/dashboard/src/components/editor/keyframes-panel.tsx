'use client';

import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import clsx from 'clsx';
import { Diamond, Trash2, Volume1 } from 'lucide-react';
import { EASINGS, KEYFRAME_PROPS, valueAt, type Keyframe, type KeyframeProp, type MediaItem, type TextItem } from '@homelab/shared';
import { applyMotion, baseValue, clearKeyframes, duckUnder, removeKeyframe, setKeyframe } from '@homelab/timeline';
import type { EditorApi } from './use-editor';

const LABEL: Record<KeyframeProp, string> = { x: 'X', y: 'Y', scale: 'Scale', rotation: 'Rotate', opacity: 'Opacity', volume: 'Volume' };
const MOTIONS = [
  ['zoom-in', 'Zoom in'],
  ['zoom-out', 'Zoom out'],
  ['pan-left', 'Pan left'],
  ['pan-right', 'Pan right'],
  ['punch', 'Punch'],
] as const;

/** The range a property's graph shows, widened to fit its keys. */
function rangeOf(prop: KeyframeProp, frames: readonly Keyframe[], base: number, width: number, height: number): [number, number] {
  const fixed: Record<KeyframeProp, [number, number]> = { x: [-width, width], y: [-height, height], scale: [0, 3], rotation: [-180, 180], opacity: [0, 1], volume: [0, 2] };
  let [lo, hi] = fixed[prop];
  for (const v of [base, ...frames.map((k) => k.value)]) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return [lo, hi];
}

const round = (prop: KeyframeProp, v: number): number => (prop === 'x' || prop === 'y' || prop === 'rotation' ? Math.round(v) : Math.round(v * 100) / 100);
const shown = (prop: KeyframeProp, v: number): string => (prop === 'scale' || prop === 'opacity' || prop === 'volume' ? `${Math.round(v * 100)}%` : prop === 'rotation' ? `${Math.round(v)}°` : `${Math.round(v)}`);

/**
 * Keyframes for the selected item (docs/editor.md, Animate). The graph is the
 * editor: click an empty spot to add a key there, drag a key to move it in
 * time and value, double-click a key to delete it, drag the dashed line to
 * move the playhead. The Value slider edits — or makes — the key under the
 * playhead. A sound gets one graph, its volume over time, and *Duck under
 * voice* keys it down wherever a voice plays.
 */
export function KeyframesPanel({ editor, item }: { editor: EditorApi; item: MediaItem | TextItem }) {
  const audio = item.type === 'media' && item.mediaKind === 'audio';
  const props = audio ? (['volume'] as KeyframeProp[]) : KEYFRAME_PROPS.filter((p) => (item.type === 'text' ? p !== 'volume' : true));
  const [prop, setProp] = useState<KeyframeProp>(audio ? 'volume' : 'scale');
  const active = props.includes(prop) ? prop : props[0]!;
  const local = Math.max(0, Math.min(item.durationInFrames, editor.playhead - item.from));
  const inside = editor.playhead >= item.from && editor.playhead <= item.from + item.durationInFrames;
  const frames = item.keyframes[active] ?? [];
  const here = frames.find((k) => Math.abs(k.frame - local) <= 1);
  const base = baseValue(item, active);
  const current = valueAt(frames, local, base);
  const key = `kf:${item.id}:${active}`;
  const [lo, hi] = rangeOf(active, frames, base, editor.timeline.width, editor.timeline.height);
  const voices = editor.timeline.items.filter((i) => i.type === 'media' && i.mediaKind === 'audio' && i.id !== item.id && i.trackId !== item.trackId);

  /** Sets the value at the playhead: the key there, or a new one — auto-key. */
  const setValue = (v: number) => {
    if (!inside) return;
    editor.apply((t) => setKeyframe(t, item.id, active, here ? here.frame : local, round(active, v), here?.easing ?? 'ease-in-out'), key);
  };

  return (
    <section className="space-y-2 border-b border-line p-3">
      <h3 className="text-[10px] uppercase tracking-wide text-text-faint">{audio ? 'Volume over time' : 'Animate'}</h3>
      {!audio && item.type === 'media' ? (
        <div className="flex flex-wrap gap-1">
          {MOTIONS.map(([id, label]) => (
            <button key={id} type="button" onClick={() => editor.apply((t) => applyMotion(t, item.id, id))} className="rounded-xl border border-line-bright/50 px-1.5 py-0.5 text-[10px] text-text-dim hover:border-signal-dim hover:text-signal">
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {audio && voices.length ? (
        <button type="button" onClick={() => editor.apply((t) => duckUnder(t, item.id, voices.map((v) => v.id)))} className="flex items-center gap-1 rounded-full border border-signal-dim bg-signal/10 px-2 py-1 text-[10px] text-signal">
          <Volume1 className="h-3 w-3" /> Duck under voice
        </button>
      ) : null}
      {props.length > 1 ? (
        <div className="flex flex-wrap gap-1">
          {props.map((p) => (
            <button key={p} type="button" onClick={() => setProp(p)} className={clsx('flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px]', active === p ? 'bg-signal/15 text-signal' : 'text-text-dim hover:text-text')}>
              {LABEL[p]}
              {item.keyframes[p]?.length ? <Diamond className="h-2 w-2 fill-current" /> : null}
            </button>
          ))}
        </div>
      ) : null}

      <CurveEditor editor={editor} item={item} prop={active} frames={frames} base={base} range={[lo, hi]} local={local} />

      <label className="grid grid-cols-[48px_1fr_44px] items-center gap-2">
        <span className="text-[10px] text-text-dim">{LABEL[active]}</span>
        <input type="range" disabled={!inside} min={lo} max={hi} step={(hi - lo) / 200} value={current} onChange={(e) => setValue(Number(e.target.value))} className="accent-[var(--color-signal)] disabled:opacity-40" />
        <span className="text-right text-[10px] text-text-faint">{shown(active, current)}</span>
      </label>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={!inside}
          onClick={() => editor.apply((t) => (here ? removeKeyframe(t, item.id, active, here.frame) : setKeyframe(t, item.id, active, local, round(active, current))), key)}
          className={clsx('flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] disabled:opacity-40', here ? 'border-signal-dim bg-signal/10 text-signal' : 'border-line-bright/50 text-text-dim hover:text-signal')}
        >
          <Diamond className={clsx('h-3 w-3', here && 'fill-current')} /> {here ? 'Remove key' : 'Add key'}
        </button>
        {here ? (
          <select value={here.easing} onChange={(e) => editor.apply((t) => setKeyframe(t, item.id, active, here.frame, here.value, e.target.value as (typeof EASINGS)[number]))} className="rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[10px] text-text" title="How the value moves on to the next key">
            {EASINGS.map((e) => (
              <option key={e}>{e}</option>
            ))}
          </select>
        ) : null}
        <span className="flex-1" />
        {frames.length ? (
          <button type="button" title={`Clear ${LABEL[active]} keys`} onClick={() => editor.apply((t) => clearKeyframes(t, item.id, active))} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-state-failed">
            <Trash2 className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      <p className="text-[9px] leading-relaxed text-text-faint">
        {inside ? 'Move the playhead, set the value — a key is made. Click the graph to add, drag a key to move it, double-click to delete.' : 'Put the playhead over this clip to add keys.'}
      </p>
    </section>
  );
}

const W = 260;
const H = 120;
const PAD_L = 30;
const PAD_B = 14;
const PAD_T = 8;

function CurveEditor({ editor, item, prop, frames, base, range, local }: { editor: EditorApi; item: MediaItem | TextItem; prop: KeyframeProp; frames: readonly Keyframe[]; base: number; range: [number, number]; local: number }) {
  const svg = useRef<SVGSVGElement>(null);
  const [lo, hi] = range;
  const length = Math.max(1, item.durationInFrames);
  const x = (f: number) => PAD_L + (f / length) * (W - PAD_L - 4);
  const y = (v: number) => PAD_T + (1 - (v - lo) / (hi - lo || 1)) * (H - PAD_T - PAD_B);
  const toFrame = (px: number) => Math.max(0, Math.min(length, Math.round(((px - PAD_L) / (W - PAD_L - 4)) * length)));
  const toValue = (py: number) => round(prop, lo + (1 - (py - PAD_T) / (H - PAD_T - PAD_B)) * (hi - lo));
  const point = (e: { clientX: number; clientY: number }) => {
    const r = svg.current!.getBoundingClientRect();
    return { px: ((e.clientX - r.left) / r.width) * W, py: ((e.clientY - r.top) / r.height) * H };
  };

  const samples = 80;
  const path = Array.from({ length: samples + 1 }, (_, i) => {
    const f = (i / samples) * length;
    return `${i === 0 ? 'M' : 'L'}${x(f).toFixed(1)},${y(valueAt(frames, f, base)).toFixed(1)}`;
  }).join(' ');

  /** Drag a key: preview live, one undo step on release. */
  const dragKey = (e: ReactPointerEvent, key: Keyframe) => {
    e.stopPropagation();
    let at = key.frame;
    const move = (ev: PointerEvent) => {
      const { px, py } = point(ev);
      const frame = toFrame(px);
      const value = toValue(py);
      editor.preview((baseTl) => setKeyframe(removeKeyframe(baseTl, item.id, prop, key.frame), item.id, prop, frame, value, key.easing));
      at = frame;
      editor.setPlayhead(item.from + at);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      editor.commitDrag();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Drag the dashed line: the playhead, through this clip. */
  const dragPlayhead = (e: ReactPointerEvent) => {
    e.stopPropagation();
    const move = (ev: PointerEvent) => editor.setPlayhead(item.from + toFrame(point(ev).px));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    move(e.nativeEvent);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <svg
      ref={svg}
      viewBox={`0 0 ${W} ${H}`}
      className="h-32 w-full cursor-crosshair touch-none select-none rounded-xl border border-line-bright/50 bg-ink text-signal"
      onPointerDown={(e) => {
        // A click on empty graph adds a key right there.
        const { px, py } = point(e);
        if (px < PAD_L) return;
        const frame = toFrame(px);
        editor.apply((t) => setKeyframe(t, item.id, prop, frame, toValue(py)));
        editor.setPlayhead(item.from + frame);
      }}
    >
      {ticks.map((v) => (
        <g key={v}>
          <line x1={PAD_L} x2={W - 4} y1={y(v)} y2={y(v)} className="stroke-line" strokeWidth={0.5} />
          <text x={PAD_L - 3} y={y(v) + 3} textAnchor="end" className="fill-text-faint " fontSize={7}>
            {shown(prop, v)}
          </text>
        </g>
      ))}
      <text x={PAD_L} y={H - 3} className="fill-text-faint " fontSize={7}>
        0s
      </text>
      <text x={W - 4} y={H - 3} textAnchor="end" className="fill-text-faint " fontSize={7}>
        {(length / editor.timeline.fps).toFixed(1)}s
      </text>
      <path d={path} fill="none" stroke="currentColor" strokeWidth={1.5} opacity={frames.length ? 1 : 0.35} pointerEvents="none" />
      <g onPointerDown={dragPlayhead} className="cursor-ew-resize">
        <line x1={x(local)} x2={x(local)} y1={PAD_T} y2={H - PAD_B} stroke="currentColor" strokeOpacity={0.5} strokeDasharray="3 2" />
        <rect x={x(local) - 5} y={PAD_T} width={10} height={H - PAD_T - PAD_B} fill="transparent" />
      </g>
      {frames.map((k) => (
        <rect
          key={k.frame}
          x={x(k.frame) - 4.5}
          y={y(k.value) - 4.5}
          width={9}
          height={9}
          transform={`rotate(45 ${x(k.frame)} ${y(k.value)})`}
          fill="currentColor"
          className="cursor-grab stroke-ink"
          strokeWidth={1}
          onPointerDown={(e) => dragKey(e, k)}
          onDoubleClick={(e) => {
            e.stopPropagation();
            editor.apply((t) => removeKeyframe(t, item.id, prop, k.frame));
          }}
        >
          <title>{`${(k.frame / editor.timeline.fps).toFixed(2)}s · ${shown(prop, k.value)} — drag to move, double-click to delete`}</title>
        </rect>
      ))}
    </svg>
  );
}
