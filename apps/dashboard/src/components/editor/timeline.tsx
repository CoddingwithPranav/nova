'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { AudioLines, Captions, Copy, Eye, EyeOff, Film, GripVertical, Layers, Scissors, SplitSquareHorizontal, Trash2, Loader2, Lock, Maximize2, Minus, Plus, TriangleAlert, Type, Unlock, Volume2, VolumeX, X } from 'lucide-react';
import { durationOf, itemEnd, type MediaItem, type Timeline, type TimelineItem, type Track, type TrackKind } from '@homelab/shared';
import { addTrack, deleteItems, detachAudio, duplicateItems, itemsInRange, moveItem, moveItems, moveTrack, nearestGroupDelta, removeTrack, splitAt, snapCandidates, snapFrame, trimEnd, trimStart, updateItem, updateTrack } from '@homelab/timeline';
import { api } from '@/lib/api';
import type { EditorApi } from './use-editor';
import { ARTIFACT_DRAG_TYPE, MUSIC_DRAG_TYPE, formatTimecode, type DraggedArtifact } from './media';
import type { MusicHit } from '@homelab/shared';

const HEADER_WIDTH = 148;
const RULER_HEIGHT = 26;
const EDGE_PX = 7;
const SNAP_PX = 8;
/** Pixels per frame, at the tightest and widest. */
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 40;
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

const ROW_HEIGHT: Record<TrackKind, number> = { video: 72, overlay: 52, text: 34, caption: 34, audio: 52 };
/** The "+ track" row under the tracks. */
const FOOTER_HEIGHT = 32;
/** How far rows grow to fill a taller pane — past this, thumbnails stop gaining anything. */
const MAX_ROW_SCALE = 2.5;
const TRACK_ICON: Record<TrackKind, typeof Film> = { video: Film, overlay: Layers, text: Type, caption: Captions, audio: AudioLines };

export interface TimelineProps {
  editor: EditorApi;
  zoom: number;
  onZoom: (zoom: number) => void;
  onDropArtifact: (artifact: DraggedArtifact, trackId: string, frame: number) => void;
  onDropFiles: (files: File[], trackId: string, frame: number) => void;
  onDropMusic: (hit: MusicHit, trackId: string, frame: number) => void;
}

type DragMode = 'move' | 'trim-start' | 'trim-end';

/**
 * The multi-track timeline (docs/editor.md). Clips move and trim with the
 * pointer, snapping to other clips' edges, the playhead and beat markers; a
 * drag previews without an undo step and records one on release. Tiles from
 * the media panel and files from the desktop drop onto any row.
 */
export function TimelineView({ editor, zoom, onZoom, onDropArtifact, onDropFiles, onDropMusic }: TimelineProps) {
  const { timeline, playhead, setPlayhead, selection, setSelection } = editor;
  const scroller = useRef<HTMLDivElement>(null);
  const [dropHint, setDropHint] = useState<{ trackId: string; frame: number } | null>(null);
  const fps = timeline.fps;
  const total = durationOf(timeline);
  // Always ten seconds of runway past the end, so there is somewhere to drop.
  const width = (total + fps * 10) * zoom;

  const frameAt = useCallback(
    (clientX: number): number => {
      const el = scroller.current;
      if (!el) return 0;
      const rect = el.getBoundingClientRect();
      return Math.max(0, Math.round((clientX - rect.left - HEADER_WIDTH + el.scrollLeft) / zoom));
    },
    [zoom],
  );

  // ---- Clip drag / trim ----
  // A drag of a clip that is part of a multi-selection moves the whole group
  // (CapCut's behaviour); a plain click on it, with no movement, then narrows
  // the selection to that clip alone.
  const drag = useRef<{ mode: DragMode; itemId: string; startX: number; item: TimelineItem; candidates: number[]; group: string[]; moved: boolean } | null>(null);

  const onClipPointerDown = (event: ReactPointerEvent<HTMLDivElement>, item: TimelineItem, track: Track) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    const inGroup = selection.includes(item.id) && selection.length > 1;
    if (additive) setSelection(selection.includes(item.id) ? selection.filter((s) => s !== item.id) : [...selection, item.id]);
    else if (!inGroup) setSelection([item.id]);
    if (track.locked || additive) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const mode: DragMode = x < EDGE_PX ? 'trim-start' : x > rect.width - EDGE_PX ? 'trim-end' : 'move';
    const group = mode === 'move' && inGroup ? selection : [item.id];
    drag.current = { mode, itemId: item.id, startX: event.clientX, item, group, moved: false, candidates: snapCandidates(timeline, { playhead, exclude: new Set(group) }) };
    // Window listeners, not pointer capture: a clip dragged to another track
    // re-mounts under that row, and capture would die with the old element.
    const move = (e: PointerEvent) => onDragMove(e.clientX, e.clientY);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      const d = drag.current;
      if (!d) return;
      drag.current = null;
      editor.commitDrag();
      if (!d.moved && d.group.length > 1) setSelection([d.itemId]);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  const onDragMove = (clientX: number, clientY: number) => {
    const d = drag.current;
    if (!d) return;
    const dx = Math.round((clientX - d.startX) / zoom);
    if (Math.abs(clientX - d.startX) > 3) d.moved = true;
    if (!d.moved) return;
    const threshold = Math.max(1, Math.round(SNAP_PX / zoom));
    const { item } = d;
    if (d.mode === 'move' && d.group.length > 1) {
      // The group keeps its tracks; the dragged clip's edges snap for all of it.
      let delta = dx;
      const start = snapFrame(item.from + dx, d.candidates, threshold);
      if (start.snapped) delta = start.frame - item.from;
      else {
        const end = snapFrame(itemEnd(item) + dx, d.candidates, threshold);
        if (end.snapped) delta = end.frame - itemEnd(item);
      }
      editor.preview((base) => moveItems(base, d.group, nearestGroupDelta(base, d.group, delta)));
    } else if (d.mode === 'move') {
      let from = Math.max(0, item.from + dx);
      const start = snapFrame(from, d.candidates, threshold);
      if (start.snapped) from = start.frame;
      else {
        const end = snapFrame(from + item.durationInFrames, d.candidates, threshold);
        if (end.snapped) from = Math.max(0, end.frame - item.durationInFrames);
      }
      const under = document.elementsFromPoint(clientX, clientY).find((el) => el instanceof HTMLElement && el.dataset['laneTrack']) as HTMLElement | undefined;
      const trackId = under?.dataset['laneTrack'] ?? item.trackId;
      editor.preview((base) => moveItem(base, item.id, { from, trackId }));
    } else if (d.mode === 'trim-start') {
      const target = snapFrame(item.from + dx, d.candidates, threshold).frame;
      editor.preview((base) => trimStart(base, item.id, target));
    } else {
      const target = snapFrame(itemEnd(item) + dx, d.candidates, threshold).frame;
      editor.preview((base) => trimEnd(base, item.id, target));
    }
  };

  // ---- Right-click menu on a clip: the actions, where the clip is ----
  const [menu, setMenu] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const onClipContextMenu = (event: React.MouseEvent<HTMLDivElement>, item: TimelineItem) => {
    event.preventDefault();
    const ids = selection.includes(item.id) ? selection : [item.id];
    if (!selection.includes(item.id)) setSelection([item.id]);
    setMenu({ x: event.clientX, y: event.clientY, ids });
  };
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null);
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', key);
    };
  }, [menu]);
  const menuItems = menu
    ? (() => {
        const items = timeline.items.filter((i) => menu.ids.includes(i.id));
        const videos = items.filter((i) => i.type === 'media' && i.mediaKind === 'video');
        const many = items.length > 1;
        return [
          { label: many ? `Split ${items.length} at playhead` : 'Split at playhead', icon: Scissors, run: () => editor.apply((t) => splitAt(t, playhead, menu.ids)) },
          { label: many ? `Duplicate ${items.length}` : 'Duplicate', icon: Copy, run: () => editor.apply((t) => duplicateItems(t, menu.ids).timeline) },
          ...(videos.length ? [{ label: videos.length > 1 ? `Detach audio from ${videos.length}` : 'Detach audio', icon: SplitSquareHorizontal, run: () => editor.apply((t) => videos.reduce((acc, v) => detachAudio(acc, v.id).timeline, t)) }] : []),
          { label: 'Delete', icon: Trash2, danger: true, run: () => editor.apply((t) => deleteItems(t, menu.ids, { ripple: true })) },
          { label: 'Delete, keep gap', icon: Trash2, danger: true, run: () => editor.apply((t) => deleteItems(t, menu.ids)) },
        ];
      })()
    : [];

  // ---- Reorder tracks by dragging their grip ----
  // Reorder by the grip. A track moves one place when the pointer passes the
  // *middle* of its neighbour — swapping as soon as the pointer was over
  // another row flickered forever between rows of different heights, since
  // the swap put the other row straight back under the pointer.
  const [grabbedTrack, setGrabbedTrack] = useState<string | null>(null);
  const onTrackGrab = (event: ReactPointerEvent<HTMLButtonElement>, trackId: string) => {
    event.preventDefault();
    event.stopPropagation();
    setGrabbedTrack(trackId);
    const rowOf = (id: string) => scroller.current?.querySelector<HTMLElement>(`[data-track-row="${id}"]`) ?? null;
    // `editor.preview` applies to the timeline as it was when the drag began,
    // so the order so far is kept here and each step re-applies it whole.
    const order = timeline.tracks.map((t) => t.id);
    let queued: number | null = null;
    let raf = 0;
    const step = (y: number) => {
      const index = order.indexOf(trackId);
      const self = rowOf(trackId)?.getBoundingClientRect();
      if (index < 0 || !self) return;
      const mid = (id: string | undefined) => {
        const r = id ? rowOf(id)?.getBoundingClientRect() : undefined;
        return r ? r.top + r.height / 2 : null;
      };
      let to = index;
      const aboveMid = mid(order[index - 1]);
      const belowMid = mid(order[index + 1]);
      if (y < self.top && aboveMid !== null && y < aboveMid) to = index - 1;
      else if (y > self.bottom && belowMid !== null && y > belowMid) to = index + 1;
      if (to === index) return;
      order.splice(index, 1);
      order.splice(to, 0, trackId);
      editor.preview((base) => moveTrack(base, trackId, to));
    };
    // One step per screen frame, after the last move has been drawn, so the
    // rows read are where they are now.
    const move = (e: PointerEvent) => {
      queued = e.clientY;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (queued !== null) step(queued);
        });
      }
    };
    const up = () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setGrabbedTrack(null);
      editor.commitDrag();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // ---- Marquee: drag on empty timeline to select every clip the box touches ----
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const onLanePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const el = scroller.current;
    if (!el) return;
    const origin = el.getBoundingClientRect();
    const base = event.shiftKey || event.metaKey || event.ctrlKey ? selection : [];
    const startX = event.clientX;
    const startY = event.clientY;
    let moved = false;
    const toContent = (cx: number, cy: number) => ({ x: cx - origin.left + el.scrollLeft, y: cy - origin.top + el.scrollTop });
    const update = (cx: number, cy: number) => {
      const a = toContent(startX, startY);
      const b = toContent(cx, cy);
      setMarquee({ x0: a.x, y0: a.y, x1: b.x, y1: b.y });
      // Tracks whose rows the box crosses, frames the box spans.
      const top = Math.min(startY, cy);
      const bottom = Math.max(startY, cy);
      const rows = [...el.querySelectorAll<HTMLElement>('[data-lane-track]')].filter((row) => {
        const r = row.getBoundingClientRect();
        return r.bottom > top && r.top < bottom;
      });
      const hit = itemsInRange(timeline, rows.map((r) => r.dataset['laneTrack']!), frameAt(startX), frameAt(cx));
      setSelection([...new Set([...base, ...hit])]);
    };
    const move = (e: PointerEvent) => {
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
      moved = true;
      update(e.clientX, e.clientY);
    };
    const up = (e: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setMarquee(null);
      // A click, not a drag: clear the selection and put the playhead there.
      if (!moved) {
        if (!base.length) setSelection([]);
        setPlayhead(frameAt(e.clientX));
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // ---- Fades: drag the round handle at a clip's top corner (CapCut) ----
  // One undo step per drag; a fade never runs past the clip's middle.
  const startFade = useCallback(
    (event: ReactPointerEvent<HTMLElement>, item: MediaItem, edge: 'in' | 'out') => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const base = edge === 'in' ? item.fadeInFrames : item.fadeOutFrames;
      const max = Math.floor(item.durationInFrames / 2);
      const move = (e: PointerEvent) => {
        const dx = Math.round((e.clientX - startX) / zoomRef.current);
        const frames = Math.max(0, Math.min(max, edge === 'in' ? base + dx : base - dx));
        editor.preview((t) => updateItem(t, item.id, edge === 'in' ? { fadeInFrames: frames } : { fadeOutFrames: frames }));
      };
      const up = () => {
        editor.commitDrag();
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    },
    [editor],
  );

  // ---- The playhead: drag its head, or scrub anywhere on the ruler ----
  // Window listeners like a clip drag, so the scrub keeps going when the
  // pointer leaves the ruler and ends on a cancel as well as a release.
  const scrubbing = useRef(false);
  const startScrub = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    scrubbing.current = true;
    const candidates = snapCandidates(timeline, { includeMarkers: true });
    const threshold = Math.max(1, Math.round(SNAP_PX / zoom));
    const scrubTo = (clientX: number, free: boolean) => {
      const el = scroller.current;
      if (el) {
        // Near either edge the timeline scrolls, so the playhead can travel past the view.
        const rect = el.getBoundingClientRect();
        const edge = 40;
        if (clientX > rect.right - edge) el.scrollLeft += Math.min(40, clientX - (rect.right - edge));
        else if (clientX < rect.left + HEADER_WIDTH + edge) el.scrollLeft -= Math.min(40, rect.left + HEADER_WIDTH + edge - clientX);
      }
      const frame = frameAt(clientX);
      // Alt scrubs freely; otherwise it catches clip edges and markers.
      setPlayhead(free ? frame : snapFrame(frame, candidates, threshold).frame);
    };
    scrubTo(event.clientX, event.altKey);
    // One update per screen frame: pointer events can outpace the preview's
    // seeks, and each update re-renders the editor.
    let queued: { x: number; free: boolean } | null = null;
    let raf = 0;
    const move = (e: PointerEvent) => {
      queued = { x: e.clientX, free: e.altKey };
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (queued) scrubTo(queued.x, queued.free);
        });
      }
    };
    const up = () => {
      if (raf) cancelAnimationFrame(raf);
      if (queued) scrubTo(queued.x, queued.free);
      scrubbing.current = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // While playing (or stepping with the keys) the view follows the playhead
  // once it runs out of sight; a scrub moves the view itself.
  // Only the playhead moving triggers it — a zoom keeps its own anchor (below).
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useEffect(() => {
    const el = scroller.current;
    if (!el || scrubbing.current) return;
    const x = playhead * zoomRef.current;
    const visible = el.clientWidth - HEADER_WIDTH;
    if (x < el.scrollLeft || x > el.scrollLeft + visible - 16) el.scrollLeft = Math.max(0, x - visible * 0.2);
  }, [playhead]);

  // ---- Rows fill the pane: drag the timeline taller and the tracks grow ----
  const [paneHeight, setPaneHeight] = useState(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setPaneHeight(el.clientHeight));
    observer.observe(el);
    setPaneHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);
  const baseRows = timeline.tracks.reduce((sum, t) => sum + ROW_HEIGHT[t.kind], 0);
  const rowScale = baseRows > 0 && paneHeight > 0 ? Math.min(MAX_ROW_SCALE, Math.max(1, (paneHeight - RULER_HEIGHT - FOOTER_HEIGHT) / baseRows)) : 1;

  // ---- Zoom: the wheel, − / +, the slider, Fit ----
  // Every zoom keeps one frame still on screen: the one under the pointer for
  // the wheel, the playhead for the buttons. The scroll is corrected after the
  // new width has rendered — set before, the browser would clamp it.
  const anchor = useRef<{ frame: number; offset: number } | null>(null);
  const playheadRef = useRef(playhead);
  playheadRef.current = playhead;
  const zoomTo = useCallback(
    (next: number, clientX?: number) => {
      const el = scroller.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const offset = clientX !== undefined ? clientX - rect.left - HEADER_WIDTH : playheadRef.current * zoomRef.current - el.scrollLeft;
        const frame = clientX !== undefined ? (offset + el.scrollLeft) / zoomRef.current : playheadRef.current;
        anchor.current = { frame, offset: Math.max(0, Math.min(el.clientWidth - HEADER_WIDTH, offset)) };
      }
      onZoom(clampZoom(next));
    },
    [onZoom],
  );
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = null;
    el.scrollLeft = Math.max(0, a.frame * zoom - a.offset);
  }, [zoom]);
  const fit = () => {
    const el = scroller.current;
    if (!el) return;
    anchor.current = { frame: 0, offset: 0 };
    onZoom(clampZoom((el.clientWidth - HEADER_WIDTH - 24) / Math.max(total, fps)));
  };

  // A plain wheel zooms (CapCut's timeline); Shift+wheel scrolls sideways and
  // the wheel over the track headers scrolls the tracks. A native listener,
  // because React's wheel listener is passive and cannot stop the page scroll.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey && !event.ctrlKey) return;
      const rect = el.getBoundingClientRect();
      if (!event.ctrlKey && !event.metaKey && event.clientX < rect.left + HEADER_WIDTH) return;
      // A sideways trackpad swipe is a scroll, not a zoom.
      if (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const delta = Math.max(-120, Math.min(120, event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY));
      zoomTo(zoomRef.current * Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0025)), event.clientX);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  // ---- Drops from the media panel and the desktop ----
  const onLaneDragOver = (event: DragEvent<HTMLDivElement>, trackId: string) => {
    const types = event.dataTransfer.types;
    if (!types.includes(ARTIFACT_DRAG_TYPE) && !types.includes(MUSIC_DRAG_TYPE) && !types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDropHint({ trackId, frame: frameAt(event.clientX) });
  };
  const onLaneDrop = (event: DragEvent<HTMLDivElement>, trackId: string) => {
    event.preventDefault();
    setDropHint(null);
    const frame = frameAt(event.clientX);
    const song = event.dataTransfer.getData(MUSIC_DRAG_TYPE);
    if (song) {
      onDropMusic(JSON.parse(song) as MusicHit, trackId, frame);
      return;
    }
    const payload = event.dataTransfer.getData(ARTIFACT_DRAG_TYPE);
    if (payload) {
      onDropArtifact(JSON.parse(payload) as DraggedArtifact, trackId, frame);
      return;
    }
    const files = [...event.dataTransfer.files];
    if (files.length) onDropFiles(files, trackId, frame);
  };

  const beats = useMemo(() => timeline.markers.filter((m) => m.kind !== 'note'), [timeline.markers]);

  return (
    <div className="flex h-full min-h-0 flex-col border-t border-line bg-ink">
      <div className="flex shrink-0 items-center gap-1 border-b border-line bg-panel px-2 py-0.5">
        <span className="text-[9px] text-text-faint">Scroll to zoom · Shift+scroll to pan</span>
        <div className="flex-1" />
        <button type="button" title="Zoom out" onClick={() => zoomTo(zoom / 1.4)} className="rounded p-1 text-text-dim hover:text-signal">
          <Minus className="h-3.5 w-3.5" />
        </button>
        <input type="range" aria-label="Timeline zoom" min={Math.log(ZOOM_MIN)} max={Math.log(ZOOM_MAX)} step={0.01} value={Math.log(zoom)} onChange={(e) => zoomTo(Math.exp(Number(e.target.value)))} className="w-28 accent-signal" />
        <button type="button" title="Zoom in" onClick={() => zoomTo(zoom * 1.4)} className="rounded p-1 text-text-dim hover:text-signal">
          <Plus className="h-3.5 w-3.5" />
        </button>
        <button type="button" title="Fit the whole video" onClick={fit} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-text-dim hover:text-signal">
          <Maximize2 className="h-3 w-3" /> Fit
        </button>
      </div>
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-auto">
        <div className="relative" style={{ width: width + HEADER_WIDTH, minWidth: '100%' }}>
          {/* Ruler */}
          <div className="sticky top-0 z-20 flex" style={{ height: RULER_HEIGHT }}>
            <div className="sticky left-0 z-30 flex shrink-0 items-center border-b border-r border-line bg-panel px-2 text-[10px] text-text-faint" style={{ width: HEADER_WIDTH }}>
              {formatTimecode(playhead, fps)}
            </div>
            <div
              className="relative flex-1 cursor-col-resize border-b border-line bg-panel"
              onPointerDown={startScrub}
            >
              <Ruler fps={fps} zoom={zoom} frames={total + fps * 10} />
              {beats.map((m) => (
                <div key={`${m.kind}-${m.frame}`} className={clsx('absolute bottom-0 w-px', m.kind === 'beat' ? 'h-2 bg-state-waiting' : 'h-3 bg-state-cancelled')} style={{ left: m.frame * zoom }} />
              ))}
              {/* The playhead's head lives in the ruler, above its background, as a grab handle. */}
              <div
                role="slider"
                aria-label="Playhead"
                aria-valuenow={playhead}
                title="Drag to scrub · Alt for no snapping"
                className="group absolute top-0 z-10 flex h-full w-3 -translate-x-1/2 cursor-ew-resize justify-center"
                style={{ left: playhead * zoom }}
                onPointerDown={startScrub}
              >
                <div className="h-full w-px bg-signal" />
                <div className="absolute top-0 h-0 w-0 border-x-[6px] border-t-[9px] border-x-transparent border-t-signal transition-transform group-hover:scale-125" />
              </div>
            </div>
          </div>

          {/* Rows */}
          {timeline.tracks.map((track) => (
            <TrackRow
              key={track.id}
              track={track}
              timeline={timeline}
              zoom={zoom}
              rowScale={rowScale}
              onFadeDown={startFade}
              selection={selection}
              dropFrame={dropHint?.trackId === track.id ? dropHint.frame : null}
              onClipPointerDown={onClipPointerDown}
              onClipContextMenu={onClipContextMenu}
              onTrackGrab={onTrackGrab}
              grabbed={grabbedTrack === track.id}
              onLaneDown={onLanePointerDown}
              onDragOver={(e) => onLaneDragOver(e, track.id)}
              onDragLeave={() => setDropHint(null)}
              onDrop={(e) => onLaneDrop(e, track.id)}
              onPatch={(patch) => editor.apply((t) => updateTrack(t, track.id, patch))}
              onRemove={() => editor.apply((t) => removeTrack(t, track.id))}
            />
          ))}

          <div className="flex items-center gap-1 border-b border-line px-2 py-1.5" style={{ width: HEADER_WIDTH }}>
            {(['video', 'overlay', 'text', 'caption', 'audio'] as const).map((kind) => {
              const Icon = TRACK_ICON[kind];
              return (
                <button
                  key={kind}
                  type="button"
                  title={`Add a ${kind} track`}
                  className="flex items-center rounded p-1 text-text-faint hover:bg-panel-raised/70 hover:text-signal"
                  onClick={() => editor.apply((t) => addTrack(t, kind).timeline)}
                >
                  <Plus className="h-2.5 w-2.5" />
                  <Icon className="h-3 w-3" />
                </button>
              );
            })}
          </div>

          {marquee ? (
            <div
              className="pointer-events-none absolute z-20 rounded-sm border border-signal bg-signal/10"
              style={{ left: Math.min(marquee.x0, marquee.x1), top: Math.min(marquee.y0, marquee.y1), width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0) }}
            />
          ) : null}

          {menu ? (
            <div className="fixed z-50 min-w-44 overflow-hidden rounded border border-line-bright bg-panel-raised py-1 shadow-lg" style={{ left: menu.x, top: menu.y }} onPointerDown={(e) => e.stopPropagation()}>
              {menuItems.map((m) => (
                <button
                  key={m.label}
                  type="button"
                  onClick={() => {
                    m.run();
                    setMenu(null);
                  }}
                  className={clsx('flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-panel', 'danger' in m && m.danger ? 'text-state-failed' : 'text-text')}
                >
                  <m.icon className="h-3.5 w-3.5" /> {m.label}
                </button>
              ))}
            </div>
          ) : null}

          {/* Playhead — the whole line is a grab handle, not only its head. */}
          <div
            role="slider"
            aria-label="Playhead"
            aria-valuenow={playhead}
            title="Drag to scrub · Alt for no snapping"
            className="group absolute bottom-0 z-10 flex w-2.5 -translate-x-1/2 cursor-ew-resize touch-none justify-center"
            style={{ left: HEADER_WIDTH + playhead * zoom, top: RULER_HEIGHT }}
            onPointerDown={startScrub}
          >
            <div className="h-full w-px bg-signal transition-[width] group-hover:w-0.5" />
          </div>
        </div>
      </div>
    </div>
  );
}

function Ruler({ fps, zoom, frames }: { fps: number; zoom: number; frames: number }) {
  // A label every N seconds so labels stay ~80px apart at any zoom.
  const pxPerSecond = fps * zoom;
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  const step = steps.find((s) => s * pxPerSecond >= 80) ?? 300;
  const ticks: number[] = [];
  for (let s = 0; s * fps <= frames; s += step) ticks.push(s);
  return (
    <>
      {ticks.map((s) => (
        <div key={s} className="absolute top-0 h-full border-l border-line-bright pl-1 text-[9px] text-text-faint" style={{ left: s * pxPerSecond }}>
          {formatTimecode(s * fps, fps).replace(/\.\d+$/, '')}
        </div>
      ))}
    </>
  );
}

interface TrackRowProps {
  track: Track;
  timeline: Timeline;
  zoom: number;
  /** ≥ 1: how much taller than its base height the row is drawn, to fill the pane. */
  rowScale: number;
  onFadeDown: (e: ReactPointerEvent<HTMLElement>, item: MediaItem, edge: 'in' | 'out') => void;
  selection: string[];
  dropFrame: number | null;
  onClipPointerDown: (e: ReactPointerEvent<HTMLDivElement>, item: TimelineItem, track: Track) => void;
  onClipContextMenu: (e: React.MouseEvent<HTMLDivElement>, item: TimelineItem) => void;
  onTrackGrab: (e: ReactPointerEvent<HTMLButtonElement>, trackId: string) => void;
  /** Being dragged by its grip — lifted, so the eye can follow it. */
  grabbed: boolean;
  onLaneDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDragOver: (e: DragEvent<HTMLDivElement>) => void;
  onDragLeave: () => void;
  onDrop: (e: DragEvent<HTMLDivElement>) => void;
  onPatch: (patch: Partial<Pick<Track, 'muted' | 'locked' | 'hidden' | 'name'>>) => void;
  onRemove: () => void;
}

function TrackRow(props: TrackRowProps) {
  const { track, timeline, zoom, selection, dropFrame } = props;
  const Icon = TRACK_ICON[track.kind];
  const items = timeline.items.filter((i) => i.trackId === track.id);
  const height = Math.floor(ROW_HEIGHT[track.kind] * props.rowScale);
  return (
    <div data-track-row={track.id} className={clsx('flex border-b border-line', props.grabbed && 'relative z-20 bg-panel-raised shadow-lg ring-1 ring-signal/50')} style={{ height }}>
      <div className="group sticky left-0 z-10 flex shrink-0 items-center gap-1 border-r border-line bg-panel px-1" style={{ width: HEADER_WIDTH }}>
        <button type="button" title="Drag to reorder — lower tracks draw on top" onPointerDown={(e) => props.onTrackGrab(e, track.id)} className="cursor-grab touch-none rounded p-0.5 text-text-faint hover:text-text active:cursor-grabbing">
          <GripVertical className="h-3 w-3" />
        </button>
        <Icon className="h-3.5 w-3.5 shrink-0 text-text-faint" />
        <span className="min-w-0 flex-1 truncate text-[10px] text-text-dim">{track.name}</span>
        {track.kind !== 'text' && track.kind !== 'caption' ? (
          <HeaderToggle on={track.muted} title={track.muted ? 'Unmute' : 'Mute'} onClick={() => props.onPatch({ muted: !track.muted })} icon={track.muted ? VolumeX : Volume2} />
        ) : null}
        {track.kind !== 'audio' ? (
          <HeaderToggle on={track.hidden} title={track.hidden ? 'Show' : 'Hide'} onClick={() => props.onPatch({ hidden: !track.hidden })} icon={track.hidden ? EyeOff : Eye} />
        ) : null}
        <HeaderToggle on={track.locked} title={track.locked ? 'Unlock' : 'Lock'} onClick={() => props.onPatch({ locked: !track.locked })} icon={track.locked ? Lock : Unlock} />
        {items.length === 0 ? (
          <button type="button" title="Remove track" className="hidden rounded p-0.5 text-text-faint hover:text-state-failed group-hover:block" onClick={props.onRemove}>
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      <div
        data-lane-track={track.id}
        className={clsx('relative flex-1', track.locked && 'opacity-60')}
        onPointerDown={props.onLaneDown}
        onDragOver={props.onDragOver}
        onDragLeave={props.onDragLeave}
        onDrop={props.onDrop}
      >
        {items.map((item) => (
          <Clip
            key={item.id}
            item={item}
            track={track}
            fps={timeline.fps}
            zoom={zoom}
            height={height}
            selected={selection.includes(item.id)}
            onPointerDown={(e) => props.onClipPointerDown(e, item, track)}
            onContextMenu={(e) => props.onClipContextMenu(e, item)}
            onFadeDown={props.onFadeDown}
          />
        ))}
        {dropFrame !== null ? <div className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-signal" style={{ left: dropFrame * zoom }} /> : null}
      </div>
    </div>
  );
}

function HeaderToggle({ on, title, onClick, icon: Icon }: { on: boolean; title: string; onClick: () => void; icon: typeof Eye }) {
  return (
    <button type="button" title={title} onClick={onClick} className={clsx('rounded p-0.5 hover:bg-panel-raised/70', on ? 'text-state-cancelled' : 'text-text-faint hover:text-text')}>
      <Icon className="h-3 w-3" />
    </button>
  );
}

const CLIP_STYLE: Record<string, string> = {
  video: 'border-category-media/70 bg-category-media/15',
  image: 'border-category-media/70 bg-category-media/15',
  audio: 'border-trace-memory/70 bg-trace-memory/15',
  text: 'border-category-ai/70 bg-category-ai/20',
  caption: 'border-category-ai/70 bg-category-ai/20',
  pending: 'border-category-generation/70 bg-category-generation/15',
};

interface ClipProps {
  item: TimelineItem;
  track: Track;
  fps: number;
  zoom: number;
  height: number;
  selected: boolean;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void;
  onFadeDown: (e: ReactPointerEvent<HTMLElement>, item: MediaItem, edge: 'in' | 'out') => void;
}

const Clip = memo(function Clip({ item, track, fps, zoom, height, selected, onPointerDown, onContextMenu, onFadeDown }: ClipProps) {
  const left = item.from * zoom;
  // Every keyframe of the item, drawn along its bottom edge as CapCut does.
  const keys = item.type === 'media' || item.type === 'text' ? [...new Set(Object.values(item.keyframes).flatMap((k) => (k ?? []).map((f) => f.frame)))] : [];
  const width = Math.max(4, item.durationInFrames * zoom);
  const style = item.type === 'media' ? CLIP_STYLE[item.mediaKind] : CLIP_STYLE[item.type];
  return (
    <div
      className={clsx(
        'group/clip absolute top-1 bottom-1 overflow-hidden rounded border select-none',
        track.locked ? 'cursor-not-allowed' : 'cursor-grab active:cursor-grabbing',
        style,
        selected && 'ring-2 ring-signal',
      )}
      style={{ left, width }}
      onPointerDown={onPointerDown}
      onContextMenu={onContextMenu}
      title={clipTitle(item, fps)}
    >
      <ClipBody item={item} height={height - 8} width={width} fps={fps} />
      {keys.map((f) => (
        <div key={f} className="pointer-events-none absolute bottom-0.5 h-1.5 w-1.5 -translate-x-1/2 rotate-45 bg-signal ring-1 ring-ink" style={{ left: f * zoom }} />
      ))}
      {item.type === 'media' ? <FadeRamps item={item} zoom={zoom} width={width} /> : null}
      {!track.locked ? (
        <>
          <div className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize bg-text/0 hover:bg-text/30" />
          <div className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize bg-text/0 hover:bg-text/30" />
          {item.type === 'media' && width >= 28 ? (
            <>
              <FadeHandle title={`Fade in ${(item.fadeInFrames / fps).toFixed(1)}s — drag`} left={Math.max(6, item.fadeInFrames * zoom)} show={selected || item.fadeInFrames > 0} onPointerDown={(e) => onFadeDown(e, item, 'in')} />
              <FadeHandle title={`Fade out ${(item.fadeOutFrames / fps).toFixed(1)}s — drag`} left={Math.min(width - 6, width - item.fadeOutFrames * zoom)} show={selected || item.fadeOutFrames > 0} onPointerDown={(e) => onFadeDown(e, item, 'out')} />
            </>
          ) : null}
        </>
      ) : null}
    </div>
  );
});

/** The fade's shape over the clip: a shaded wedge from the corner, as CapCut draws it. */
function FadeRamps({ item, zoom, width }: { item: MediaItem; zoom: number; width: number }) {
  const fin = Math.min(width, item.fadeInFrames * zoom);
  const fout = Math.min(width, item.fadeOutFrames * zoom);
  if (!fin && !fout) return null;
  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" preserveAspectRatio="none" viewBox={`0 0 ${width} 100`}>
      {fin ? <polygon points={`0,0 ${fin},0 0,100`} className="fill-ink/55" /> : null}
      {fin ? <line x1={0} y1={100} x2={fin} y2={0} vectorEffect="non-scaling-stroke" className="stroke-text/70" strokeWidth={1} /> : null}
      {fout ? <polygon points={`${width},0 ${width - fout},0 ${width},100`} className="fill-ink/55" /> : null}
      {fout ? <line x1={width - fout} y1={0} x2={width} y2={100} vectorEffect="non-scaling-stroke" className="stroke-text/70" strokeWidth={1} /> : null}
    </svg>
  );
}

function FadeHandle({ left, title, show, onPointerDown }: { left: number; title: string; show: boolean; onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void }) {
  return (
    <div
      role="slider"
      aria-label={title}
      title={title}
      onPointerDown={onPointerDown}
      className={clsx('absolute top-0.5 z-10 h-2.5 w-2.5 -translate-x-1/2 cursor-ew-resize touch-none rounded-full border border-ink bg-text shadow transition-opacity hover:scale-125 hover:bg-signal', show ? 'opacity-100' : 'opacity-0 group-hover/clip:opacity-100')}
      style={{ left }}
    />
  );
}

function clipTitle(item: TimelineItem, fps: number): string {
  const length = `${(item.durationInFrames / fps).toFixed(2)}s`;
  switch (item.type) {
    case 'media':
      return `${item.label ?? item.mediaKind} · ${length}${item.speed !== 1 ? ` · ${item.speed}×` : ''}`;
    case 'text':
      return `${item.text} · ${length}`;
    case 'caption':
      return item.words.map((w) => w.text).join(' ');
    case 'pending':
      return item.error ?? `${item.label} — generating`;
  }
}

function ClipBody({ item, height, width, fps }: { item: TimelineItem; height: number; width: number; fps: number }) {
  if (item.type === 'text') return <Label icon={Type} text={item.text} />;
  if (item.type === 'caption') return <Label icon={Captions} text={item.words.map((w) => w.text).join(' ')} />;
  if (item.type === 'pending') {
    return (
      <div className={clsx('flex h-full items-center gap-1 px-1.5 text-[10px]', item.error ? 'text-state-failed' : 'text-text-dim')}>
        {item.error ? <TriangleAlert className="h-3 w-3 shrink-0" /> : <Loader2 className="h-3 w-3 shrink-0 animate-spin" />}
        <span className="truncate">{item.error ? `Failed: ${item.label}` : item.label}</span>
      </div>
    );
  }
  if (item.mediaKind === 'audio') {
    return (
      <>
        <WaveformView assetId={item.assetId} fromSeconds={item.sourceInFrames / fps} seconds={(item.durationInFrames * item.speed) / fps} width={width} height={height} />
        <span className="absolute left-1 top-0.5 flex max-w-full items-center gap-1 truncate text-[9px] text-text-dim">
          {item.credit ? (
            <span
              title={item.credit.copyrighted ? 'Copyrighted — a published video using it may be muted or claimed' : `${item.credit.license} — credit the artist`}
              className={clsx('shrink-0 rounded px-1 font-bold text-ink', item.credit.copyrighted ? 'bg-state-cancelled/80' : 'bg-state-completed/70')}
            >
              {item.credit.copyrighted ? '©' : item.credit.license}
            </span>
          ) : null}
          <span className="truncate">{item.label}</span>
        </span>
      </>
    );
  }
  const background = item.mediaKind === 'video' ? api.artifacts.filmstripUrl(item.assetId, 10) : api.artifacts.contentUrl(item.assetId);
  // A clip with sound shows its waveform under the pictures, as CapCut does.
  const sound = item.mediaKind === 'video' && item.volume > 0;
  const strip = Math.round(height * 0.38);
  return (
    <>
      <div className="absolute inset-x-0 top-0 opacity-70" style={{ bottom: sound ? strip : 0, backgroundImage: `url("${background}")`, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x' }} />
      {sound ? (
        <div className="absolute inset-x-0 bottom-0 bg-ink/60" style={{ height: strip }}>
          <WaveformView assetId={item.assetId} fromSeconds={item.sourceInFrames / fps} seconds={(item.durationInFrames * item.speed) / fps} width={width} height={strip} anchor="bottom" />
        </div>
      ) : null}
      <span className="absolute left-1 top-0.5 max-w-full truncate rounded bg-ink/70 px-1 text-[9px] text-text">{item.label ?? item.mediaKind}</span>
    </>
  );
}

function Label({ icon: Icon, text }: { icon: typeof Type; text: string }) {
  return (
    <div className="flex h-full items-center gap-1 px-1.5 text-[10px] text-text">
      <Icon className="h-3 w-3 shrink-0 text-text-dim" />
      <span className="truncate">{text}</span>
    </div>
  );
}

/**
 * A clip's loudness over the stretch it plays. Each bar is the loudest moment
 * in its slice (not one sample, which misses short hits), scaled to the
 * clip's own loudest so quiet recordings still read, and the loudest bars —
 * the hits a cut wants to land on — drawn in the accent.
 */
function WaveformView({ assetId, fromSeconds, seconds, width, height, anchor = 'center' }: { assetId: string; fromSeconds: number; seconds: number; width: number; height: number; anchor?: 'center' | 'bottom' }) {
  const { data } = useQuery({ queryKey: ['editor', 'waveform', assetId], queryFn: () => api.artifacts.waveform(assetId), staleTime: Infinity });
  const bars = useMemo(() => {
    if (!data?.peaks.length) return [];
    const count = Math.max(1, Math.floor(width / 3));
    const start = fromSeconds * data.perSecond;
    const span = seconds * data.perSecond;
    const raw = Array.from({ length: count }, (_, i) => {
      const a = Math.floor(start + (i / count) * span);
      const b = Math.max(a + 1, Math.floor(start + ((i + 1) / count) * span));
      let peak = 0;
      for (let j = a; j < b && j < data.peaks.length; j += 1) peak = Math.max(peak, data.peaks[j] ?? 0);
      return peak;
    });
    const loudest = Math.max(...raw, 0.001);
    return raw.map((p) => p / loudest);
  }, [data, fromSeconds, seconds, width]);
  if (!bars.length) return null;
  return (
    <svg className="pointer-events-none absolute inset-x-0 bottom-0" width={width} height={height} preserveAspectRatio="none">
      {bars.map((level, i) => {
        const h = Math.max(1, level * height * 0.92);
        const y = anchor === 'bottom' ? height - h : (height - h) / 2;
        const hit = level > 0.8;
        return <rect key={i} x={i * 3} y={y} width={2} height={h} className={hit ? 'fill-signal' : 'fill-trace-memory'} opacity={0.35 + level * 0.55} />;
      })}
    </svg>
  );
}
