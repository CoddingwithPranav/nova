'use client';

import type { ReactNode } from 'react';
import clsx from 'clsx';
import { RotateCcw, Scissors, SplitSquareHorizontal, Trash2 } from 'lucide-react';
import {
  ASPECTS,
  CAPTION_PRESETS,
  COLOR_PRESETS,
  NEUTRAL_FILTERS,
  cssFilterOf,
  valueAt,
  type KeyframeProp,
  TEXT_ANIMATIONS,
  TEXT_FONTS,
  TEXT_LOOKS,
  fontOf,
  textStyleSchema,
  weightFor,
  TRANSITION_TYPES,
  aspectOf,
  itemEnd,
  type Aspect,
  type CaptionItem,
  type MediaItem,
  type PendingItem,
  type TextItem,
  type Timeline,
  type TimelineItem,
  type Transition,
} from '@homelab/shared';
import { baseValue, closeGaps, deleteItems, detachAudio, duplicateItems, itemsOnTrack, makeId, moveItems, setKeyframe, setSpeed, splitAt, updateItem, updateItems } from '@homelab/timeline';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/components/ui/toast';
import type { EditorApi } from './use-editor';
import { ShotGenerator } from './ai-panel';
import { retryPending } from './pending';
import { KeyframesPanel } from './keyframes-panel';

/**
 * The right-hand panel (docs/editor.md): what the selected item is and every
 * knob it has. Nothing selected shows the project's own settings.
 */
export function Inspector({ editor }: { editor: EditorApi }) {
  const { selectedItems, timeline } = editor;
  if (selectedItems.length === 0) return <ProjectSettings editor={editor} />;
  if (selectedItems.length > 1) return <MultiFields editor={editor} />;
  const item = selectedItems[0]!;
  const patch = (p: Partial<TimelineItem>) => editor.apply((t) => updateItem(t, item.id, p), `patch:${item.id}:${Object.keys(p).join(',')}`);
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <ActionRow editor={editor} ids={[item.id]} item={item} />
      {item.type === 'media' ? <MediaFields item={item} editor={editor} patch={patch} /> : null}
      {item.type === 'text' ? <TextFields item={item} patch={patch} /> : null}
      {item.type === 'caption' ? <CaptionFields item={item} patch={patch} /> : null}
      {item.type === 'media' || item.type === 'text' ? <KeyframesPanel editor={editor} item={item} /> : null}
      {item.type === 'pending' ? <PendingFields item={item} editor={editor} /> : null}
      {item.type === 'media' && item.mediaKind !== 'audio' ? <TransitionField editor={editor} item={item} timeline={timeline} /> : null}
    </div>
  );
}

function PendingFields({ item, editor }: { item: PendingItem; editor: EditorApi }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const notify = (kind: 'success' | 'error' | 'info', message: string) => toast[kind](message);
  const unstarted = item.jobIds.length === 0 && !item.error;
  const retry = async () => {
    try {
      await retryPending(editor, item, (jobId) => queryClient.invalidateQueries({ queryKey: ['jobs', jobId] }));
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  return (
    <Panel title={item.error ? 'Failed' : unstarted ? 'Shot — not generated yet' : 'Generating'}>
      <p className="text-[11px] text-text-dim">{typeof item.plan['prompt'] === 'string' ? item.plan['prompt'] : item.label}</p>
      {item.error ? (
        <>
          <p className="text-[11px] text-state-failed">{item.error}</p>
          {item.jobIds.length ? (
            <button type="button" onClick={() => void retry()} className="rounded-xl border border-line-bright/50 px-2 py-1 text-[11px] text-text hover:text-signal">
              Try again
            </button>
          ) : null}
        </>
      ) : unstarted ? (
        <ShotGenerator editor={editor} shots={[item]} notify={notify} label="Generate this shot" />
      ) : (
        <p className="text-[11px] text-text-faint">Job {item.jobIds[item.jobIds.length - 1]} — it keeps running if you leave.</p>
      )}
    </Panel>
  );
}

/**
 * A multi-selection (docs/editor.md): what can be done to all of it at once.
 * Each control applies to the selected items that have the property — a speed
 * change skips stills and titles — and is one undo step.
 */
function MultiFields({ editor }: { editor: EditorApi }) {
  const items = editor.selectedItems;
  const ids = items.map((i) => i.id);
  const media = items.filter((i): i is MediaItem => i.type === 'media');
  const timed = media.filter((i) => i.mediaKind !== 'image');
  const visual = media.filter((i) => i.mediaKind !== 'audio');
  const videos = media.filter((i) => i.mediaKind === 'video');
  const captions = items.filter((i) => i.type === 'caption');
  const fps = editor.timeline.fps;
  const first = timed[0];
  const key = `multi:${ids.join(',')}`;
  const all = (patch: (i: TimelineItem) => Partial<TimelineItem> | null, tag: string) => editor.apply((t) => updateItems(t, ids, patch), `${key}:${tag}`);
  const counts = [media.length ? `${media.length} clip${media.length === 1 ? '' : 's'}` : '', items.filter((i) => i.type === 'text').length ? `${items.filter((i) => i.type === 'text').length} text` : '', captions.length ? `${captions.length} caption${captions.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <Panel title={`${items.length} selected`}>
        <p className="text-[10px] text-text-faint">{counts}</p>
        <div className="grid grid-cols-2 gap-1">
          <BulkButton label="Split at playhead" onClick={() => editor.apply((t) => splitAt(t, editor.playhead, ids))} />
          <BulkButton label="Duplicate" onClick={() => editor.apply((t) => { const r = duplicateItems(t, ids); if (r.copyIds.length) queueMicrotask(() => editor.setSelection(r.copyIds)); return r.timeline; })} />
          <BulkButton label="Close gaps" onClick={() => editor.apply((t) => closeGaps(t, ids))} />
          <BulkButton label="Move to playhead" onClick={() => editor.apply((t) => moveItems(t, ids, editor.playhead - Math.min(...items.map((i) => i.from))))} />
          {videos.length ? <BulkButton label="Detach audio" onClick={() => editor.apply((t) => videos.reduce((acc, v) => detachAudio(acc, v.id).timeline, t))} /> : null}
          {timed.length ? <BulkButton label={timed.every((i) => i.volume === 0) ? 'Unmute' : 'Mute'} onClick={() => { const mute = !timed.every((i) => i.volume === 0); all((i) => (i.type === 'media' && i.mediaKind !== 'image' ? ({ volume: mute ? 0 : 1 } as Partial<MediaItem>) : null), 'mute'); }} /> : null}
          <BulkButton label="Delete, close gap" danger onClick={() => editor.apply((t) => deleteItems(t, ids, { ripple: true }))} />
          <BulkButton label="Delete, keep gap" danger onClick={() => editor.apply((t) => deleteItems(t, ids))} />
        </div>
      </Panel>
      {first ? (
        <Panel title="Sound and speed">
          <Slider label="Volume" value={first.volume} min={0} max={2} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => all((i) => (i.type === 'media' && i.mediaKind !== 'image' ? ({ volume: v } as Partial<MediaItem>) : null), 'volume')} />
          <Slider label="Speed" value={first.speed} min={0.25} max={4} step={0.05} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => editor.apply((t) => timed.reduce((acc, i) => setSpeed(acc, i.id, v), t), `${key}:speed`)} />
          <Slider label="Fade in" value={first.fadeInFrames / fps} min={0} max={3} step={0.1} format={(v) => `${v.toFixed(1)}s`} onChange={(v) => all((i) => (i.type === 'media' ? ({ fadeInFrames: Math.min(Math.round(v * fps), Math.floor(i.durationInFrames / 2)) } as Partial<MediaItem>) : null), 'fadein')} />
          <Slider label="Fade out" value={first.fadeOutFrames / fps} min={0} max={3} step={0.1} format={(v) => `${v.toFixed(1)}s`} onChange={(v) => all((i) => (i.type === 'media' ? ({ fadeOutFrames: Math.min(Math.round(v * fps), Math.floor(i.durationInFrames / 2)) } as Partial<MediaItem>) : null), 'fadeout')} />
        </Panel>
      ) : null}
      {visual.length ? (
        <Panel title="Colour for all">
          <div className="grid grid-cols-5 gap-1">
            {COLOR_PRESETS.map((preset) => (
              <button key={preset.id} type="button" title={preset.label} onClick={() => all((i) => (i.type === 'media' && i.mediaKind !== 'audio' ? ({ filters: preset.filters } as Partial<MediaItem>) : null), 'look')} className="overflow-hidden rounded-xl border border-line-bright/50 text-center hover:border-line-bright">
                <div className="h-6 bg-gradient-to-br from-state-cancelled via-category-media to-signal" style={{ filter: cssFilterOf(preset.filters) }} />
                <div className="truncate px-0.5 text-[8px] text-text-dim">{preset.label}</div>
              </button>
            ))}
          </div>
        </Panel>
      ) : null}
      {captions.length ? (
        <Panel title="Caption style for all">
          <div className="grid grid-cols-2 gap-1">
            {CAPTION_PRESETS.map((p) => (
              <BulkButton key={p} label={p} onClick={() => all((i) => (i.type === 'caption' ? ({ preset: p } as Partial<CaptionItem>) : null), 'caption')} />
            ))}
          </div>
        </Panel>
      ) : null}
      <p className="p-3 text-[10px] leading-relaxed text-text-faint">Drag any selected clip to move them all. Drag on empty timeline to box-select; Shift or ⌘ adds. ⌘A selects everything.</p>
    </div>
  );
}

function BulkButton({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={clsx('rounded border px-2 py-1.5 text-left text-[10px]', danger ? 'border-state-failed/30 text-state-failed hover:bg-state-failed/10' : 'border-line text-text-dim hover:border-line-bright hover:text-signal')}>
      {label}
    </button>
  );
}

function ActionRow({ editor, ids, item }: { editor: EditorApi; ids: string[]; item?: TimelineItem }) {
  return (
    <div className="flex flex-wrap gap-1 border-b border-line p-2">
      <IconButton label="Split" title="Split at the playhead (S)" onClick={() => editor.apply((t) => splitAt(t, editor.playhead, ids))} icon={Scissors} />
      {item?.type === 'media' && item.mediaKind === 'video' ? (
        <IconButton label="Detach audio" title="Put the clip's sound on its own audio track" onClick={() => editor.apply((t) => detachAudio(t, item.id).timeline)} icon={SplitSquareHorizontal} />
      ) : null}
      <IconButton label="Delete" title="Delete and close the gap (Delete) — right-click a clip for more" onClick={() => editor.apply((t) => deleteItems(t, ids, { ripple: true }))} icon={Trash2} danger />
    </div>
  );
}

function IconButton({ label, title, onClick, icon: Icon, danger }: { label: string; title: string; onClick: () => void; icon: typeof Trash2; danger?: boolean }) {
  return (
    <button type="button" title={title} onClick={onClick} className={clsx('flex items-center gap-1 rounded-xl border border-line-bright/50 px-2 py-1 text-[10px] hover:border-line-bright', danger ? 'text-state-failed' : 'text-text-dim hover:text-signal')}>
      <Icon className="h-3.5 w-3.5" /> {label}
    </button>
  );
}

function MediaFields({ item, editor, patch }: { item: MediaItem; editor: EditorApi; patch: (p: Partial<MediaItem>) => void }) {
  const fps = editor.timeline.fps;
  const t = item.transform;
  const visual = item.mediaKind !== 'audio';
  const local = Math.max(0, Math.min(item.durationInFrames, editor.playhead - item.from));
  // Auto-key: a property that already has keyframes is edited at the playhead.
  const shown = (prop: KeyframeProp): number => valueAt(item.keyframes[prop], local, baseValue(item, prop));
  const setProp = (prop: KeyframeProp, value: number) => {
    if (item.keyframes[prop]?.length) editor.apply((tl) => setKeyframe(tl, item.id, prop, local, value), `kf:${item.id}:${prop}`);
    else if (prop === 'volume') patch({ volume: value });
    else patch({ transform: { ...t, [prop]: value } });
  };
  return (
    <>
      <Panel title={item.label ?? item.mediaKind}>
        {item.mediaKind !== 'image' ? (
          <Slider label="Speed" value={item.speed} min={0.25} max={4} step={0.05} format={(v) => `${v.toFixed(2)}×`} onChange={(v) => editor.apply((tl) => setSpeed(tl, item.id, v), `speed:${item.id}`)} />
        ) : null}
        {item.mediaKind !== 'image' ? <Slider label="Volume" value={shown('volume')} min={0} max={2} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setProp('volume', v)} /> : null}
        <Slider label="Fade in" value={item.fadeInFrames / fps} min={0} max={Math.min(5, item.durationInFrames / fps / 2)} step={0.1} format={(v) => `${v.toFixed(1)}s`} onChange={(v) => patch({ fadeInFrames: Math.round(v * fps) })} />
        <Slider label="Fade out" value={item.fadeOutFrames / fps} min={0} max={Math.min(5, item.durationInFrames / fps / 2)} step={0.1} format={(v) => `${v.toFixed(1)}s`} onChange={(v) => patch({ fadeOutFrames: Math.round(v * fps) })} />
      </Panel>
      {visual ? (
        <Panel title="Position" action={<Reset onClick={() => patch({ transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 } })} />}>
          <Slider label="Scale" value={shown('scale')} min={0.1} max={5} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setProp('scale', v)} />
          <Slider label="X" value={shown('x')} min={-editor.timeline.width} max={editor.timeline.width} step={1} format={(v) => `${Math.round(v)}`} onChange={(v) => setProp('x', v)} />
          <Slider label="Y" value={shown('y')} min={-editor.timeline.height} max={editor.timeline.height} step={1} format={(v) => `${Math.round(v)}`} onChange={(v) => setProp('y', v)} />
          <Slider label="Rotate" value={shown('rotation')} min={-180} max={180} step={1} format={(v) => `${Math.round(v)}°`} onChange={(v) => setProp('rotation', v)} />
          <Slider label="Opacity" value={shown('opacity')} min={0} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setProp('opacity', v)} />
          <p className="text-[10px] text-text-faint">Drag on the preview to move · scroll to scale</p>
        </Panel>
      ) : null}
      {visual ? (
        <Panel title="Crop" action={<Reset onClick={() => patch({ crop: { left: 0, top: 0, right: 0, bottom: 0 } })} />}>
          {(['left', 'right', 'top', 'bottom'] as const).map((edge) => (
            <Slider key={edge} label={edge[0]!.toUpperCase() + edge.slice(1)} value={item.crop[edge]} min={0} max={0.9} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => patch({ crop: { ...item.crop, [edge]: v } })} />
          ))}
        </Panel>
      ) : null}
      {visual ? (
        <Panel title="Colour" action={<Reset onClick={() => patch({ filters: NEUTRAL_FILTERS })} />}>
          <div className="grid grid-cols-5 gap-1">
            {COLOR_PRESETS.map((preset) => {
              const on = JSON.stringify(preset.filters) === JSON.stringify(item.filters);
              return (
                <button
                  key={preset.id}
                  type="button"
                  title={preset.label}
                  onClick={() => editor.apply((tl) => updateItem(tl, item.id, { filters: preset.filters } as Partial<MediaItem>))}
                  className={clsx('overflow-hidden rounded border text-center', on ? 'border-signal' : 'border-line hover:border-line-bright')}
                >
                  <div className="h-7 bg-gradient-to-br from-state-cancelled via-category-media to-signal" style={{ filter: cssFilterOf(preset.filters) }} />
                  <div className="truncate px-0.5 text-[8px] text-text-dim">{preset.label}</div>
                </button>
              );
            })}
          </div>
          {(['brightness', 'contrast', 'saturation'] as const).map((key) => (
            <Slider key={key} label={key[0]!.toUpperCase() + key.slice(1)} value={item.filters[key]} min={0} max={2} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => patch({ filters: { ...item.filters, [key]: v } })} />
          ))}
          <Slider label="Warmth" value={item.filters.sepia} min={0} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => patch({ filters: { ...item.filters, sepia: v } })} />
          <Slider label="Mono" value={item.filters.grayscale} min={0} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => patch({ filters: { ...item.filters, grayscale: v } })} />
          <Slider label="Hue" value={item.filters.hue} min={-180} max={180} step={1} format={(v) => `${Math.round(v)}°`} onChange={(v) => patch({ filters: { ...item.filters, hue: v } })} />
        </Panel>
      ) : null}
    </>
  );
}

function TextFields({ item, patch }: { item: TextItem; patch: (p: Partial<TextItem>) => void }) {
  const s = item.style;
  const style = (p: Partial<TextItem['style']>) => patch({ style: { ...s, ...p } });
  const font = fontOf(s.font);
  const shadow = s.shadow;
  const glow = !!shadow && shadow.x === 0 && shadow.y === 0;
  return (
    <>
      <Panel title="Text">
        <textarea value={item.text} onChange={(e) => patch({ text: e.target.value })} rows={3} className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink p-2 font-code text-xs text-text outline-none focus:border-signal-dim" />
        <div className="text-[10px] uppercase tracking-wide text-text-faint">Looks</div>
        <div className="grid grid-cols-4 gap-1">
          {TEXT_LOOKS.map((look) => (
            <LookTile key={look.id} look={look} onClick={() => style(look.style)} />
          ))}
        </div>
      </Panel>
      <Panel title="Font">
        <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-2xl border border-line-bright/50 bg-ink p-1">
          {TEXT_FONTS.map((f) => (
            <button
              key={f.family}
              type="button"
              onClick={() => style({ font: f.family, weight: weightFor(f.family, s.weight) })}
              className={clsx('block w-full truncate rounded px-2 py-1 text-left text-sm', f.family === font.family ? 'bg-signal/15 text-signal' : 'text-text hover:bg-panel-raised/70')}
              style={{ fontFamily: `'${f.family}', sans-serif`, fontWeight: weightFor(f.family, 700) }}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {font.weights.map((w) => (
            <button key={w} type="button" onClick={() => style({ weight: w })} className={clsx('rounded border px-2 py-0.5 text-[10px]', weightFor(font.family, s.weight) === w ? 'border-signal bg-signal/10 text-signal' : 'border-line text-text-dim')}>
              {w >= 800 ? 'Heavy' : w >= 600 ? 'Bold' : 'Regular'}
            </button>
          ))}
          <Toggle label="Italic" on={s.italic} onClick={() => style({ italic: !s.italic })} />
          <Toggle label="ABC" on={s.uppercase} onClick={() => style({ uppercase: !s.uppercase })} />
          {(['left', 'center', 'right'] as const).map((a) => (
            <Toggle key={a} label={a === 'left' ? '⇤' : a === 'right' ? '⇥' : '↔'} on={s.align === a} onClick={() => style({ align: a })} />
          ))}
        </div>
        <Slider label="Size" value={s.size} min={16} max={240} step={1} format={(v) => `${Math.round(v)}`} onChange={(v) => style({ size: v })} />
        <Slider label="Spacing" value={s.letterSpacing} min={-5} max={40} step={1} format={(v) => `${v}`} onChange={(v) => style({ letterSpacing: v })} />
      </Panel>
      <Panel title="Colour and effects">
        <div className="flex flex-wrap items-center gap-2">
          <ColorField label="Fill" value={s.color} onChange={(v) => style({ color: v })} />
          <ColorField label="Outline" value={s.stroke} onChange={(v) => style({ stroke: v })} />
          <label className="flex items-center gap-1 text-[10px] text-text-dim">
            <input type="checkbox" checked={!!s.background} onChange={(e) => style(e.target.checked ? { background: '#000000cc' } : { background: undefined })} /> Box
          </label>
          {s.background ? <ColorField label="Box" value={s.background} onChange={(v) => style({ background: `${v}cc` })} /> : null}
        </div>
        <Slider label="Outline" value={s.strokeWidth} min={0} max={20} step={1} format={(v) => `${v}`} onChange={(v) => style({ strokeWidth: v })} />
        <div className="flex items-center gap-1">
          <Toggle label="No shadow" on={!shadow} onClick={() => style({ shadow: undefined })} />
          <Toggle label="Shadow" on={!!shadow && !glow} onClick={() => style({ shadow: { color: shadow?.color ?? '#000000', blur: shadow?.blur ?? 8, x: 4, y: 6 } })} />
          <Toggle label="Glow" on={glow} onClick={() => style({ shadow: { color: shadow?.color ?? '#00e5ff', blur: Math.max(16, shadow?.blur ?? 20), x: 0, y: 0 } })} />
        </div>
        {shadow ? (
          <>
            <ColorField label={glow ? 'Glow' : 'Shadow'} value={shadow.color} onChange={(v) => style({ shadow: { ...shadow, color: v } })} />
            <Slider label="Softness" value={shadow.blur} min={0} max={60} step={1} format={(v) => `${v}`} onChange={(v) => style({ shadow: { ...shadow, blur: v } })} />
            {!glow ? <Slider label="Distance" value={shadow.y} min={0} max={30} step={1} format={(v) => `${v}`} onChange={(v) => style({ shadow: { ...shadow, x: Math.round(v * 0.66), y: v } })} /> : null}
          </>
        ) : null}
        <Select label="Animation" value={s.animation} options={TEXT_ANIMATIONS} onChange={(v) => style({ animation: v })} />
      </Panel>
      <Panel title="Position" action={<Reset onClick={() => patch({ transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 } })} />}>
        <Slider label="Y" value={item.transform.y} min={-1000} max={1000} step={1} format={(v) => `${Math.round(v)}`} onChange={(v) => patch({ transform: { ...item.transform, y: v } })} />
        <Slider label="Rotate" value={item.transform.rotation} min={-45} max={45} step={1} format={(v) => `${v}°`} onChange={(v) => patch({ transform: { ...item.transform, rotation: v } })} />
      </Panel>
    </>
  );
}

function Toggle({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={clsx('rounded border px-2 py-0.5 text-[10px]', on ? 'border-signal bg-signal/10 text-signal' : 'border-line text-text-dim hover:text-text')}>
      {label}
    </button>
  );
}

/** A text look drawn small, in its own face and colours. */
export function LookTile({ look, onClick }: { look: (typeof TEXT_LOOKS)[number]; onClick: () => void }) {
  const st = { ...textStyleSchema.parse({}), ...look.style };
  return (
    <button type="button" title={look.label} onClick={onClick} className="overflow-hidden rounded-xl border border-line-bright/50 hover:border-signal-dim">
      <div className="flex h-9 items-center justify-center bg-[linear-gradient(135deg,var(--color-panel-raised),var(--color-ink))]">
        <span
          style={{
            fontFamily: `'${st.font}', sans-serif`,
            fontWeight: weightFor(st.font, st.weight),
            fontStyle: st.italic ? 'italic' : 'normal',
            textTransform: st.uppercase ? 'uppercase' : 'none',
            fontSize: 15,
            color: st.color,
            WebkitTextStroke: st.strokeWidth ? `${Math.min(1.5, st.strokeWidth / 5)}px ${st.stroke}` : undefined,
            paintOrder: 'stroke fill',
            textShadow: st.shadow ? `${Math.sign(st.shadow.x)}px ${Math.sign(st.shadow.y) * 1.5}px ${st.shadow.x === 0 && st.shadow.y === 0 ? 6 : 0}px ${st.shadow.color}` : undefined,
            background: st.background,
            padding: st.background ? '0 4px' : undefined,
            borderRadius: 3,
          }}
        >
          Aa
        </span>
      </div>
      <div className="truncate py-0.5 text-[8px] text-text-dim">{look.label}</div>
    </button>
  );
}

function CaptionFields({ item, patch }: { item: CaptionItem; patch: (p: Partial<CaptionItem>) => void }) {
  return (
    <Panel title="Caption">
      <input
        value={item.words.map((w) => w.text).join(' ')}
        onChange={(e) => {
          // Retyping keeps the timing: words map onto the old slots in order.
          const texts = e.target.value.split(/\s+/).filter(Boolean);
          const slots = item.words.length ? item.words : [{ text: '', startFrame: 0, endFrame: item.durationInFrames }];
          const words = texts.map((text, i) => {
            const slot = slots[Math.min(i, slots.length - 1)]!;
            return { text, startFrame: slot.startFrame, endFrame: slot.endFrame };
          });
          patch({ words });
        }}
        className="w-full rounded-xl border border-line-bright/50 bg-ink p-2 text-xs text-text outline-none focus:border-signal-dim"
      />
      <Select label="Style" value={item.preset} options={CAPTION_PRESETS} onChange={(v) => patch({ preset: v })} />
      <Slider label="Height" value={item.position} min={0.05} max={0.95} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => patch({ position: v })} />
    </Panel>
  );
}

function TransitionField({ editor, item, timeline }: { editor: EditorApi; item: MediaItem; timeline: Timeline }) {
  const next = itemsOnTrack(timeline, item.trackId).find((i) => i.from === itemEnd(item));
  if (!next) return null;
  const existing = timeline.transitions.find((t) => t.fromItemId === item.id && t.toItemId === next.id);
  const set = (type: Transition['type'] | 'none', duration = existing?.durationInFrames ?? Math.round(timeline.fps / 2)) =>
    editor.apply((t) => {
      const rest = t.transitions.filter((x) => !(x.fromItemId === item.id && x.toItemId === next.id));
      return { ...t, transitions: type === 'none' ? rest : [...rest, { id: existing?.id ?? makeId('x'), fromItemId: item.id, toItemId: next.id, type, durationInFrames: duration }] };
    });
  return (
    <Panel title="Transition to next clip">
      <Select label="Type" value={existing?.type ?? 'none'} options={['none', ...TRANSITION_TYPES] as const} onChange={(v) => set(v)} />
      {existing ? (
        <Slider label="Length" value={existing.durationInFrames / timeline.fps} min={0.1} max={2} step={0.05} format={(v) => `${v.toFixed(2)}s`} onChange={(v) => set(existing.type, Math.max(1, Math.round(v * timeline.fps)))} />
      ) : null}
    </Panel>
  );
}

function ProjectSettings({ editor }: { editor: EditorApi }) {
  const { timeline } = editor;
  const aspect = aspectOf(timeline);
  const setAspect = (a: Aspect) => editor.apply((t) => ({ ...t, ...ASPECTS[a] }));
  return (
    <div className="h-full overflow-y-auto">
      <Panel title="Project">
        <div className="text-[10px] uppercase tracking-wide text-text-faint">Aspect</div>
        <div className="grid grid-cols-4 gap-1">
          {(Object.keys(ASPECTS) as Aspect[]).map((a) => (
            <button key={a} type="button" onClick={() => setAspect(a)} className={clsx('rounded border py-1 text-[11px]', aspect === a ? 'border-signal-dim bg-signal/10 text-signal' : 'border-line text-text-dim hover:text-text')}>
              {a}
            </button>
          ))}
        </div>
        <ColorField label="Background" value={timeline.background} onChange={(v) => editor.apply((t) => ({ ...t, background: v }))} />
        <p className="text-[10px] text-text-faint">
          {timeline.width}×{timeline.height} · {timeline.fps} fps · {timeline.items.length} items
        </p>
      </Panel>
      <Panel title="Shortcuts">
        <ul className="space-y-0.5 text-[10px] text-text-dim">
          <li>Space — play / pause</li>
          <li>S — split at playhead</li>
          <li>Delete — delete and close gap · Alt+Delete keeps it</li>
          <li>⌘Z / ⇧⌘Z — undo / redo</li>
          <li>⌘A — select all · ⌘D — duplicate the selection</li>
          <li>Drag on empty timeline — box-select · Shift/⌘-click adds</li>
          <li>Drag a selected clip — moves the whole selection</li>
          <li>←/→ step a frame (⇧ a second)</li>
          <li>Ctrl + scroll — zoom the timeline</li>
        </ul>
      </Panel>
    </div>
  );
}

// ---- Small controls ----

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2 border-b border-line p-3">
      <div className="flex items-center justify-between">
        <h3 className="truncate text-[10px] uppercase tracking-wide text-text-faint">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Reset({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" title="Reset" onClick={onClick} className="grid size-6 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
      <RotateCcw className="h-3 w-3" />
    </button>
  );
}

function Slider({ label, value, min, max, step, format, onChange }: { label: string; value: number; min: number; max: number; step: number; format: (v: number) => string; onChange: (v: number) => void }) {
  return (
    <label className="grid grid-cols-[64px_1fr_48px] items-center gap-2">
      <span className="text-[10px] text-text-dim">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="accent-[var(--color-signal)]" />
      <span className="text-right text-[10px] text-text-faint">{format(value)}</span>
    </label>
  );
}

function Select<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly T[]; onChange: (v: T) => void }) {
  return (
    <label className="grid grid-cols-[64px_1fr] items-center gap-2">
      <span className="text-[10px] text-text-dim">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)} className="rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[11px] text-text">
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="flex items-center gap-1 text-[10px] text-text-dim">
      <input type="color" value={value.slice(0, 7)} onChange={(e) => onChange(e.target.value)} className="h-5 w-6 cursor-pointer rounded-xl border border-line-bright/50 bg-transparent" />
      {label}
    </label>
  );
}
