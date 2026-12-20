'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, Loader2, Mic, Play, RefreshCw, RotateCcw, TriangleAlert, Wand2 } from 'lucide-react';
import { CAMERA_PRESETS, isTerminalStatus, withCameraPreset, type MediaItem, type PendingItem, type TimelineItem, type ToolDto } from '@homelab/shared';
import { itemsOnTrack, regenerateItem, restorePrevious, updateItem } from '@homelab/timeline';
import { api } from '@/lib/api';
import type { FieldValues } from '@/components/schema-form';
import type { EditorApi } from './use-editor';
import { ToolForm, addPending, isTextToVideo, isVoice } from './ai-panel';
import { retryPending } from './pending';

type Notify = (kind: 'success' | 'error' | 'info', message: string) => void;
export type Choice = { tool: ToolDto; values: FieldValues };

/** A scene's recipe, whether it is still a placeholder or already a clip. */
function recipe(item: TimelineItem): { prompt: string; camera: string; voice: string; scene?: number } | null {
  if (item.type === 'pending') {
    const p = item.plan;
    return { prompt: String(p['prompt'] ?? ''), camera: String(p['camera'] ?? ''), voice: String(p['voice'] ?? ''), ...(typeof p['scene'] === 'number' ? { scene: p['scene'] } : {}) };
  }
  if (item.type === 'media' && item.mediaKind !== 'audio') {
    const o = item.origin;
    return { prompt: o?.prompt ?? '', camera: o?.camera ?? '', voice: o?.voice ?? '', ...(o?.scene !== undefined ? { scene: o.scene } : {}) };
  }
  return null;
}

/**
 * The video, scene by scene (docs/editor.md, "Make a video"): the main
 * track's shots in order, each with its prompt and camera move. Pick the
 * video tool once; then generate the next scene, or all of them, and
 * regenerate any one — with the prompt as it is now — until it is right. A
 * regeneration that fails can put the old clip back. Voice lines from the
 * storyboard become voiceover on their scene.
 */
export function ScenesPanel({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const [video, setVideo] = useState<Choice | null>(null);
  const [voice, setVoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const main = editor.timeline.tracks.find((t) => t.kind === 'video');
  const scenes = main ? itemsOnTrack(editor.timeline, main.id).filter((i) => recipe(i) !== null) : [];
  const unstarted = scenes.filter((s): s is PendingItem => s.type === 'pending' && s.jobIds.length === 0 && !s.error);
  const done = scenes.filter((s) => s.type === 'media').length;
  const voiced = new Set(editor.timeline.items.filter((i) => i.type === 'media' && i.mediaKind === 'audio' && i.origin?.scene !== undefined).map((i) => (i as MediaItem).origin!.scene));
  const voiceLines = scenes.filter((s) => {
    const r = recipe(s)!;
    return s.type === 'media' && r.voice.trim() && !voiced.has(r.scene);
  });

  const start = async (scene: TimelineItem) => {
    const r = recipe(scene);
    const settings = video ?? (scene.type === 'media' && scene.origin?.toolId ? { tool: { id: scene.origin.toolId } as ToolDto, values: scene.origin.input ?? {} } : null);
    if (!r || !settings) {
      notify('info', 'Pick the video tool and its settings first');
      return;
    }
    const prompt = withCameraPreset(r.prompt, r.camera || undefined);
    const job = await api.jobs.create(settings.tool.id, { ...settings.values, prompt });
    const plan = { expect: 'video', prompt: r.prompt, camera: r.camera, voice: r.voice, ...(r.scene !== undefined ? { scene: r.scene } : {}), toolId: settings.tool.id, input: settings.values };
    if (scene.type === 'media') editor.apply((t) => regenerateItem(t, scene.id, job.id, plan));
    else editor.apply((t) => updateItem(t, scene.id, { jobIds: [job.id], error: undefined, plan } as Partial<PendingItem>));
  };

  const run = async (targets: TimelineItem[]) => {
    setBusy(true);
    try {
      for (const scene of targets) await start(scene);
      if (targets.length) notify('info', targets.length === 1 ? 'Generating the scene' : `Generating ${targets.length} scenes`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const speak = async () => {
    if (!voice) return;
    setBusy(true);
    try {
      for (const scene of voiceLines) {
        const r = recipe(scene)!;
        const job = await api.jobs.create(voice.tool.id, { ...voice.values, text: r.voice });
        addPending(editor, {
          trackKind: 'audio',
          seconds: Math.max(1.5, r.voice.split(/\s+/).length / 2.6),
          kind: 'voice',
          label: `Scene ${(r.scene ?? 0) + 1} voice`,
          jobId: job.id,
          from: scene.from,
          plan: { expect: 'audio', prompt: r.voice, ...(r.scene !== undefined ? { scene: r.scene } : {}), toolId: voice.tool.id, input: voice.values },
        });
      }
      notify('info', `Voicing ${voiceLines.length} scene${voiceLines.length === 1 ? '' : 's'}`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (scenes.length === 0) {
    return <p className="p-3 text-[11px] leading-relaxed text-text-faint">No scenes yet. Open an idea from the Ideas page with <b>Make a video</b>, or generate clips from the AI tab — each becomes a scene here you can regenerate.</p>;
  }

  // One scroll for the whole panel: the tool form at the top can be taller
  // than the rail, and a list scrolling under a fixed header then never shows.
  return (
    <div className="h-full overflow-y-auto">
      <div className="space-y-2 border-b border-line p-3">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-text">
            {done} of {scenes.length} scenes made
          </span>
          <div className="h-1.5 w-24 overflow-hidden rounded-full bg-line">
            <div className="h-full bg-signal" style={{ width: `${(done / scenes.length) * 100}%` }} />
          </div>
        </div>
        <ChoiceBox title="Video tool" choice={video} onChoose={setVideo} match={isTextToVideo} omit={['prompt']} />
        <div className="flex gap-1.5">
          <button type="button" disabled={busy || !video || unstarted.length === 0} onClick={() => void run(unstarted.slice(0, 1))} className="flex flex-1 items-center justify-center gap-1 rounded-full bg-signal px-2 py-1.5 text-[11px] font-medium text-ink disabled:opacity-40">
            <Play className="h-3 w-3" /> Next scene
          </button>
          <button type="button" disabled={busy || !video || unstarted.length < 2} onClick={() => void run(unstarted)} className="rounded-full border border-signal-dim px-2 py-1.5 text-[11px] text-signal disabled:opacity-40">
            All {unstarted.length || ''}
          </button>
        </div>
        {voiceLines.length ? (
          <>
            <ChoiceBox title="Voice" choice={voice} onChoose={setVoice} match={isVoice} omit={['text']} />
            <button type="button" disabled={busy || !voice} onClick={() => void speak()} className="flex w-full items-center justify-center gap-1 rounded-xl border border-line-bright/50 px-2 py-1.5 text-[11px] text-text hover:text-signal disabled:opacity-40">
              <Mic className="h-3 w-3" /> Voice {voiceLines.length} scene line{voiceLines.length === 1 ? '' : 's'}
            </button>
          </>
        ) : null}
      </div>
      <ol className="space-y-2 p-3">
        {scenes.map((scene, index) => (
          <SceneRow key={scene.id} index={index} scene={scene} editor={editor} busy={busy} onGenerate={() => void run([scene])} />
        ))}
      </ol>
    </div>
  );
}

/** A tool picked once for every scene: the tool's own form, minus the field each scene fills. */
export function ChoiceBox({ title, choice, onChoose, match, omit, initialValues }: { title: string; choice: Choice | null; onChoose: (c: Choice) => void; match: (t: ToolDto) => boolean; omit: string[]; initialValues?: FieldValues }) {
  const [open, setOpen] = useState(!choice);
  if (choice && !open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="flex w-full items-center gap-1.5 rounded-xl border border-line-bright/50 px-2 py-1 text-left text-[10px] text-text-dim hover:text-text">
        <Check className="h-3 w-3 text-state-completed" /> {title}: {choice.tool.name} <span className="ml-auto text-text-faint">change</span>
      </button>
    );
  }
  return (
    <div className="space-y-1">
      <div className="text-[10px] uppercase tracking-wide text-text-faint">{title}</div>
      <ToolForm
        match={match}
        omit={omit}
        {...(initialValues ? { initialValues } : {})}
        submitLabel="Use these settings"
        onRun={(tool, values) => {
          onChoose({ tool, values });
          setOpen(false);
        }}
      />
    </div>
  );
}

function SceneRow({ index, scene, editor, busy, onGenerate }: { index: number; scene: TimelineItem; editor: EditorApi; busy: boolean; onGenerate: () => void }) {
  const queryClient = useQueryClient();
  const r = recipe(scene)!;
  const fps = editor.timeline.fps;
  const pending = scene.type === 'pending' ? scene : null;
  const running = pending && pending.jobIds.length > 0 && !pending.error;
  const lastJob = pending?.jobIds[pending.jobIds.length - 1];
  const job = useQuery({ queryKey: ['jobs', lastJob], queryFn: () => api.jobs.get(lastJob!), enabled: !!running && !!lastJob, refetchInterval: (q) => (q.state.data && isTerminalStatus(q.state.data.status) ? false : 2500) });
  const selected = editor.selection.includes(scene.id);
  const previous = pending?.plan['previous'] as MediaItem | undefined;

  const setRecipe = (patch: { prompt?: string; camera?: string }) => {
    if (scene.type === 'pending') editor.apply((t) => updateItem(t, scene.id, { plan: { ...scene.plan, ...patch } } as Partial<PendingItem>), `scene:${scene.id}`);
    else if (scene.type === 'media') editor.apply((t) => updateItem(t, scene.id, { origin: { ...(scene.origin ?? { prompt: '' }), ...patch } } as Partial<MediaItem>), `scene:${scene.id}`);
  };
  const retry = async () => {
    if (!lastJob || !pending) return onGenerate();
    await retryPending(editor, pending, (jobId) => queryClient.invalidateQueries({ queryKey: ['jobs', jobId] }));
  };

  return (
    <li
      className={clsx('space-y-1.5 rounded-2xl border p-2', selected ? 'border-signal' : 'border-line', pending?.error ? 'bg-state-failed/5' : 'bg-panel-raised')}
      onClick={() => {
        editor.setSelection([scene.id]);
        editor.setPlayhead(scene.from);
      }}
    >
      <div className="flex items-center gap-2">
        {scene.type === 'media' ? (
          <img src={api.artifacts.posterUrl(scene.assetId)} alt="" className="h-10 w-7 shrink-0 rounded-2xl bg-ink object-cover" />
        ) : (
          <div className="flex h-10 w-7 shrink-0 items-center justify-center rounded-2xl bg-ink">
            {running ? <Loader2 className="h-3 w-3 animate-spin text-signal" /> : pending?.error ? <TriangleAlert className="h-3 w-3 text-state-failed" /> : <span className="text-[10px] text-text-faint">{index + 1}</span>}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-[10px] uppercase tracking-wide text-text-faint">
            Scene {index + 1} · {(scene.durationInFrames / fps).toFixed(1)}s
          </div>
          <div className="truncate text-[10px] text-text-dim">
            {running ? (job.data ? (job.data.status === 'QUEUED' ? (job.data.blockedReason ?? 'Queued') : `${job.data.progressMessage ?? 'Generating'} · ${job.data.progress}%`) : 'Generating…') : pending?.error ? pending.error : scene.type === 'media' ? 'Made — regenerate until it is right' : 'Not made yet'}
          </div>
        </div>
      </div>
      <textarea
        value={r.prompt}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => setRecipe({ prompt: e.target.value })}
        rows={2}
        disabled={!!running}
        className="w-full resize-y rounded-xl border border-line-bright/50 bg-ink p-1.5 text-[10px] text-text outline-none focus:border-signal-dim disabled:opacity-60"
      />
      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
        <select value={r.camera} disabled={!!running} onChange={(e) => setRecipe({ camera: e.target.value })} className="min-w-0 flex-1 rounded-xl border border-line-bright/50 bg-ink px-1 py-0.5 text-[10px] text-text">
          <option value="">Camera: as written</option>
          {CAMERA_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        {pending?.error ? (
          <>
            <SmallButton icon={RefreshCw} label="Try again" onClick={() => void retry()} />
            {previous ? <SmallButton icon={RotateCcw} label="Keep old" onClick={() => editor.apply((t) => restorePrevious(t, scene.id))} /> : null}
          </>
        ) : running ? null : (
          <SmallButton icon={Wand2} label={scene.type === 'media' ? 'Regenerate' : 'Generate'} disabled={busy} onClick={onGenerate} />
        )}
      </div>
      {r.voice ? <p className="flex items-start gap-1 text-[10px] italic text-text-faint"><Mic className="mt-0.5 h-2.5 w-2.5 shrink-0" />{r.voice}</p> : null}
    </li>
  );
}

function SmallButton({ icon: Icon, label, onClick, disabled }: { icon: typeof Wand2; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="flex shrink-0 items-center gap-1 rounded-full border border-signal-dim bg-signal/10 px-1.5 py-0.5 text-[10px] text-signal hover:bg-signal/20 disabled:opacity-40">
      <Icon className="h-3 w-3" /> {label}
    </button>
  );
}
