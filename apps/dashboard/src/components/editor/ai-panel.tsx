'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Captions, ChevronDown, Clapperboard, Crop, FastForward, Loader2, Mic, Music, ScissorsLineDashed, Split, Waves, type LucideIcon } from 'lucide-react';
import {
  CAMERA_PRESETS,
  MEDIA_ANALYZE_TOOL_ID,
  isTerminalStatus,
  itemEnd,
  withCameraPreset,
  type JobDto,
  type MediaItem,
  type PendingItem,
  type Timeline,
  type ToolDto,
  type TrackKind,
} from '@homelab/shared';
import {
  addItem,
  applyKeepRanges,
  cutToBeats,
  extendFrameInput,
  ensureTrack,
  findItem,
  insertAfter,
  isFree,
  itemsOnTrack,
  makeId,
  nearestFreeFrom,
  reframeKeyframes,
  setMarkers,
  splitAtFrames,
  updateItem,
} from '@homelab/timeline';
import { api } from '@/lib/api';
import { SchemaForm, type FieldValues } from '@/components/schema-form';
import type { EditorApi } from './use-editor';
import type { PendingPlan } from './pending';
import { sampleFaces } from './reframe';
import { audibleItems, autoCaption } from './captions';

/**
 * The editor's AI tab (docs/editor.md). Every section starts collapsed — a
 * list of what can be done — and opens on a click. Every action is an ordinary Job:
 * generation lands as a pending item the timeline shows until the file
 * arrives; analysis answers times the pure ops in `@homelab/timeline` turn
 * into cuts, markers and captions. Tool choice and options come from each
 * tool's own schema — the same form the Tools page shows — so a new video or
 * music tool appears here the day it is registered.
 */
export function AiPanel({ editor, notify }: { editor: EditorApi; notify: (kind: 'success' | 'error' | 'info', message: string) => void }) {
  const selected = editor.selectedItems.length === 1 ? editor.selectedItems[0]! : null;
  const selectedMedia = selected?.type === 'media' ? selected : null;
  return (
    <div className="h-full overflow-y-auto">
      <ShotsSection editor={editor} notify={notify} />
      <GenerateSection editor={editor} notify={notify} />
      <ExtendSection editor={editor} clip={selectedMedia?.mediaKind === 'video' ? selectedMedia : null} notify={notify} />
      <MusicSection editor={editor} notify={notify} />
      <VoiceSection editor={editor} notify={notify} />
      <BeatsSection editor={editor} clip={selectedMedia} notify={notify} />
      <CaptionsSection editor={editor} clip={selectedMedia} notify={notify} />
      <SilenceSection editor={editor} clip={selectedMedia} notify={notify} />
      <ScenesSection editor={editor} clip={selectedMedia?.mediaKind === 'video' ? selectedMedia : null} notify={notify} />
      <ReframeSection editor={editor} clip={selectedMedia?.mediaKind === 'video' ? selectedMedia : null} notify={notify} />
    </div>
  );
}

type Notify = (kind: 'success' | 'error' | 'info', message: string) => void;

// ---- Placing pending work ----

export function addPending(editor: EditorApi, options: { trackKind: TrackKind; seconds: number; kind: PendingItem['kind']; label: string; jobId: string; plan: PendingPlan; after?: string; from?: number; trackName?: string }) {
  const fps = editor.timeline.fps;
  const duration = Math.max(1, Math.round(options.seconds * fps));
  const at = options.from ?? editor.playhead;
  editor.apply((t) => {
    const base: PendingItem = { id: makeId('p'), trackId: '', from: at, durationInFrames: duration, type: 'pending', kind: options.kind, label: options.label, jobIds: [options.jobId], plan: options.plan as unknown as Record<string, unknown> };
    if (options.after) return insertAfter(t, options.after, base);
    // The first track of the kind with room at the playhead; a new one when none has.
    const room = t.tracks.find((tr) => tr.kind === options.trackKind && !tr.locked && isFree(t, tr.id, at, duration));
    if (room) return addItem(t, { ...base, trackId: room.id });
    const ensured = ensureTrack(t, options.trackKind);
    return addItem(ensured.timeline, { ...base, trackId: ensured.trackId, from: nearestFreeFrom(ensured.timeline, ensured.trackId, at, duration) });
  });
}

/** Queues a job and waits for it, for the analysis actions whose answer the page applies itself. */
async function runJob(toolId: string, input: Record<string, unknown>, onProgress: (text: string) => void): Promise<JobDto> {
  let job = await api.jobs.create(toolId, input);
  while (!isTerminalStatus(job.status)) {
    await new Promise((r) => setTimeout(r, 1500));
    job = await api.jobs.get(job.id);
    onProgress(job.status === 'QUEUED' ? (job.blockedReason ?? 'Queued') : `${job.progressMessage ?? 'Working'} · ${job.progress}%`);
  }
  if (job.status !== 'COMPLETED') throw new Error(job.error ?? `The job was ${job.status.toLowerCase()}`);
  return job;
}

// ---- Shared pieces ----

function Section({ icon: Icon, title, hint, children, defaultOpen = false }: { icon: LucideIcon; title: string; hint?: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-line">
      <button type="button" title={hint} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-panel-raised/70">
        <Icon className="h-3.5 w-3.5 text-signal" />
        <span className="flex-1 text-[11px] text-text">{title}</span>
        <ChevronDown className={clsx('h-3 w-3 text-text-faint transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="space-y-2 px-3 pb-3">
          {hint ? <p className="text-[10px] leading-relaxed text-text-faint">{hint}</p> : null}
          {children}
        </div>
      ) : null}
    </section>
  );
}

function useTools(match: (tool: ToolDto) => boolean): ToolDto[] {
  const { data } = useQuery({ queryKey: ['tools'], queryFn: () => api.tools.list(), staleTime: 60_000 });
  return useMemo(() => (data ?? []).filter((t) => t.enabled && match(t)), [data, match]);
}

/** A tool dropdown over the matching tools and that tool's own generated form. */
export function ToolForm({ match, initialValues, omit, submitLabel, onRun, busy }: { match: (tool: ToolDto) => boolean; initialValues?: FieldValues; omit?: string[]; submitLabel: string; onRun: (tool: ToolDto, values: FieldValues) => void; busy?: boolean }) {
  const tools = useTools(match);
  const [toolId, setToolId] = useState<string | null>(null);
  const tool = tools.find((t) => t.id === toolId) ?? tools[0];
  if (!tool) return <p className="text-[10px] text-text-faint">No tool for this is enabled. Turn one on under Tools.</p>;
  return (
    <div className="space-y-2">
      <select value={tool.id} onChange={(e) => setToolId(e.target.value)} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-[11px] text-text">
        {tools.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
      {/* The tools' forms were made for the wide Tools page; in a narrow rail
          every label, hint and field has to wrap and shrink to fit. */}
      <div className="min-w-0 overflow-hidden rounded-2xl border border-line-bright/50 bg-ink/40 p-2 [overflow-wrap:anywhere] [&_.eyebrow]:text-[10px] [&_.eyebrow]:tracking-normal [&_input]:max-w-full [&_input]:min-w-0 [&_select]:max-w-full [&_select]:min-w-0 [&_textarea]:max-w-full [&_textarea]:min-w-0 [&_textarea]:text-xs">
        <SchemaForm key={`${tool.id}:${JSON.stringify(initialValues ?? {})}`} schema={tool.inputSchema} initialValues={initialValues} omit={omit} submitLabel={submitLabel} submitting={busy} onSubmit={(values) => onRun(tool, values)} />
      </div>
    </div>
  );
}

function Status({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p className="flex items-center gap-1.5 text-[10px] text-text-dim">
      <Loader2 className="h-3 w-3 animate-spin" /> {text}
    </p>
  );
}

function NeedsClip({ what }: { what: string }) {
  return <p className="text-[10px] text-text-faint">Select {what} on the timeline first.</p>;
}

export const isTextToVideo = (t: ToolDto) => /text-to-video$/.test(t.id) || t.id === 'kaggle.video';
const isImageToVideo = (t: ToolDto) => /image-to-video$/.test(t.id);
export const isMusic = (t: ToolDto) => t.id === 'apiwrapper.music' || t.id === 'kaggle.music';
export const isVoice = (t: ToolDto) => t.id.startsWith('tts.') || t.id === 'kaggle.audio';

// ---- Generation ----

/** Storyboard shots that have no job yet — placeholders an idea opened with. */
export function unstartedShots(editor: EditorApi): PendingItem[] {
  return editor.timeline.items.filter((i): i is PendingItem => i.type === 'pending' && i.kind === 'shot' && i.jobIds.length === 0 && !i.error);
}

/**
 * Starts the clip for storyboard shots: the chosen video tool's form, filled
 * once, with each shot's own prompt and camera move put in. The shot keeps
 * its place and length on the timeline until the clip lands.
 */
export function ShotGenerator({ editor, shots, notify, label }: { editor: EditorApi; shots: PendingItem[]; notify: Notify; label: string }) {
  const [busy, setBusy] = useState(false);
  if (shots.length === 0) return null;
  return (
    <ToolForm
      match={isTextToVideo}
      omit={['prompt']}
      submitLabel={label}
      busy={busy}
      onRun={async (tool, values) => {
        setBusy(true);
        try {
          for (const shot of shots) {
            const prompt = withCameraPreset(String(shot.plan['prompt'] ?? shot.label), typeof shot.plan['camera'] === 'string' ? shot.plan['camera'] : undefined);
            const job = await api.jobs.create(tool.id, { ...values, prompt });
            editor.apply((t) => updateItem(t, shot.id, { jobIds: [job.id], plan: { ...shot.plan, expect: 'video', toolId: tool.id, input: values } } as Partial<PendingItem>));
          }
          notify('info', `Generating ${shots.length} shot${shots.length === 1 ? '' : 's'}`);
        } catch (error) {
          notify('error', (error as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

function ShotsSection({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const shots = unstartedShots(editor);
  if (shots.length === 0) return null;
  return (
    <Section icon={Clapperboard} title={`Storyboard shots (${shots.length})`} hint="Each shot generates from its own prompt with the tool and account you pick here. Select one shot to generate it alone.">
      <ShotGenerator editor={editor} shots={shots} notify={notify} label={`Generate all ${shots.length}`} />
    </Section>
  );
}

function GenerateSection({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const [preset, setPreset] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Section icon={Clapperboard} title="Generate clip" hint="Text to video on your accounts. The clip lands at the playhead when the job finishes — you can keep editing.">
      <label className="grid grid-cols-[64px_1fr] items-center gap-2">
        <span className="text-[10px] text-text-dim">Camera</span>
        <select value={preset} onChange={(e) => setPreset(e.target.value)} className="rounded-xl border border-line-bright/50 bg-ink px-1 py-1 text-[11px] text-text">
          <option value="">As written</option>
          {CAMERA_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <ToolForm
        match={isTextToVideo}
        submitLabel="Generate"
        busy={busy}
        onRun={async (tool, values) => {
          setBusy(true);
          try {
            const input = typeof values['prompt'] === 'string' ? { ...values, prompt: withCameraPreset(values['prompt'] as string, preset || undefined) } : values;
            const job = await api.jobs.create(tool.id, input);
            const { prompt: _prompt, ...rest } = values;
            addPending(editor, {
              trackKind: 'video',
              seconds: 8,
              kind: 'generate',
              label: String(values['prompt'] ?? tool.name).slice(0, 80),
              jobId: job.id,
              plan: { expect: 'video', prompt: String(values['prompt'] ?? ''), camera: preset, toolId: tool.id, input: rest },
            });
            notify('info', 'Generating — the clip will appear on the timeline');
          } catch (error) {
            notify('error', (error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
    </Section>
  );
}

function ExtendSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  return (
    <Section icon={FastForward} title="Extend clip" hint="Takes the selected clip's last frame and animates what happens next, inserted straight after it.">
      {!clip ? (
        <NeedsClip what="a video clip" />
      ) : (
        <ToolForm
          match={isImageToVideo}
          omit={['image']}
          initialValues={{ prompt: 'Continue this exact shot seamlessly: same subject, same lighting, same camera style.' }}
          submitLabel="Extend"
          busy={busy}
          onRun={async (tool, values) => {
            setBusy(true);
            try {
              // lastFrame for a clip played to its end: a timestamp seek to its
              // final frame lands past the picture and writes nothing.
              const frame = await api.jobs.create('ffmpeg', { ...extendFrameInput(clip, editor.timeline.fps), files: [{ artifactId: clip.assetId }], format: 'jpg', filename: 'extend-frame' });
              addPending(editor, {
                trackKind: 'video',
                seconds: 8,
                kind: 'extend',
                label: `Extend ${clip.label ?? 'clip'}`,
                jobId: frame.id,
                after: clip.id,
                plan: { expect: 'video', next: { toolId: tool.id, input: values, field: 'image', fromKind: 'image' } },
              });
              notify('info', 'Extending — grabbing the last frame, then animating it');
            } catch (error) {
              notify('error', (error as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        />
      )}
    </Section>
  );
}

function MusicSection({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  return (
    <Section icon={Music} title="Make music" hint="A track on its own audio lane, at the playhead.">
      <ToolForm
        match={isMusic}
        submitLabel="Make music"
        busy={busy}
        onRun={async (tool, values) => {
          setBusy(true);
          try {
            const job = await api.jobs.create(tool.id, values);
            const seconds = Math.max(10, (itemsEnd(editor.timeline) - editor.playhead) / editor.timeline.fps);
            addPending(editor, { trackKind: 'audio', seconds, kind: 'music', label: String(values['prompt'] ?? 'Music').slice(0, 80), jobId: job.id, plan: { expect: 'audio' } });
          } catch (error) {
            notify('error', (error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
    </Section>
  );
}

function VoiceSection({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  return (
    <Section icon={Mic} title="Voiceover" hint="Text to speech, placed at the playhead.">
      <ToolForm
        match={isVoice}
        submitLabel="Speak"
        busy={busy}
        onRun={async (tool, values) => {
          setBusy(true);
          try {
            const job = await api.jobs.create(tool.id, values);
            const words = String(values['text'] ?? '').split(/\s+/).length;
            addPending(editor, { trackKind: 'audio', seconds: Math.max(2, words / 2.6), kind: 'voice', label: String(values['text'] ?? 'Voice').slice(0, 80), jobId: job.id, plan: { expect: 'audio' } });
          } catch (error) {
            notify('error', (error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
    </Section>
  );
}

function itemsEnd(t: Timeline): number {
  return t.items.reduce((end, i) => Math.max(end, itemEnd(i)), 0);
}

// ---- Analysis ----

/** Timeline frame of a moment `seconds` into the item's *source*. */
function sourceToTimeline(item: MediaItem, seconds: number, fps: number): number {
  return Math.round(item.from + (seconds * fps - item.sourceInFrames) / item.speed);
}

function BeatsSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const [bpm, setBpm] = useState<number | null>(null);
  const music = clip && clip.mediaKind !== 'image' ? clip : (editor.timeline.items.find((i) => i.type === 'media' && i.mediaKind === 'audio') as MediaItem | undefined) ?? null;
  const beatFrames = editor.timeline.markers.filter((m) => m.kind === 'beat').map((m) => m.frame);
  const detect = async () => {
    if (!music) return;
    try {
      setStatus('Queued');
      const job = await runJob(MEDIA_ANALYZE_TOOL_ID, { file: { artifactId: music.assetId }, operation: 'beats' }, setStatus);
      const out = job.output as { bpm?: number; beats?: number[] };
      const fps = editor.timeline.fps;
      const frames = (out.beats ?? []).map((s) => sourceToTimeline(music, s, fps)).filter((f) => f >= music.from && f <= itemEnd(music));
      editor.apply((t) => setMarkers(t, 'beat', frames));
      setBpm(out.bpm ?? null);
      notify('success', `${frames.length} beats at ${out.bpm ?? '?'} BPM`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };
  const syncCuts = () => {
    const track = editor.timeline.tracks.find((t) => t.kind === 'video');
    if (!track) return;
    const ids = editor.selectedItems.filter((i) => i.type === 'media' && i.mediaKind !== 'audio').map((i) => i.id);
    const targets = ids.length > 1 ? ids : itemsOnTrack(editor.timeline, track.id).filter((i) => i.type === 'media').map((i) => i.id);
    editor.apply((t) => cutToBeats(t, targets, beatFrames, Math.round(editor.timeline.fps / 3)));
  };
  return (
    <Section icon={Waves} title="Beats" hint="Marks the beat of the selected (or first) music track. Cuts then snap to it, and Beat sync lays your clips cut-on-the-beat.">
      {!music ? <NeedsClip what="a music track" /> : null}
      <div className="flex flex-wrap gap-1.5">
        <ActionButton disabled={!music || !!status} onClick={detect} label="Detect beats" />
        <ActionButton disabled={beatFrames.length === 0} onClick={syncCuts} label="Beat sync clips" />
        <ActionButton disabled={beatFrames.length === 0} onClick={() => editor.apply((t) => setMarkers(t, 'beat', []))} label="Clear" />
      </div>
      {bpm ? <p className="text-[10px] text-text-dim">{bpm} BPM · {beatFrames.length} markers</p> : null}
      <Status text={status} />
    </Section>
  );
}

function CaptionsSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const targets = clip && clip.mediaKind !== 'image' ? [clip] : audibleItems(editor);
  const run = async () => {
    try {
      const count = await autoCaption(editor, targets, { preset: 'karaoke', maxWords: 3, onStatus: setStatus });
      notify(count ? 'success' : 'info', count ? `${count} words captioned` : 'No speech found');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };
  return (
    <Section icon={Captions} title="Auto captions" hint="Transcribes the selected clip — or every clip with sound — on the lab and lays karaoke captions over it. More styles in the Text tab.">
      <ActionButton disabled={targets.length === 0 || !!status} onClick={run} label={clip ? 'Caption this clip' : 'Caption the whole video'} />
      <Status text={status} />
    </Section>
  );
}

function SilenceSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const [threshold, setThreshold] = useState(-35);
  const [minSilence, setMinSilence] = useState(0.5);
  const source = clip && clip.mediaKind !== 'image' ? clip : null;
  const run = async () => {
    if (!source) return;
    try {
      setStatus('Queued');
      const job = await runJob(MEDIA_ANALYZE_TOOL_ID, { file: { artifactId: source.assetId }, operation: 'silence', thresholdDb: threshold, minSilenceSeconds: minSilence }, setStatus);
      const out = job.output as { keep?: { start: number; end: number }[]; silences?: unknown[] };
      const keep = out.keep ?? [];
      if (!out.silences?.length) {
        notify('info', 'No silences long enough to cut');
        return;
      }
      let removed = 0;
      editor.apply((t) => {
        const result = applyKeepRanges(t, source.id, keep);
        removed = result.removedFrames;
        return result.timeline;
      });
      notify('success', `Cut ${out.silences.length} silences${removed ? ` (${(removed / editor.timeline.fps).toFixed(1)}s)` : ''} — undo to put them back`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };
  return (
    <Section icon={ScissorsLineDashed} title="Remove silences" hint="Cuts the pauses out of the selected clip and closes the gaps. Undo restores them.">
      {!source ? <NeedsClip what="a clip with sound" /> : null}
      <label className="grid grid-cols-[96px_1fr_40px] items-center gap-2">
        <span className="text-[10px] text-text-dim">Quieter than</span>
        <input type="range" min={-60} max={-15} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} />
        <span className="text-[10px] text-text-faint">{threshold} dB</span>
      </label>
      <label className="grid grid-cols-[96px_1fr_40px] items-center gap-2">
        <span className="text-[10px] text-text-dim">Longer than</span>
        <input type="range" min={0.2} max={3} step={0.1} value={minSilence} onChange={(e) => setMinSilence(Number(e.target.value))} />
        <span className="text-[10px] text-text-faint">{minSilence.toFixed(1)}s</span>
      </label>
      <ActionButton disabled={!source || !!status} onClick={run} label="Remove silences" />
      <Status text={status} />
    </Section>
  );
}

function ScenesSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const long = clip ? clip.durationInFrames / editor.timeline.fps >= 4 : false;
  const run = async () => {
    if (!clip) return;
    try {
      setStatus('Queued');
      // One retry on a dropped request — a click during a deploy restart
      // reached no API at all and read as this tool failing.
      const input = { file: { artifactId: clip.assetId }, operation: 'scenes' };
      const job = await runJob(MEDIA_ANALYZE_TOOL_ID, input, setStatus).catch(async (error: unknown) => {
        if (error instanceof TypeError) {
          await new Promise((r) => setTimeout(r, 3000));
          return runJob(MEDIA_ANALYZE_TOOL_ID, input, setStatus);
        }
        throw error;
      });
      const cuts = ((job.output as { cuts?: number[] }).cuts ?? []).map((s) => sourceToTimeline(clip, s, editor.timeline.fps));
      editor.apply((t) => setMarkers(splitAtFrames(t, clip.id, cuts), 'scene', cuts));
      notify(cuts.length ? 'success' : 'info', cuts.length ? `Split into ${cuts.length + 1} shots` : 'One continuous shot — nothing to split');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };
  return (
    <Section icon={Split} title="Split into shots" hint="For long footage with several shots in it — a vlog, a screen recording, a downloaded video: finds every cut and splits the clip there, so you can delete, reorder or trim single shots. A generated clip is one shot; there is nothing to split.">
      {!clip ? <NeedsClip what="a video clip" /> : !long ? <p className="text-[10px] text-text-faint">This clip is short — it is almost certainly one shot.</p> : null}
      <ActionButton disabled={!clip || !long || !!status} onClick={run} label="Split into shots" />
      <Status text={status} />
    </Section>
  );
}

function ReframeSection({ editor, clip, notify }: { editor: EditorApi; clip: MediaItem | null; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const run = async () => {
    if (!clip) return;
    try {
      setStatus('Loading the face detector');
      const fps = editor.timeline.fps;
      const { samples, width, height } = await sampleFaces(
        api.artifacts.contentUrl(clip.assetId),
        { sourceStart: clip.sourceInFrames / fps, seconds: clip.durationInFrames / fps, speed: clip.speed },
        (f) => setStatus(`Finding the face · ${Math.round(f * 100)}%`),
      );
      const { timeline } = editor;
      const path = samples.length ? reframeKeyframes(samples, { width, height }, { width: timeline.width, height: timeline.height }, fps) : null;
      const current = findItem(timeline, clip.id);
      if (!current || current.type !== 'media') return;
      const scale = path?.scale ?? Math.max(timeline.width / width, timeline.height / height) / Math.min(timeline.width / width, timeline.height / height);
      editor.apply((t) =>
        updateItem(t, clip.id, {
          transform: { ...current.transform, scale: Math.round(scale * 1000) / 1000, x: 0, y: 0 },
          keyframes: { ...current.keyframes, x: path?.x ?? [], y: path?.y ?? [] },
        } as Partial<MediaItem>),
      );
      notify('success', samples.length ? `Following the face through ${samples.length} frames` : 'No face found — centre-cropped instead');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };
  return (
    <Section icon={Crop} title="Auto reframe" hint="Fills the frame with the selected clip and pans to keep the face in shot — landscape footage into a 9:16 short. Runs in this browser.">
      {!clip ? <NeedsClip what="a video clip" /> : null}
      <ActionButton disabled={!clip || !!status} onClick={run} label="Reframe" />
      <Status text={status} />
    </Section>
  );
}

function ActionButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="rounded-full border border-signal-dim bg-signal/10 px-2.5 py-1 text-[11px] text-signal hover:bg-signal/20 disabled:cursor-not-allowed disabled:opacity-40">
      {label}
    </button>
  );
}

