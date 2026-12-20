'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Player, type PlayerRef } from '@remotion/player';
import clsx from 'clsx';
import { FastForward, Maximize, Minimize, Pause, Play, Rewind, SkipBack, SkipForward } from 'lucide-react';
import { TimelineComposition } from '@homelab/tool-editor-render/composition';
import { durationOf, type Timeline } from '@homelab/shared';
import { updateItem } from '@homelab/timeline';
import { api } from '@/lib/api';
import type { EditorApi } from './use-editor';
import { formatTimecode } from './media';
import { FONT_BASE } from './fonts';

/**
 * The preview (docs/editor.md): Remotion's Player running the same
 * `TimelineComposition` the export renders, so the picture here is the file.
 * The Player and the timeline's playhead follow each other; dragging on the
 * picture moves the selected item, the wheel scales it. Full screen (the
 * button, F, or a double-click) is CapCut's: the picture fitted to the
 * screen with a control bar that hides while you watch.
 */
export function Preview({ editor, playerRef }: { editor: EditorApi; playerRef: React.RefObject<PlayerRef | null> }) {
  const { timeline, playhead, setPlayhead } = editor;
  const [playing, setPlaying] = useState(false);
  const total = durationOf(timeline);
  const assets = useAssetUrls(timeline);
  const inputProps = useMemo(() => ({ timeline, assets, showPending: true, fontBase: FONT_BASE }), [timeline, assets]);
  const frame = useRef(playhead);

  // Player → playhead.
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    const onFrame = (e: { detail: { frame: number } }) => {
      // Only playback drives the playhead. A paused Player also reports frames
      // while it catches up with a seek — often older ones — and taking those
      // made the playhead jump back and forth under a drag.
      if (!player.isPlaying()) return;
      frame.current = e.detail.frame;
      setPlayhead(e.detail.frame);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    player.addEventListener('frameupdate', onFrame);
    player.addEventListener('play', onPlay);
    player.addEventListener('pause', onPause);
    return () => {
      player.removeEventListener('frameupdate', onFrame);
      player.removeEventListener('play', onPlay);
      player.removeEventListener('pause', onPause);
    };
  }, [playerRef, setPlayhead]);

  // Playhead → Player, when the change came from the timeline rather than playback.
  useEffect(() => {
    const player = playerRef.current;
    if (!player || playing) return;
    if (frame.current !== playhead) {
      frame.current = playhead;
      player.seekTo(Math.min(playhead, total - 1));
    }
  }, [playhead, playing, playerRef, total]);

  // ---- Direct manipulation of the selected visual item ----
  const box = useRef<HTMLDivElement>(null);
  const selected = editor.selectedItems.length === 1 ? editor.selectedItems[0]! : null;
  const movable = selected && (selected.type === 'text' || (selected.type === 'media' && selected.mediaKind !== 'audio')) ? selected : null;
  const drag = useRef<{ x: number; y: number; baseX: number; baseY: number } | null>(null);

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!movable) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, baseX: movable.transform.x, baseY: movable.transform.y };
  };
  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const el = box.current;
    if (!d || !movable || !el) return;
    const ratio = timeline.width / el.clientWidth;
    const x = Math.round(d.baseX + (event.clientX - d.x) * ratio);
    const y = Math.round(d.baseY + (event.clientY - d.y) * ratio);
    editor.preview((base) => updateItem(base, movable.id, { transform: { ...movable.transform, x, y } }));
  };
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    editor.commitDrag();
  };
  const onWheel = (event: React.WheelEvent) => {
    if (!movable) return;
    const t = movable.transform;
    const scale = Math.min(20, Math.max(0.05, t.scale * (event.deltaY < 0 ? 1.05 : 1 / 1.05)));
    editor.apply((base) => updateItem(base, movable.id, { transform: { ...t, scale: Math.round(scale * 1000) / 1000 } }), `scale:${movable.id}`);
  };

  const toggle = useCallback(() => playerRef.current?.toggle(), [playerRef]);

  // ---- Full screen ----
  const stage = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [chrome, setChrome] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage.current?.requestFullscreen().catch(() => undefined);
  }, []);
  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === stage.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleFull();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleFull]);
  // The controls show on any movement and fade after 2.5 s of stillness while playing.
  const wake = useCallback(() => {
    setChrome(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setChrome(false), 2500);
  }, []);
  useEffect(() => {
    if (!full || !playing) {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setChrome(true);
    } else wake();
  }, [full, playing, wake]);
  /** A seek that works mid-playback too — the playhead effect only seeks a paused Player. */
  const seek = useCallback(
    (to: number) => {
      const f = Math.max(0, Math.min(total - 1, Math.round(to)));
      frame.current = f;
      playerRef.current?.seekTo(f);
      setPlayhead(f);
    },
    [playerRef, setPlayhead, total],
  );

  return (
    <div ref={stage} className={clsx('flex h-full min-h-0 flex-col', full && 'relative bg-black', full && !chrome && 'cursor-none')} onPointerMove={full ? wake : undefined}>
      <div className={clsx('flex min-h-0 flex-1 items-center justify-center', full ? 'p-0' : 'p-3')} onDoubleClick={toggleFull}>
        <div
          ref={box}
          className={clsx('relative max-h-full max-w-full overflow-hidden bg-ink', !full && 'rounded-2xl border border-line-bright/50 shadow-lg')}
          style={{ aspectRatio: `${timeline.width} / ${timeline.height}`, height: '100%' }}
          onPointerDown={full ? undefined : onDown}
          onPointerMove={full ? undefined : onMove}
          onPointerUp={full ? undefined : onUp}
          onWheel={full ? undefined : onWheel}
          onClick={full ? toggle : undefined}
        >
          <Player
            ref={playerRef}
            component={TimelineComposition}
            inputProps={inputProps}
            durationInFrames={Math.max(1, total)}
            compositionWidth={timeline.width}
            compositionHeight={timeline.height}
            fps={timeline.fps}
            style={{ width: '100%', height: '100%' }}
            acknowledgeRemotionLicense
            clickToPlay={false}
            spaceKeyToPlayOrPause={false}
          />
          {movable && !full ? <div className="pointer-events-none absolute inset-0 ring-1 ring-inset ring-signal/40" /> : null}
        </div>
      </div>
      {full ? (
        <div className={clsx('absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-6 pt-10 pb-4 text-white transition-opacity duration-300', chrome ? 'opacity-100' : 'pointer-events-none opacity-0')}>
          <Scrubber frame={playhead} total={total} onSeek={seek} />
          <div className="mt-2 flex items-center gap-3">
            <button type="button" title="Back a second" className="grid size-7 shrink-0 place-items-center rounded-full hover:text-signal" onClick={() => seek(playhead - timeline.fps)}>
              <Rewind className="h-5 w-5" />
            </button>
            <button type="button" title="Play / pause (Space)" className="grid size-7 shrink-0 place-items-center rounded-full hover:text-signal" onClick={toggle}>
              {playing ? <Pause className="h-7 w-7" /> : <Play className="h-7 w-7" />}
            </button>
            <button type="button" title="Forward a second" className="grid size-7 shrink-0 place-items-center rounded-full hover:text-signal" onClick={() => seek(playhead + timeline.fps)}>
              <FastForward className="h-5 w-5" />
            </button>
            <span className="text-xs text-white/80">
              {formatTimecode(playhead, timeline.fps)} / {formatTimecode(total, timeline.fps)}
            </span>
            <div className="flex-1" />
            <button type="button" title="Exit full screen (Esc)" className="grid size-7 shrink-0 place-items-center rounded-full hover:text-signal" onClick={toggleFull}>
              <Minimize className="h-5 w-5" />
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-center gap-2 border-t border-line bg-panel px-3 py-1.5">
        <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal" title="Start" onClick={() => setPlayhead(0)}>
          <SkipBack className="h-4 w-4" />
        </button>
        <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full text-text hover:text-signal" title="Play / pause (Space)" onClick={toggle}>
          {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
        </button>
        <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal" title="End" onClick={() => setPlayhead(Math.max(0, total - 1))}>
          <SkipForward className="h-4 w-4" />
        </button>
        <span className="text-[11px] text-text-dim">
          {formatTimecode(playhead, timeline.fps)} / {formatTimecode(total, timeline.fps)}
        </span>
        <button type="button" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal" title="Full screen (F)" onClick={toggleFull}>
          <Maximize className="h-4 w-4" />
        </button>
        </div>
      )}
    </div>
  );
}

/** Full screen's progress bar: click or drag anywhere on it to seek. */
function Scrubber({ frame, total, onSeek }: { frame: number; total: number; onSeek: (frame: number) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const at = (clientX: number) => {
    const rect = bar.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 0;
    return ((clientX - rect.left) / rect.width) * total;
  };
  const pct = total > 0 ? Math.min(100, (frame / total) * 100) : 0;
  return (
    <div
      ref={bar}
      role="slider"
      aria-label="Seek"
      aria-valuenow={frame}
      className="group relative h-4 cursor-pointer touch-none"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        onSeek(at(e.clientX));
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) onSeek(at(e.clientX));
      }}
    >
      <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/25 transition-[height] group-hover:h-1.5" />
      <div className="absolute top-1/2 left-0 h-1 -translate-y-1/2 rounded-full bg-signal transition-[height] group-hover:h-1.5" style={{ width: `${pct}%` }} />
      <div className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow" style={{ left: `${pct}%` }} />
    </div>
  );
}

/** asset id → the API's content route, which serves ranges so the Player can seek. */
function useAssetUrls(timeline: Timeline): Record<string, string> {
  const ids = timeline.items.flatMap((i) => (i.type === 'media' ? [i.assetId] : [])).sort().join(',');
  return useMemo(() => {
    const out: Record<string, string> = {};
    for (const id of ids ? ids.split(',') : []) out[id] = api.artifacts.contentUrl(id);
    return out;
  }, [ids]);
}
