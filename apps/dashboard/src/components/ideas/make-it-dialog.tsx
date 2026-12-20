'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Captions, Clapperboard, Loader2, Mic, Music } from 'lucide-react';
import { CAPTION_DESIGNS, CAPTION_PRESETS, withCameraPreset, type CaptionItem, type ContentIdea, type PendingItem, type ToolDto } from '@homelab/shared';
import { buildIdeaProject, updateItem } from '@homelab/timeline';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { isMusic, isTextToVideo, isVoice } from '@/components/editor/ai-panel';
import { ChoiceBox, type Choice } from '@/components/editor/scenes-panel';
import { ensureStoryboard } from './make-video';

const REMEMBER_KEY = 'homelab.makeit';

interface Remembered {
  video?: { toolId: string; values: Record<string, unknown> };
  voice?: { toolId: string; values: Record<string, unknown> };
  music?: { toolId: string; values: Record<string, unknown> };
  voiceOn?: boolean;
  musicOn?: boolean;
  caption?: CaptionItem['preset'] | 'none';
}

function remembered(): Remembered {
  try {
    return JSON.parse(window.localStorage.getItem(REMEMBER_KEY) ?? '{}') as Remembered;
  } catch {
    return {};
  }
}

function remember(value: Remembered): void {
  try {
    window.localStorage.setItem(REMEMBER_KEY, JSON.stringify(value));
  } catch {
    // Remembering is a convenience; the choices still apply now.
  }
}

/**
 * "Make it in the editor" (docs/ideas-studio.md): an idea becomes an editable
 * project whose scenes, voice lines and music are each their own clip —
 * generated at once, landing on their tracks as their jobs finish, and every
 * one regenerable afterwards. Nothing is merged; Export is what renders a
 * finished video.
 */
export function MakeItDialog({ idea, open, onClose, fresh }: { idea: ContentIdea; open: boolean; onClose: () => void; fresh: boolean }) {
  const toast = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => api.tools.list(), staleTime: 60_000, enabled: open });
  const projects = useQuery({ queryKey: ['editor', 'projects'], queryFn: () => api.editor.list(), enabled: open });
  const existing = fresh ? null : (projects.data ?? []).find((p) => p.ideaId === idea.id) ?? null;

  const [video, setVideo] = useState<Choice | null>(null);
  const [voice, setVoice] = useState<Choice | null>(null);
  const [music, setMusic] = useState<Choice | null>(null);
  const [voiceOn, setVoiceOn] = useState(true);
  const [musicOn, setMusicOn] = useState(true);
  const [caption, setCaption] = useState<CaptionItem['preset'] | 'none'>('karaoke');
  const [busy, setBusy] = useState<string | null>(null);
  const hasVoiceLines = !idea.storyboard || idea.storyboard.shots.some((s) => s.voice.trim());

  // Last time's choices, once the tool list is here to turn ids into tools.
  useEffect(() => {
    if (!open || !tools.data) return;
    const r = remembered();
    const byId = (id?: string): ToolDto | undefined => tools.data!.find((t) => t.id === id && t.enabled);
    const restore = (saved: Remembered['video']): Choice | null => {
      const tool = byId(saved?.toolId);
      return tool && saved ? { tool, values: saved.values } : null;
    };
    setVideo((v) => v ?? restore(r.video));
    setVoice((v) => v ?? restore(r.voice));
    setMusic((v) => v ?? restore(r.music));
    if (r.voiceOn !== undefined) setVoiceOn(r.voiceOn);
    if (r.musicOn !== undefined) setMusicOn(r.musicOn);
    if (r.caption) setCaption(r.caption);
  }, [open, tools.data]);

  const musicPrompt = useMemo(() => `An original instrumental bed for a short video about "${idea.title}"${idea.emotion ? `, ${idea.emotion} mood` : ''}. No vocals.`, [idea]);
  const ready = !!video && (!voiceOn || !hasVoiceLines || !!voice) && (!musicOn || !!music);

  const make = async () => {
    if (!video) return;
    remember({
      video: { toolId: video.tool.id, values: video.values },
      ...(voice ? { voice: { toolId: voice.tool.id, values: voice.values } } : {}),
      ...(music ? { music: { toolId: music.tool.id, values: music.values } } : {}),
      voiceOn,
      musicOn,
      caption,
    });
    try {
      const storyboard = await ensureStoryboard(idea, setBusy);
      setBusy('Laying out the project…');
      const built = buildIdeaProject(storyboard, { voice: voiceOn && !!voice, music: musicOn && !!music, musicPrompt: String(music?.values['prompt'] ?? musicPrompt) });
      let timeline = built.timeline;
      // Every part is its own job, queued now; each lands as its own clip.
      setBusy(`Queueing ${built.scenes.length} scenes…`);
      for (const scene of built.scenes) {
        const job = await api.jobs.create(video.tool.id, { ...video.values, prompt: withCameraPreset(scene.prompt, scene.camera || undefined) });
        const item = timeline.items.find((i) => i.id === scene.itemId) as PendingItem;
        timeline = updateItem(timeline, scene.itemId, { jobIds: [job.id], plan: { ...item.plan, toolId: video.tool.id, input: video.values } } as Partial<PendingItem>);
      }
      if (voice) {
        for (const line of built.voices) {
          setBusy(`Queueing voice ${line.scene + 1}…`);
          const job = await api.jobs.create(voice.tool.id, { ...voice.values, text: line.text });
          const item = timeline.items.find((i) => i.id === line.itemId) as PendingItem;
          timeline = updateItem(timeline, line.itemId, { jobIds: [job.id], plan: { ...item.plan, toolId: voice.tool.id, input: voice.values, ...(caption !== 'none' ? { caption } : {}) } } as Partial<PendingItem>);
        }
      }
      if (music && built.music) {
        setBusy('Queueing the music…');
        const job = await api.jobs.create(music.tool.id, { ...music.values, prompt: built.music.prompt });
        const item = timeline.items.find((i) => i.id === built.music!.itemId) as PendingItem;
        timeline = updateItem(timeline, built.music.itemId, { jobIds: [job.id], plan: { ...item.plan, toolId: music.tool.id } } as Partial<PendingItem>);
      }
      setBusy('Opening the editor…');
      const project = await api.editor.create({ name: idea.title.slice(0, 120), aspect: storyboard.aspect, ideaId: idea.id, timeline });
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      void queryClient.invalidateQueries({ queryKey: ['editor', 'projects'] });
      toast.info('Generating every scene — each lands on the timeline as it finishes');
      router.push(`/editor/${project.id}`);
    } catch (error) {
      toast.error((error as Error).message);
      setBusy(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} size="lg" title="Make it in the editor" subtitle={idea.title}>
      <div className="max-h-[70vh] space-y-3 overflow-y-auto p-4">
        {existing ? (
          <div className="flex items-center gap-2 rounded-2xl border border-signal-dim bg-signal/5 p-2 text-xs text-text">
            You already started this video.
            <Button size="sm" variant="primary" className="ml-auto" onClick={() => router.push(`/editor/${existing.id}`)}>
              Open it
            </Button>
          </div>
        ) : null}
        <p className="text-xs text-text-dim">
          Every scene, voice line and the music are generated as <b>separate clips</b> on their own tracks — trim, move or regenerate any of them afterwards. Nothing is merged until you Export.
        </p>

        <Part icon={Clapperboard} title="Scenes" on hint={idea.storyboard ? `${idea.storyboard.shots.length} scenes planned` : 'The scenes are planned first'}>
          <ChoiceBox title="Video tool" choice={video} onChoose={setVideo} match={isTextToVideo} omit={['prompt']} />
        </Part>

        {hasVoiceLines ? (
          <Part icon={Mic} title="Voiceover" on={voiceOn} onToggle={setVoiceOn} hint="Each scene's voice line, on a Voice track">
            <ChoiceBox title="Voice" choice={voice} onChoose={setVoice} match={isVoice} omit={['text']} />
          </Part>
        ) : null}

        <Part icon={Music} title="Music" on={musicOn} onToggle={setMusicOn} hint="One original track under the whole video, on a Music track">
          <ChoiceBox title="Music tool" choice={music} onChoose={setMusic} match={isMusic} omit={[]} initialValues={{ prompt: musicPrompt }} />
        </Part>

        <Part icon={Captions} title="Captions" on={caption !== 'none'} onToggle={(v) => setCaption(v ? 'karaoke' : 'none')} hint="Word by word, from the voice lines as they land">
          <div className="grid grid-cols-4 gap-1">
            {CAPTION_PRESETS.map((p) => (
              <button key={p} type="button" onClick={() => setCaption(p)} className={clsx('rounded-full border py-1 text-[10px]', caption === p ? 'border-signal bg-signal/10 text-signal' : 'border-line-bright/50 text-text-dim hover:text-text')}>
                {CAPTION_DESIGNS[p].label}
              </button>
            ))}
          </div>
        </Part>
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line p-3">
        {busy ? (
          <span className="mr-auto flex items-center gap-1.5 text-[11px] text-text-dim">
            <Loader2 className="h-3 w-3 animate-spin" /> {busy}
          </span>
        ) : !ready ? (
          <span className="mr-auto text-[10px] text-text-faint">Pick the tool for each part you want, or switch the part off.</span>
        ) : null}
        <Button onClick={onClose} disabled={!!busy}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!ready || !!busy} onClick={() => void make()}>
          Make it
        </Button>
      </div>
    </Modal>
  );
}

function Part({ icon: Icon, title, hint, on, onToggle, children }: { icon: typeof Mic; title: string; hint: string; on: boolean; onToggle?: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <section className={clsx('space-y-2 rounded-2xl border p-3', on ? 'border-line' : 'border-line opacity-60')}>
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-signal" />
        <span className="font-display text-sm font-bold text-text">{title}</span>
        <span className="text-[11px] text-text-faint">{hint}</span>
        {onToggle ? (
          <label className="ml-auto flex items-center gap-1 text-[11px] text-text-dim">
            <input type="checkbox" checked={on} onChange={(e) => onToggle(e.target.checked)} className="accent-signal" /> Include
          </label>
        ) : null}
      </div>
      {on ? children : null}
    </section>
  );
}
