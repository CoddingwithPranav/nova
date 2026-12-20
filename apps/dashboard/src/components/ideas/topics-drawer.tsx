'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Package, Plus, RefreshCw, Star, Trash2 } from 'lucide-react';
import {
  PARTICLE_PRESET_HINTS,
  PARTICLE_PRESETS,
  TOPIC_CADENCES,
  TOPIC_FORMATS,
  TOPIC_SCENE_SECONDS,
  TOPIC_SCENES,
  TOPIC_VIDEO_MODEL,
  ideasSettingsSchema,
  type IdeaNiche,
  type ParticlePreset,
  type IdeasSettings,
  type IdeaTopicsView,
  type TopicCadence,
  type TopicFormat,
  type TopicOriginality,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';
import { NewIdeaDialog } from './new-idea-dialog';

const FIELD = 'mt-1 w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none';
const CADENCE_LABEL: Record<TopicCadence, string> = { daily: 'Every day', 'every-3-days': 'Every 3 days', weekly: 'Every week', manual: 'Only when I ask' };
const FORMAT_LABEL: Record<TopicFormat, string> = {
  story: 'Story — four beats, each scene carrying on from the last',
  showcase: 'Showcase — four different variations, cut together',
  set: 'Set — four variations on one fixed set (same jar, same plate)',
};

/** A key from a label: `AI tools news` → `ai-tools-news`, made unique against the rest. */
function keyFor(label: string, taken: ReadonlySet<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'topic';
  let key = base;
  for (let n = 2; taken.has(key); n += 1) key = `${base}-${n}`;
  return key;
}

/**
 * The research topics (docs/ideas-studio.md), edited where their ideas are
 * read. Any subject — not a channel — each on its own cadence and hour.
 * Deleting a topic asks whether its ideas go too: kept, they stay under
 * Archived so a dismissed title never comes back; deleted, they are gone at
 * once (`deleteTopic`) and research may suggest those titles again.
 */
export function TopicsDrawer({ open, onClose, view, onResearch }: { open: boolean; onClose: () => void; view: IdeaTopicsView | undefined; onResearch: (key: string) => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<IdeasSettings | null>(null);
  // "Add example idea": the topic whose example is being written.
  const [exampleFor, setExampleFor] = useState<string | null>(null);
  // The channels a topic can post to automatically: Settings → Gateway → Channels makes these.
  const credentials = useQuery({ queryKey: ['credentials'], queryFn: () => api.credentials.list(), enabled: open });
  const youtubeChannels = (credentials.data ?? []).filter((row) => row.type === 'youtube-studio');
  const facebookPages = (credentials.data ?? []).filter((row) => row.type === 'facebook-studio');

  // Loaded once per opening. The topics query refreshes every minute (and on
  // every research), and copying it in again wiped a topic mid-typing.
  const loaded = useRef(false);
  useEffect(() => {
    if (!open) {
      loaded.current = false;
      return;
    }
    if (view && !loaded.current) {
      loaded.current = true;
      setDraft(view.section);
    }
  }, [open, view]);

  const save = useMutation({
    mutationFn: (section: IdeasSettings) => api.ideas.saveTopics(section),
    onSuccess: (next) => {
      queryClient.setQueryData(['ideas', 'topics'], next);
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      toast.success('Topics saved');
      onClose();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  if (!draft) return null;
  const set = (patch: Partial<IdeasSettings>) => setDraft({ ...draft, ...patch });
  const setTopic = (index: number, patch: Partial<IdeaNiche>) => set({ niches: draft.niches.map((t, i) => (i === index ? { ...t, ...patch } : t)) });
  const move = (index: number, by: -1 | 1) => {
    const next = [...draft.niches];
    const [t] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + by)), 0, t!);
    set({ niches: next });
  };
  const add = () => {
    const taken = new Set(draft.niches.map((t) => t.key));
    set({ niches: [...draft.niches, { key: keyFor('New topic', taken), label: 'New topic', niche: '', direction: '', language: 'English', region: 'IN', enabled: true, cadence: 'daily', format: 'story', originality: 'original' }] });
  };
  const remove = async (index: number) => {
    const topic = draft.niches[index]!;
    const state = view?.topics.find((t) => t.key === topic.key);
    const held = (state?.fresh ?? 0) + (state?.saved ?? 0);
    const saved = view?.section.niches.some((t) => t.key === topic.key) ?? false;
    const withIdeas = { current: false };
    if (
      saved &&
      !(await confirm({
        title: `Delete “${topic.label}”?`,
        body: (
          <div className="space-y-2">
            <p>{held ? `It holds ${held} ideas.` : 'It holds no ideas right now.'} Kept, its ideas stay under Archived and a dismissed title never comes back.</p>
            <label className="flex items-center gap-2 text-text">
              <input type="checkbox" className="accent-[var(--color-state-failed)]" onChange={(e) => (withIdeas.current = e.target.checked)} />
              Also delete all its ideas now — this cannot be undone
            </label>
          </div>
        ),
        confirmLabel: 'Delete topic',
        danger: true,
      }))
    )
      return;
    if (withIdeas.current) {
      try {
        const next = await api.ideas.deleteTopic(topic.key);
        queryClient.setQueryData(['ideas', 'topics'], next);
        void queryClient.invalidateQueries({ queryKey: ['ideas'] });
        toast.success(`“${topic.label}” deleted with ${next.deleted} idea${next.deleted === 1 ? '' : 's'}`);
      } catch (error) {
        toast.error((error as Error).message);
        return;
      }
    }
    set({ niches: draft.niches.filter((_, i) => i !== index) });
  };
  // The server's own schema, checked here first, so a bad field is named on
  // the topic it belongs to instead of coming back as a bare 400.
  const check = ideasSettingsSchema.safeParse(draft);
  const problem = check.success
    ? null
    : (() => {
        const issue = check.error.issues[0]!;
        const at = issue.path[0] === 'niches' && typeof issue.path[1] === 'number' ? `“${draft.niches[issue.path[1]]?.label || `Topic ${issue.path[1] + 1}`}” — ${String(issue.path[2] ?? '')}: ` : `${issue.path.join('.')}: `;
        return `${at}${issue.message}`;
      })();
  const invalid = !!problem;
  const saved = new Set(view?.section.niches.map((t) => t.key));

  return (
    <Modal open={open} onClose={onClose} size="lg" title="Research topics" subtitle="Anything you want ideas about — each researched on its own schedule, with web search on.">
      <div className="max-h-[70vh] space-y-3 overflow-y-auto p-4">
        <div className="grid grid-cols-2 gap-3 rounded-2xl border border-line-bright/50 p-3 sm:grid-cols-4">
          <label className="col-span-2 flex items-center gap-2 sm:col-span-4">
            <input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="accent-signal" />
            <span className="text-xs text-text">Research on schedule</span>
            <span className="text-[11px] text-text-faint">— off pauses every topic; Research now still works</span>
          </label>
          <label className="block sm:col-span-2">
            <span className="eyebrow">Time zone</span>
            <input className={FIELD} value={draft.timeZone} onChange={(e) => set({ timeZone: e.target.value })} placeholder="Asia/Kolkata" />
          </label>
          <label className="block">
            <span className="eyebrow">Default hour</span>
            <input type="number" min={0} max={23} className={FIELD} value={draft.hourLocal} onChange={(e) => set({ hourLocal: Math.min(23, Math.max(0, Math.round(Number(e.target.value) || 0))) })} />
          </label>
          <label className="block">
            <span className="eyebrow">Default ideas</span>
            <input type="number" min={3} max={20} className={FIELD} value={draft.count} onChange={(e) => set({ count: Math.min(20, Math.max(3, Math.round(Number(e.target.value) || 3))) })} />
          </label>
        </div>

        <TopicPacks
          onImported={(section) =>
            // Merged into the open draft, so a Save afterwards keeps both the
            // imported topics and anything edited here.
            setDraft((current) => (current ? { ...current, niches: [...current.niches, ...section.niches.filter((t) => !current.niches.some((c) => c.key === t.key))] } : section))
          }
          // Everything was replaced on the server; the open draft describes topics that are gone.
          onReplaced={onClose}
        />
        {draft.niches.map((topic, index) => (
          <div key={index} className="space-y-2 rounded-2xl border border-line-bright/50 p-3">
            <div className="flex items-center gap-2">
              <input
                className={`${FIELD} mt-0 font-display text-sm font-bold`}
                value={topic.label}
                onChange={(e) => setTopic(index, { label: e.target.value, ...(saved.has(topic.key) ? {} : { key: keyFor(e.target.value, new Set(draft.niches.filter((_, i) => i !== index).map((t) => t.key))) }) })}
                placeholder="Topic name"
              />
              <label className="flex shrink-0 items-center gap-1 text-[11px] text-text-dim">
                <input type="checkbox" checked={topic.enabled} onChange={(e) => setTopic(index, { enabled: e.target.checked })} className="accent-signal" /> On
              </label>
              <button type="button" title="Move up" disabled={index === 0} onClick={() => move(index, -1)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal disabled:opacity-30">
                <ArrowUp className="h-3 w-3" />
              </button>
              <button type="button" title="Move down" disabled={index === draft.niches.length - 1} onClick={() => move(index, 1)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal disabled:opacity-30">
                <ArrowDown className="h-3 w-3" />
              </button>
              {saved.has(topic.key) ? (
                <button type="button" title="Research now" onClick={() => onResearch(topic.key)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-signal">
                  <RefreshCw className="h-3 w-3" />
                </button>
              ) : null}
              <button type="button" title="Delete topic" onClick={() => void remove(index)} className="grid size-7 shrink-0 place-items-center rounded-full text-text-faint hover:text-state-failed">
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
            <label className="block">
              <span className="eyebrow">What to research</span>
              <textarea rows={2} className={FIELD} value={topic.niche} onChange={(e) => setTopic(index, { niche: e.target.value })} placeholder="e.g. New AI tools small businesses can use this week — explained in 30-second shorts" />
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <label className="col-span-2 block">
                <span className="eyebrow">How often</span>
                <select className={FIELD} value={topic.cadence} onChange={(e) => setTopic(index, { cadence: e.target.value as TopicCadence })}>
                  {TOPIC_CADENCES.map((c) => (
                    <option key={c} value={c}>
                      {CADENCE_LABEL[c]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="eyebrow">Hour</span>
                <input type="number" min={0} max={23} className={FIELD} value={topic.hourLocal ?? ''} placeholder={String(draft.hourLocal)} disabled={topic.cadence === 'manual'} onChange={(e) => setTopic(index, e.target.value === '' ? { hourLocal: undefined } : { hourLocal: Math.min(23, Math.max(0, Math.round(Number(e.target.value)))) })} />
              </label>
              <label className="block">
                <span className="eyebrow">Ideas</span>
                <input type="number" min={3} max={20} className={FIELD} value={topic.count ?? ''} placeholder={String(draft.count)} onChange={(e) => setTopic(index, e.target.value === '' ? { count: undefined } : { count: Math.min(20, Math.max(3, Math.round(Number(e.target.value)))) })} />
              </label>
              <label className="block">
                <span className="eyebrow">Language · region</span>
                <div className="flex gap-1">
                  <input className={FIELD} value={topic.language} onChange={(e) => setTopic(index, { language: e.target.value })} />
                  <input className={`${FIELD} w-12`} maxLength={2} value={topic.region} onChange={(e) => setTopic(index, { region: e.target.value.toUpperCase() })} />
                </div>
              </label>
            </div>
            <label className="block">
              <span className="eyebrow">Daily video · {TOPIC_SCENES} scenes · ~{TOPIC_SCENES * TOPIC_SCENE_SECONDS - 2} s</span>
              <select className={FIELD} value={topic.format} onChange={(e) => setTopic(index, { format: e.target.value as TopicFormat })}>
                {TOPIC_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {FORMAT_LABEL[f]}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="eyebrow">Picture</span>
                <select className={FIELD} value={topic.visual ?? 'flow'} onChange={(e) => setTopic(index, { visual: e.target.value === 'particles' ? 'particles' : undefined })}>
                  <option value="flow">Flow video — spends credits</option>
                  <option value="particles">Stills with particles — no Flow; narrated over music</option>
                </select>
              </label>
              {topic.visual === 'particles' ? (
                <label className="block">
                  <span className="eyebrow">Particles, when the writer&apos;s pick is not one</span>
                  <select className={FIELD} value={topic.particles ?? 'bokeh'} onChange={(e) => setTopic(index, { particles: e.target.value as ParticlePreset })}>
                    {PARTICLE_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset} — {PARTICLE_PRESET_HINTS[preset]}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="eyebrow">Video model</span>
                <input className={FIELD} list="topic-video-models" value={topic.videoModel ?? ''} placeholder={TOPIC_VIDEO_MODEL} onChange={(e) => setTopic(index, { videoModel: e.target.value.trim() ? e.target.value : undefined })} />
              </label>
              <label className="block">
                <span className="eyebrow">Characters</span>
                <select className={FIELD} value={topic.originality} onChange={(e) => setTopic(index, { originality: e.target.value as TopicOriginality })}>
                  <option value="original">Original only</option>
                  <option value="fan-art">Fan art — may name existing characters</option>
                </select>
              </label>
            </div>
            <datalist id="topic-video-models">
              <option value="Omni 1.1 Flash" />
              <option value="Veo 3.1 - Fast" />
              <option value="Veo 3.1 - Quality" />
            </datalist>
            {topic.format !== 'story' ? (
              <label className="flex items-center gap-2 text-[12px] text-text-dim">
                <input type="checkbox" checked={topic.stills ?? false} onChange={(e) => setTopic(index, { stills: e.target.checked || undefined })} />
                Draw each scene&apos;s still first — the subject&apos;s material holds (glass stays glass)
              </label>
            ) : null}
            <label className="block">
              <span className="eyebrow">Narrator voice (optional) — nobody speaks on screen; the story is told over it, captioned</span>
              <input className={FIELD} list="topic-narrators" value={topic.narrator ?? ''} placeholder="None — the scenes speak for themselves" onChange={(e) => setTopic(index, { narrator: e.target.value.trim() ? e.target.value.trim() : undefined })} />
            </label>
            <datalist id="topic-narrators">
              <option value="hm_omega">Hindi, male</option>
              <option value="hm_psi">Hindi, male</option>
              <option value="hf_alpha">Hindi, female</option>
              <option value="hf_beta">Hindi, female</option>
              <option value="am_michael">English, male</option>
              <option value="af_heart">English, female</option>
            </datalist>
            <details open={Boolean(topic.youtubeChannel || topic.facebookPage)}>
              <summary className="cursor-pointer text-[11px] text-text-faint">Post automatically (optional) — each finished video goes up as soon as it is cut; the phone still gets its copy</summary>
              <div className="mt-1 grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="eyebrow">YouTube channel</span>
                  <select className={FIELD} value={topic.youtubeChannel ?? ''} onChange={(e) => setTopic(index, { youtubeChannel: e.target.value || undefined })}>
                    <option value="">Don&apos;t post</option>
                    {youtubeChannels.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="eyebrow">Facebook Page</span>
                  <select className={FIELD} value={topic.facebookPage ?? ''} onChange={(e) => setTopic(index, { facebookPage: e.target.value || undefined })}>
                    <option value="">Don&apos;t post</option>
                    {facebookPages.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="mt-1 text-[11px] text-text-faint">
                Channels come from Settings → Gateway → Channels. After changing these, press Automate it again so the topic&apos;s workflow picks them up.
              </p>
            </details>
            <details>
              <summary className="cursor-pointer text-[11px] text-text-faint">Soundtrack (optional) — a generated instrumental laid under every video, described as a style</summary>
              <textarea rows={2} className={`${FIELD} font-code`} value={topic.musicBed ?? ''} placeholder="A high-energy instrumental dance beat, 125 BPM, no vocals" onChange={(e) => setTopic(index, { musicBed: e.target.value.trim() ? e.target.value : undefined })} />
            </details>
            {topic.format === 'story' ? (
              <details>
                <summary className="cursor-pointer text-[11px] text-text-faint">Recurring cast (optional) — drawn once as a character sheet, the same in every video</summary>
                <textarea rows={3} className={`${FIELD} font-code`} value={topic.cast ?? ''} onChange={(e) => setTopic(index, { cast: e.target.value.trim() ? e.target.value : undefined })} />
              </details>
            ) : null}
            <details>
              <summary className="cursor-pointer text-[11px] text-text-faint">Brief (optional) — a standing style every idea follows</summary>
              <textarea rows={3} className={`${FIELD} font-code`} value={topic.direction} onChange={(e) => setTopic(index, { direction: e.target.value })} />
            </details>
            <div className="flex items-center gap-2 rounded-2xl border border-dashed border-line px-2.5 py-2">
              <Star className="h-3.5 w-3.5 shrink-0 text-text-faint" />
              <span className="flex-1 text-[11px] text-text-dim">
                {saved.has(topic.key) ? 'Example ideas — a title, prompt and media of the kind you want. They show in this topic and research follows them.' : 'Save the topic first, then add example ideas for its research to follow.'}
              </span>
              {saved.has(topic.key) ? (
                <Button size="sm" icon={<Plus className="h-3 w-3" />} onClick={() => setExampleFor(topic.key)}>
                  Add example idea
                </Button>
              ) : null}
            </div>
          </div>
        ))}

        <Button icon={<Plus className="h-3.5 w-3.5" />} onClick={add} disabled={draft.niches.length >= 20}>
          Add a topic
        </Button>
      </div>
      <div className="flex justify-end gap-2 border-t border-line p-3">
        {problem ? <span className="mr-auto self-center text-[11px] text-state-failed">{problem.replace('niche:', 'what to research:')}</span> : null}
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={invalid || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? 'Saving…' : 'Save topics'}
        </Button>
      </div>
      <NewIdeaDialog
        open={exampleFor !== null}
        onClose={() => setExampleFor(null)}
        niches={(view?.section.niches ?? []).map((t) => ({ key: t.key, label: t.label }))}
        defaultNiche={exampleFor ?? ''}
        asExample
      />
    </Modal>
  );
}

/**
 * Built-in topic packs (docs/ideas-studio.md, Topic packs): ready topics, each
 * with the example idea research follows. Added at once, examples included;
 * adding a pack twice changes nothing.
 */
function TopicPacks({ onImported, onReplaced }: { onImported: (section: IdeasSettings) => void; onReplaced: () => void }) {
  const toast = useToast();
  const [replacing, setReplacing] = useState<{ id: string; name: string; count: number } | null>(null);
  const queryClient = useQueryClient();
  const packs = useQuery({ queryKey: ['ideas', 'packs'], queryFn: () => api.ideas.packs() });
  const add = useMutation({
    mutationFn: (id: string) => api.ideas.importPack(id),
    onSuccess: (result) => {
      onImported(result.section);
      void queryClient.invalidateQueries({ queryKey: ['ideas'] });
      toast.success(`${result.added.length} topic${result.added.length === 1 ? '' : 's'} added, with ${result.examples} example idea${result.examples === 1 ? '' : 's'}`);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const refresh = useMutation({
    mutationFn: (id: string) => api.ideas.refreshPack(id),
    onSuccess: (result) => {
      void queryClient.invalidateQueries();
      onReplaced();
      toast.success(`${result.updated.length} topic${result.updated.length === 1 ? '' : 's'} updated, ${result.workflows.length} automation${result.workflows.length === 1 ? '' : 's'} moved to the new video`);
    },
    onError: (error: Error) => toast.error(error.message),
  });
  if (!packs.data?.length) return null;
  return (
    <details className="rounded-2xl border border-line-bright/50 bg-panel-raised">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-xs text-text">
        <Package className="h-3.5 w-3.5 text-signal" /> Import a topic pack
      </summary>
      <div className="space-y-2 border-t border-line p-3">
        {packs.data.map((pack) => {
          const missing = pack.topics.filter((t) => !t.present).length;
          return (
            <div key={pack.id} className="space-y-2">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-text">{pack.name}</div>
                  <p className="text-[11px] text-text-dim">{pack.summary}</p>
                </div>
                <Button size="sm" variant="primary" disabled={!missing || add.isPending} onClick={() => add.mutate(pack.id)}>
                  {missing ? `Add ${missing} topic${missing === 1 ? '' : 's'}` : 'All added'}
                </Button>
                <Button
                  size="sm"
                  disabled={missing === pack.topics.length || refresh.isPending}
                  title="Rewrite the briefs and examples of the topics you already have from this pack, and move their automations to the current video — schedules, hours and history stay"
                  onClick={() => refresh.mutate(pack.id)}
                >
                  {refresh.isPending ? 'Updating…' : 'Update from pack'}
                </Button>
                <Button size="sm" variant="danger" onClick={() => setReplacing({ id: pack.id, name: pack.name, count: pack.topics.length })}>
                  Replace everything
                </Button>
              </div>
              <div className="flex flex-wrap gap-1">
                {pack.topics.map((t) => (
                  <span key={t.key} className={`rounded-full border px-2 py-0.5 text-[10px] ${t.present ? 'border-line text-text-faint line-through' : 'border-signal-dim text-signal'}`}>
                    {t.label}
                  </span>
                ))}
              </div>
            </div>
          );
        })}
        <p className="text-[10px] text-text-faint">Each topic arrives with its example idea — research makes small variations of it. Automate a topic from its ⋯ menu on the Ideas page.</p>
      </div>
      <ReplaceWithPackDialog
        pack={replacing}
        onClose={() => setReplacing(null)}
        onDone={() => {
          setReplacing(null);
          onReplaced();
        }}
      />
    </details>
  );
}

/**
 * "Replace everything" (docs/ideas-studio.md, Channels): every automation and
 * every topic deleted, then the pack's topics imported, each automated and
 * researched. Typed confirmation, because run history goes with the workflows.
 */
function ReplaceWithPackDialog({ pack, onClose, onDone }: { pack: { id: string; name: string; count: number } | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState('');
  useEffect(() => setTyped(''), [pack]);
  const run = useMutation({
    mutationFn: (id: string) => api.ideas.replaceWithPack(id),
    onSuccess: (result) => {
      void queryClient.invalidateQueries();
      toast.success(`${result.workflowsDeleted} workflow${result.workflowsDeleted === 1 ? '' : 's'} and ${result.topicsDeleted.length} topic${result.topicsDeleted.length === 1 ? '' : 's'} removed; ${result.automated.length} topics automated and researching`);
      onDone();
    },
    onError: (error: Error) => toast.error(error.message),
  });
  if (!pack) return null;
  return (
    <Modal open onClose={onClose} size="sm" title={`Replace everything with “${pack.name}”?`} subtitle="This cannot be undone.">
      <form
        className="space-y-3 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed === 'REPLACE') run.mutate(pack.id);
        }}
      >
        <ul className="list-disc space-y-1 pl-4 text-xs text-text-dim">
          <li>Runs still going are cancelled, and <b className="text-text">every workflow</b> is deleted with its schedules and run history. Jobs and their files stay.</li>
          <li><b className="text-text">Every topic</b> and every idea — examples included — is deleted.</li>
          <li>The pack&apos;s {pack.count} topics are added, each automated with a daily video (staggered from 06:00) and researched now.</li>
        </ul>
        <label className="block space-y-1">
          <span className="eyebrow">Type REPLACE to confirm</span>
          <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text outline-none focus:border-state-failed" />
        </label>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" type="submit" disabled={typed !== 'REPLACE' || run.isPending}>
            {run.isPending ? 'Replacing…' : 'Replace everything'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

