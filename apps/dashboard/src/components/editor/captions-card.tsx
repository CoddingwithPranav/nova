'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { Captions, Loader2 } from 'lucide-react';
import { CAPTION_DESIGNS, CAPTION_PRESETS, weightFor, type CaptionItem } from '@homelab/shared';
import { updateItem } from '@homelab/timeline';
import type { EditorApi } from './use-editor';
import { audibleItems, autoCaption } from './captions';

/** A design drawn small, the middle word as the one being said — what it will look like. */
function CaptionTile({ preset, on, onClick }: { preset: CaptionItem['preset']; on: boolean; onClick: () => void }) {
  const d = CAPTION_DESIGNS[preset];
  const words = d.mode === 'word' ? ['WOW'] : ['look', 'at', 'this'];
  return (
    <button type="button" title={d.label} onClick={onClick} className={clsx('overflow-hidden rounded-xl border text-center', on ? 'border-signal ring-1 ring-signal' : 'border-line hover:border-line-bright')}>
      <div className="flex h-11 items-center justify-center bg-[linear-gradient(135deg,var(--color-panel-raised),var(--color-ink))] px-1">
        <span
          style={{
            fontFamily: `'${d.font}', Inter, sans-serif`,
            fontWeight: weightFor(d.font, d.weight),
            fontStyle: d.italic ? 'italic' : 'normal',
            fontSize: d.mode === 'word' ? 17 : 12,
            textTransform: d.uppercase ? 'uppercase' : 'none',
            color: d.color,
            WebkitTextStroke: d.stroke && d.strokeWidth ? `${Math.max(0.6, 12 * d.strokeWidth)}px ${d.stroke}` : undefined,
            paintOrder: 'stroke fill',
            textShadow: [d.glow ? `0 0 6px ${d.glow}` : '', d.shadow ? `${Math.sign(d.shadow.x) * 1.5}px ${Math.sign(d.shadow.y) * 1.5}px 0 ${d.shadow.color}` : ''].filter(Boolean).join(', ') || undefined,
            background: d.box,
            padding: d.box ? '1px 4px' : undefined,
            borderRadius: 3,
            whiteSpace: 'nowrap',
          }}
        >
          {words.map((w, i) => {
            const active = d.mode !== 'line' && d.mode !== 'word' && i === 1;
            return (
              <span key={w} style={{ margin: '0 1.5px', color: active && d.activeColor ? d.activeColor : undefined, background: active && d.activeBox ? d.activeBox : undefined, borderRadius: 2, padding: active && d.activeBox ? '0 2px' : undefined, WebkitTextStroke: active && d.activeBox ? '0px transparent' : undefined, opacity: d.mode === 'reveal' && i === 2 ? 0.15 : 1 }}>
                {w}
              </span>
            );
          })}
        </span>
      </div>
      <div className="truncate py-0.5 text-[9px] text-text-dim">{d.label}</div>
    </button>
  );
}

/**
 * Auto captions, one press (docs/editor.md): every audible clip — or just the
 * selected ones — transcribed locally and laid as word-timed captions in the
 * chosen design — twelve, from karaoke to one-word-at-a-time. Picking a design
 * restyles every caption already on the timeline too.
 */
export function CaptionsCard({ editor, notify }: { editor: EditorApi; notify: (kind: 'success' | 'error' | 'info', message: string) => void }) {
  const [preset, setPreset] = useState<CaptionItem['preset']>('karaoke');
  const [words, setWords] = useState(3);
  const [status, setStatus] = useState<string | null>(null);
  const selected = editor.selectedItems.filter((i) => i.type === 'media' && i.mediaKind !== 'image');
  const targets = selected.length ? audibleItems(editor).filter((i) => selected.some((s) => s.id === i.id)) : audibleItems(editor);
  const existing = editor.timeline.items.filter((i): i is CaptionItem => i.type === 'caption');

  const run = async () => {
    try {
      const count = await autoCaption(editor, targets, { preset, maxWords: words, onStatus: setStatus });
      notify(count ? 'success' : 'info', count ? `Captioned ${count} words` : 'No speech found');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };

  const restyle = (next: CaptionItem['preset']) => {
    setPreset(next);
    if (existing.length) editor.apply((t) => existing.reduce((acc, c) => updateItem(acc, c.id, { preset: next } as Partial<CaptionItem>), t), 'caption-style');
  };

  return (
    <div className="space-y-2 rounded-2xl border border-signal-dim bg-signal/5 p-3">
      <div className="flex items-center gap-2">
        <Captions className="h-4 w-4 text-signal" />
        <span className="font-display text-sm font-bold text-text">Auto captions</span>
      </div>
      <div className="grid grid-cols-3 gap-1">
        {CAPTION_PRESETS.map((p) => (
          <CaptionTile key={p} preset={p} on={preset === p} onClick={() => restyle(p)} />
        ))}
      </div>
      <label className="grid grid-cols-[96px_1fr_16px] items-center gap-2">
        <span className="text-[10px] text-text-dim">Words per line</span>
        <input type="range" min={1} max={6} value={words} onChange={(e) => setWords(Number(e.target.value))} />
        <span className="text-[10px] text-text-faint">{words}</span>
      </label>
      <button
        type="button"
        disabled={!!status || targets.length === 0}
        onClick={() => void run()}
        className="flex w-full items-center justify-center gap-1.5 rounded-full bg-signal px-3 py-2 text-xs font-medium text-ink disabled:opacity-40"
      >
        {status ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
        {status ?? (selected.length ? `Caption ${targets.length} selected clip${targets.length === 1 ? '' : 's'}` : targets.length ? 'Caption the whole video' : 'Add a clip with speech first')}
      </button>
      <p className="text-[10px] leading-relaxed text-text-faint">
        Transcribed on the lab, not in the cloud. {existing.length ? `${existing.length} caption lines — a style above restyles them all.` : 'Captions land on their own track; edit words in the inspector.'}
      </p>
    </div>
  );
}
