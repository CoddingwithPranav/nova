'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import type { PlayerRef } from '@remotion/player';
import { ArrowLeft, Check, Clapperboard, CloudUpload, Download, FileText, FolderOpen, Loader2, Music, Redo2, SlidersHorizontal, Sparkles, TriangleAlert, Type, Undo2, X } from 'lucide-react';
import { TEXT_LOOKS, isTerminalStatus, textStyleSchema, type EditProject, type MediaItem, type MusicHit, type TextItem, type TextStyle } from '@homelab/shared';
import { addItem, deleteItems, duplicateItems, ensureTrack, isFree, makeId, nearestFreeFrom, splitAt, updateItem, validateTimeline } from '@homelab/timeline';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { useResizablePanel } from '@/components/ui/use-resizable-panel';
import { useToast } from '@/components/ui/toast';
import { useMediaQuery } from '@/lib/use-media-query';
import { useEditor, type EditorApi } from './use-editor';
import { TimelineView } from './timeline';
import { Preview } from './preview';
import { Inspector, LookTile } from './inspector';
import { MediaPanel } from './media-panel';
import { AiPanel } from './ai-panel';
import { TranscriptPanel } from './transcript-panel';
import { CaptionsCard } from './captions-card';
import { ScenesPanel } from './scenes-panel';
import { MusicPanel } from './music-panel';
import { EditorFontFaces } from './fonts';
import { usePendingJobs } from './pending';
import { mediaItemFor, placeItem, type DraggedArtifact } from './media';

type Tab = 'scenes' | 'media' | 'music' | 'text' | 'script' | 'ai';

/**
 * The editor (docs/editor.md), CapCut's layout: library on the left, the
 * picture in the middle, the inspector on the right, the timeline across the
 * bottom. The page owns keyboard shortcuts and the two ways a file arrives —
 * from the lab's library, or dropped from the desktop and uploaded first.
 */
export function EditorShell({ project }: { project: EditProject }) {
  const editor = useEditor(project);
  const toast = useToast();
  const playerRef = useRef<PlayerRef | null>(null);
  // A project made from an idea opens on its scenes; any other on the library.
  const wide = useMediaQuery('(min-width: 1024px)');
  const [sheet, setSheet] = useState<Tab | 'inspect' | null>(null);
  const [tab, setTab] = useState<Tab>(() => (project.ideaId || project.timeline.items.some((i) => i.type === 'pending' && i.kind === 'shot') ? 'scenes' : 'media'));
  const [zoom, setZoom] = useState(3);
  const [uploading, setUploading] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  // Every border between the editor's panes drags, and each size is remembered.
  const left = useResizablePanel({ storageKey: 'editor.left', direction: 'horizontal', edge: 'end', defaultSize: 280, minSize: 220, maxSize: () => Math.max(260, Math.round(window.innerWidth * 0.4)) });
  const right = useResizablePanel({ storageKey: 'editor.right', direction: 'horizontal', edge: 'start', defaultSize: 280, minSize: 220, maxSize: () => Math.max(260, Math.round(window.innerWidth * 0.4)) });
  const bottom = useResizablePanel({ storageKey: 'editor.timeline', direction: 'vertical', edge: 'start', defaultSize: 300, minSize: 140, maxSize: () => Math.max(200, Math.round(window.innerHeight * 0.7)) });

  const notify = useCallback((kind: 'success' | 'error' | 'info', message: string) => toast[kind](message), [toast]);
  usePendingJobs(editor, (m) => notify('error', m));

  // ---- Files arriving ----
  const placeArtifact = useCallback(
    async (artifact: DraggedArtifact, trackId: string | null, frame: number) => {
      const target = trackId ?? editor.timeline.tracks.find((t) => (artifact.kind === 'AUDIO' ? t.kind === 'audio' : t.kind === 'video'))?.id ?? '';
      const item = await mediaItemFor(artifact, editor.timeline, { trackId: target, from: frame });
      if (!item) {
        notify('error', `${artifact.filename} is not a picture, clip or sound`);
        return;
      }
      editor.apply((t) => placeItem(t, item));
      editor.setSelection([item.id]);
    },
    [editor, notify],
  );

  // ---- A song from the Music tab: imported into Files, then placed ----
  const [importing, setImporting] = useState<string | null>(null);
  const placeMusic = useCallback(
    async (hit: MusicHit, trackId: string | null, frame: number, length: 'full' | 'preview' = 'full') => {
      setImporting(`${hit.source}:${hit.id}`);
      try {
        const imported = await api.editor.music.import(hit.source, hit.id);
        const credit = {
          title: hit.title.slice(0, 300),
          artist: hit.artist.slice(0, 300),
          license: hit.license,
          copyrighted: hit.copyrighted,
          ...(hit.attribution ? { attribution: hit.attribution.slice(0, 1000) } : {}),
          ...(hit.link ? { link: hit.link } : {}),
        };
        // A copyrighted song is only ever its 30-second preview; a free one is cut to 30 s when asked.
        const cut = length === 'preview' && !hit.isPreview;
        await placeArtifact({ id: imported.artifactId, kind: 'AUDIO', filename: imported.filename, credit, ...(cut ? { maxSeconds: 30 } : {}) }, trackId, frame);
        notify(hit.copyrighted ? 'info' : 'success', hit.copyrighted ? `Added “${hit.title}” — a 30 s copyrighted preview: a published video may be muted or claimed` : `Added “${hit.title}”${length === 'preview' ? ' — the first 30 s (drag its end to lengthen)' : ''} (${hit.license})`);
      } catch (error) {
        notify('error', `${hit.title}: ${(error as Error).message}`);
      } finally {
        setImporting(null);
      }
    },
    [placeArtifact, notify],
  );

  const upload = useCallback(
    async (files: File[], trackId: string | null, frame: number) => {
      let at = frame;
      for (const [index, file] of files.entries()) {
        try {
          setUploading(`Uploading ${index + 1}/${files.length} · 0%`);
          const created = await api.artifacts.upload(file, (p) => setUploading(`Uploading ${index + 1}/${files.length} · ${p}%`));
          await placeArtifact({ id: created.id, kind: created.kind, filename: created.filename }, trackId, at);
          at += editor.timeline.fps * 3;
        } catch (error) {
          notify('error', `${file.name}: ${(error as Error).message}`);
        }
      }
      setUploading(null);
    },
    [placeArtifact, notify, editor.timeline.fps],
  );

  // ---- Keyboard ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      const mod = e.metaKey || e.ctrlKey;
      const fps = editor.timeline.fps;
      if (e.key === ' ') {
        e.preventDefault();
        playerRef.current?.toggle();
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) editor.redo();
        else editor.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        editor.redo();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        editor.setSelection(editor.timeline.items.map((i) => i.id));
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (!editor.selection.length) return;
        let copies: string[] = [];
        editor.apply((t) => {
          const r = duplicateItems(t, editor.selection);
          copies = r.copyIds;
          return r.timeline;
        });
        queueMicrotask(() => copies.length && editor.setSelection(copies));
      } else if (!mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        editor.apply((t) => splitAt(t, editor.playhead, editor.selection.length ? editor.selection : undefined));
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (!editor.selection.length || e.defaultPrevented) return;
        e.preventDefault();
        editor.apply((t) => deleteItems(t, editor.selection, { ripple: !e.altKey }));
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? fps : 1;
        editor.setPlayhead(Math.max(0, editor.playhead + (e.key === 'ArrowLeft' ? -step : step)));
      } else if (e.key === 'Escape') {
        editor.setSelection([]);
      } else if (e.key === 'Home') {
        editor.setPlayhead(0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);

  const addText = (preset: 'title' | 'subtitle' | 'lower', look?: Partial<TextStyle>) => {
    const fps = editor.timeline.fps;
    const duration = fps * 3;
    const style = { ...textStyleSchema.parse(preset === 'title' ? { size: 110, animation: 'pop' } : preset === 'subtitle' ? { size: 64, weight: 600, animation: 'fade', strokeWidth: 4 } : { size: 54, weight: 700, animation: 'slide-up', strokeWidth: 0, background: '#000000b3' }), ...look };
    const y = preset === 'title' ? -editor.timeline.height * 0.25 : preset === 'subtitle' ? editor.timeline.height * 0.25 : editor.timeline.height * 0.35;
    editor.apply((t) => {
      const room = t.tracks.find((tr) => tr.kind === 'text' && !tr.locked && isFree(t, tr.id, editor.playhead, duration));
      const ensured = room ? { timeline: t, trackId: room.id } : ensureTrack(t, 'text');
      const item: TextItem = {
        id: makeId('t'),
        trackId: ensured.trackId,
        from: nearestFreeFrom(ensured.timeline, ensured.trackId, editor.playhead, duration),
        durationInFrames: duration,
        type: 'text',
        text: preset === 'title' ? 'Your title' : preset === 'subtitle' ? 'Add a line here' : 'Name · what they do',
        style,
        transform: { x: 0, y: Math.round(y), scale: 1, rotation: 0, opacity: 1 },
        keyframes: {},
      };
      return addItem(ensured.timeline, item);
    });
  };

  const tabs = [
    ['scenes', 'Scenes', Clapperboard],
    ['media', 'Media', FolderOpen],
    ['music', 'Music', Music],
    ['text', 'Text', Type],
    ['script', 'Script', FileText],
    ['ai', 'AI', Sparkles],
  ] as const;

  const panel = (
    <>
            {tab === 'media' ? <MediaPanel uploading={uploading} onAdd={(a) => void placeArtifact(a, null, editor.playhead)} onUpload={(files) => void upload(files, null, editor.playhead)} /> : null}
            {tab === 'text' ? (
              <div className="h-full space-y-2 overflow-y-auto p-3">
                <CaptionsCard editor={editor} notify={notify} />
                <div className="text-[10px] uppercase tracking-wide text-text-faint">Add a title in a look</div>
                <div className="grid grid-cols-4 gap-1">
                  {TEXT_LOOKS.map((look) => (
                    <LookTile
                      key={look.id}
                      look={look}
                      onClick={() => {
                        // With a title selected, a look restyles it; otherwise it adds one.
                        const selected = editor.selectedItems.filter((i): i is TextItem => i.type === 'text');
                        if (selected.length) editor.apply((t) => selected.reduce((acc, i) => updateItem(acc, i.id, { style: { ...i.style, ...look.style } } as Partial<TextItem>), t));
                        else addText('title', look.style);
                      }}
                    />
                  ))}
                </div>
                <TextPreset label="Title" hint="Big, pops in" onClick={() => addText('title')} />
                <TextPreset label="Subtitle" hint="A line under the action" onClick={() => addText('subtitle')} />
                <TextPreset label="Lower third" hint="Boxed name tag" onClick={() => addText('lower')} />
                <p className="pt-2 text-[10px] leading-relaxed text-text-faint">Edit words, colour and animation in the inspector.</p>
              </div>
            ) : null}
            {tab === 'music' ? <MusicPanel editor={editor} notify={notify} importing={importing} onAddMusic={(hit, length) => void placeMusic(hit, null, editor.playhead, length)} onAddArtifact={(a) => void placeArtifact(a, null, editor.playhead)} /> : null}
            {tab === 'scenes' ? <ScenesPanel editor={editor} notify={notify} /> : null}
            {tab === 'script' ? <TranscriptPanel editor={editor} notify={notify} ideaId={project.ideaId} /> : null}
            {tab === 'ai' ? <AiPanel editor={editor} notify={notify} /> : null}
              </>
  );

  if (!wide) {
    // A phone's editor: the picture on top, the timeline under it, and every
    // panel — the inspector too — a sheet raised from the tool row, so the
    // preview is never squeezed between two 280 px columns.
    const sheetLabel = sheet === 'inspect' ? 'Edit' : tabs.find(([id]) => id === sheet)?.[1];
    return (
      <div className="relative flex h-full min-h-0 flex-col gap-2">
        <EditorFontFaces />
        <TopBar editor={editor} onExport={() => setExporting(true)} />
      {editor.save === 'conflict' ? (
        <div className="flex items-center gap-3 border-b border-state-cancelled/40 bg-state-cancelled/10 px-4 py-2 text-[11px] text-state-cancelled">
          <TriangleAlert className="h-3.5 w-3.5" /> This project was saved from somewhere else. Your edits here are not being saved.
          <Button size="sm" onClick={() => void editor.reload()}>
            Load the newer version
          </Button>
        </div>
      ) : null}
        <main className="min-h-[28dvh] min-w-0 flex-1 overflow-hidden rounded-[20px] border border-line-bright/30 bg-ink/70">
          <Preview editor={editor} playerRef={playerRef} />
        </main>
        <div className="panel h-[34dvh] min-h-[180px] shrink-0 overflow-hidden">
          <TimelineView
          editor={editor}
          zoom={zoom}
          onZoom={setZoom}
          onDropArtifact={(artifact, trackId, frame) => void placeArtifact(artifact, trackId, frame)}
          onDropFiles={(files, trackId, frame) => void upload(files, trackId, frame)}
          onDropMusic={(hit, trackId, frame) => void placeMusic(hit, trackId, frame)}
          />
        </div>
        <nav aria-label="Editor tools" className="panel flex shrink-0 overflow-x-auto">
          {tabs.map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setTab(id);
                setSheet((was) => (was === id ? null : id));
              }}
              aria-pressed={sheet === id}
              className={clsx('flex min-h-14 min-w-16 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-medium', sheet === id ? 'text-signal' : 'text-text-dim')}
            >
              <Icon className="size-5" strokeWidth={1.75} />
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setSheet((was) => (was === 'inspect' ? null : 'inspect'))}
            aria-pressed={sheet === 'inspect'}
            className={clsx('flex min-h-14 min-w-16 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-medium', sheet === 'inspect' ? 'text-signal' : 'text-text-dim')}
          >
            <SlidersHorizontal className="size-5" strokeWidth={1.75} />
            Edit
          </button>
        </nav>
        {sheet ? (
          <section
            role="dialog"
            aria-label={sheetLabel}
            className="absolute -inset-x-2 -bottom-2 z-40 flex h-[62dvh] flex-col rounded-t-[24px] border-t border-line-bright/50 bg-panel shadow-[0_-12px_40px_-12px_rgb(0_0_0/0.6)]"
          >
            <div className="flex shrink-0 items-center justify-between px-4 pb-1 pt-3">
              <span className="font-display text-[17px] font-semibold text-text">{sheetLabel}</span>
              <button type="button" onClick={() => setSheet(null)} aria-label="Close" className="glass flex size-10 items-center justify-center rounded-full text-text-dim hover:text-text">
                <X className="size-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1">{sheet === 'inspect' ? <Inspector editor={editor} /> : panel}</div>
          </section>
        ) : null}
        <ExportDialog editor={editor} open={exporting} onClose={() => setExporting(false)} />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <EditorFontFaces />
      <TopBar editor={editor} onExport={() => setExporting(true)} />
      {editor.save === 'conflict' ? (
        <div className="flex items-center gap-3 border-b border-state-cancelled/40 bg-state-cancelled/10 px-4 py-2 text-[11px] text-state-cancelled">
          <TriangleAlert className="h-3.5 w-3.5" /> This project was saved from somewhere else. Your edits here are not being saved.
          <Button size="sm" onClick={() => void editor.reload()}>
            Load the newer version
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <aside ref={left.panelRef as React.RefCallback<HTMLElement>} style={{ width: 'var(--panel-size, 280px)' }} className="panel flex min-h-0 shrink-0 flex-col overflow-hidden">
          <div className="flex border-b border-line-bright/30">
            {tabs.map(([id, label, Icon]) => (
              <button key={id} type="button" title={label} onClick={() => setTab(id)} className={clsx('flex flex-1 flex-col items-center justify-center gap-0.5 py-1.5 text-[9px]', tab === id ? 'border-b-2 border-signal text-signal' : 'text-text-dim hover:text-text')}>
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1">{panel}</div>
        </aside>
        <ResizeHandle panel={left} direction="horizontal" />
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden rounded-[20px] border border-line-bright/30 bg-ink/70">
          <Preview editor={editor} playerRef={playerRef} />
        </main>
        <ResizeHandle panel={right} direction="horizontal" />
        <aside ref={right.panelRef as React.RefCallback<HTMLElement>} style={{ width: 'var(--panel-size, 280px)' }} className="panel min-h-0 shrink-0 overflow-hidden">
          <Inspector editor={editor} />
        </aside>
      </div>
      <ResizeHandle panel={bottom} direction="vertical" className="-my-2" />
      <div ref={bottom.panelRef as React.RefCallback<HTMLElement>} style={{ height: 'var(--panel-size, 300px)' }} className="panel shrink-0 overflow-hidden">
        <TimelineView
          editor={editor}
          zoom={zoom}
          onZoom={setZoom}
          onDropArtifact={(artifact, trackId, frame) => void placeArtifact(artifact, trackId, frame)}
          onDropFiles={(files, trackId, frame) => void upload(files, trackId, frame)}
          onDropMusic={(hit, trackId, frame) => void placeMusic(hit, trackId, frame)}
        />
      </div>
      <ExportDialog editor={editor} open={exporting} onClose={() => setExporting(false)} />
    </div>
  );
}

function TextPreset({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="w-full rounded-xl border border-line-bright/50 bg-panel-raised p-3 text-left hover:border-signal-dim">
      <div className="font-display text-sm font-bold text-text">{label}</div>
      <div className="text-[10px] text-text-faint">{hint}</div>
    </button>
  );
}

function TopBar({ editor, onExport }: { editor: EditorApi; onExport: () => void }) {
  return (
    <div className="panel flex items-center gap-2 px-3 py-2">
      <Link href="/editor" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal" title="All projects">
        <ArrowLeft className="h-4 w-4" />
      </Link>
      <input value={editor.name} onChange={(e) => editor.setName(e.target.value)} className="w-64 min-w-0 max-w-[45vw] rounded-xl border border-transparent bg-transparent px-2 py-1 font-display text-sm font-bold text-text hover:border-line focus:border-signal-dim focus:outline-none" />
      <SaveBadge state={editor.save} />
      <div className="mx-2 h-4 w-px bg-line" />
      <button type="button" disabled={!editor.canUndo} onClick={editor.undo} title="Undo (⌘Z)" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal disabled:opacity-30">
        <Undo2 className="h-4 w-4" />
      </button>
      <button type="button" disabled={!editor.canRedo} onClick={editor.redo} title="Redo (⇧⌘Z)" className="grid size-7 shrink-0 place-items-center rounded-full text-text-dim hover:text-signal disabled:opacity-30">
        <Redo2 className="h-4 w-4" />
      </button>
      <div className="flex-1" />
      <Button variant="primary" icon={<Download className="h-3.5 w-3.5" />} onClick={onExport}>
        Export
      </Button>
    </div>
  );
}

function SaveBadge({ state }: { state: EditorApi['save'] }) {
  const label = { saved: 'Saved', saving: 'Saving…', dirty: 'Unsaved', conflict: 'Not saving', error: 'Save failed — retrying' }[state];
  const Icon = state === 'saved' ? Check : state === 'saving' ? Loader2 : state === 'dirty' ? CloudUpload : TriangleAlert;
  return (
    <span className={clsx('flex items-center gap-1 text-[10px]', state === 'saved' ? 'text-text-faint' : state === 'conflict' || state === 'error' ? 'text-state-cancelled' : 'text-text-dim')}>
      <Icon className={clsx('h-3 w-3', state === 'saving' && 'animate-spin')} /> {label}
    </span>
  );
}

function ExportDialog({ editor, open, onClose }: { editor: EditorApi; open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [quality, setQuality] = useState<'draft' | 'final'>('final');
  const [format, setFormat] = useState<'mp4' | 'webm'>('mp4');
  const [jobId, setJobId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const issues = validateTimeline(editor.timeline);
  const job = useQuery({
    queryKey: ['jobs', jobId],
    queryFn: () => api.jobs.get(jobId!),
    enabled: !!jobId,
    refetchInterval: (q) => (q.state.data && isTerminalStatus(q.state.data.status) ? false : 1500),
  });
  const output = job.data?.output as { artifactId?: string; engine?: string } | null | undefined;

  const start = async () => {
    setStarting(true);
    try {
      await editor.flush();
      const created = await api.editor.export(editor.projectId, { quality, format });
      setJobId(created.id);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Export" subtitle="Rendered by the lab as a Job — it keeps going if you close this.">
      <div className="space-y-4 p-4">
        {issues.length ? (
          <ul className="space-y-1 rounded-2xl border border-state-cancelled/30 bg-state-cancelled/5 p-2 text-[11px] text-state-cancelled">
            {issues.slice(0, 5).map((issue, i) => (
              <li key={i}>An item {issue.message}</li>
            ))}
          </ul>
        ) : null}
        <MusicCredits editor={editor} />
        <div className="grid grid-cols-2 gap-3">
          <Choice label="Quality" value={quality} options={[['final', 'Final'], ['draft', 'Fast draft']]} onChange={setQuality} />
          <Choice label="Format" value={format} options={[['mp4', 'MP4 · H.264'], ['webm', 'WebM · VP9']]} onChange={setFormat} />
        </div>
        {job.data ? (
          <div className="space-y-2">
            <div className="h-1.5 overflow-hidden rounded-full bg-line">
              <div className="h-full bg-signal transition-all" style={{ width: `${job.data.progress}%` }} />
            </div>
            <p className="text-[11px] text-text-dim">
              {job.data.status === 'COMPLETED' ? `Done${output?.engine ? ` · ${output.engine}` : ''}` : job.data.status === 'FAILED' ? job.data.error : (job.data.progressMessage ?? job.data.blockedReason ?? job.data.status.toLowerCase())}
            </p>
            {job.data.status === 'COMPLETED' && output?.artifactId ? (
              <div className="space-y-2">
                <video src={api.artifacts.contentUrl(output.artifactId)} controls className="max-h-64 w-full rounded-2xl border border-line-bright/50 bg-ink" />
                <div className="flex gap-2">
                  <a href={api.artifacts.contentUrl(output.artifactId, true)} className="rounded-lg border border-line-bright/50 px-3 py-1.5 text-xs text-text hover:text-signal">
                    Download
                  </a>
                  <Link href="/files" className="rounded-lg border border-line-bright/50 px-3 py-1.5 text-xs text-text hover:text-signal">
                    Open Files
                  </Link>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={starting || (!!job.data && !isTerminalStatus(job.data.status)) || issues.some((i) => i.message.includes('generating') || i.message.startsWith('failed'))} onClick={() => void start()}>
            {starting ? 'Starting…' : job.data ? 'Export again' : 'Export'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * The songs this video carries: copyrighted previews warned about, CC credits
 * listed ready to paste into the description (docs/editor.md, Music).
 */
function MusicCredits({ editor }: { editor: EditorApi }) {
  const toast = useToast();
  const songs = new Map<string, NonNullable<MediaItem['credit']>>();
  for (const item of editor.timeline.items) {
    if (item.type === 'media' && item.credit) songs.set(`${item.credit.artist}|${item.credit.title}`, item.credit);
  }
  const all = [...songs.values()];
  if (!all.length) return null;
  const claimed = all.filter((c) => c.copyrighted);
  const credits = all.filter((c) => !c.copyrighted && c.attribution).map((c) => `♪ ${c.attribution}`);
  return (
    <div className="space-y-2">
      {claimed.length ? (
        <div className="rounded-2xl border border-state-cancelled/40 bg-state-cancelled/10 p-2 text-[11px] text-state-cancelled">
          <b>Copyrighted music:</b> {claimed.map((c) => `“${c.title}” — ${c.artist}`).join(', ')}. YouTube, Instagram and TikTok may mute this video or claim it. Fine for a personal edit; to publish, use the platform's own music picker or a no-copyright track.
        </div>
      ) : null}
      {credits.length ? (
        <div className="space-y-1 rounded-2xl border border-line-bright/50 bg-panel-raised p-2">
          <div className="flex items-center justify-between text-[10px] text-text-faint">
            <span>Music credits — paste into the description</span>
            <button
              type="button"
              className="text-text-dim hover:text-signal"
              onClick={() => {
                void navigator.clipboard.writeText(credits.join('\n')).then(
                  () => toast.success('Credits copied'),
                  () => toast.error('Could not copy'),
                );
              }}
            >
              Copy
            </button>
          </div>
          <pre className="whitespace-pre-wrap font-code text-[10px] text-text-dim">{credits.join('\n')}</pre>
        </div>
      ) : null}
    </div>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <label className="space-y-1">
      <span className="eyebrow">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text">
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}
