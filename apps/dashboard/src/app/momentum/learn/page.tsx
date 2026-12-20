'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { Check, Lock, Mic, MicOff, Plus, RotateCcw, Sparkles } from 'lucide-react';
import { ENGLISH_ACTIVITIES, REGIONS, RESET_CATEGORIES, SKILL_TREES, type EnglishActivity } from '@homelab/shared';
import { mo, type MoSkillNode } from '@/lib/momentum-api';
import { formatRelativeTime } from '@/lib/format';
import { Markdown } from '@/components/ui/markdown';
import { Segmented } from '@/components/ui/segmented';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { useQuickReset } from '@/components/mo/quick-reset';
import { useCelebrate, useMoRefresh } from '@/components/mo/use-momentum';

/** Knowledge Kingdom: learn, recall, practise, apply, explain (spec §5). */
export default function LearnPage() {
  const reset = useQuickReset();
  return (
    <div className="space-y-6">
      <section className="flex flex-wrap items-center gap-4 rounded-[24px] p-5" style={{ background: `color-mix(in oklab, ${tone(REGIONS.KNOWLEDGE.tone)} 14%, var(--color-panel))` }}>
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-[24px] font-semibold text-text">Learn With Me</h2>
          <p className="text-[14px] text-text-dim">A short discovery chosen for you — idea, example, three questions, a tiny challenge.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => reset({ category: 'learn' })} className="glow-signal inline-flex h-11 items-center gap-2 rounded-full bg-signal px-5 text-[14px] font-semibold text-ink">
            <Sparkles size={16} /> Teach me something
          </button>
        </div>
      </section>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <SkillTrees />
        <Review />
      </div>
      <English />
      <div className="grid gap-5 lg:grid-cols-2">
        <Explain />
        <Discoveries />
      </div>
    </div>
  );
}

function SkillTrees() {
  const celebrate = useCelebrate();
  const toast = useToast();
  const query = useQuery({ queryKey: ['mo', 'skills'], queryFn: mo.skills });
  const [tree, setTree] = useState('programming');
  const [open, setOpen] = useState<MoSkillNode | null>(null);
  const [resources, setResources] = useState<string | null>(null);
  const nodes = (query.data ?? []).filter((node) => node.tree === tree);
  const done = nodes.filter((node) => node.status === 'done').length;
  const update = async (node: MoSkillNode, body: Parameters<typeof mo.updateSkill>[1]) => {
    try {
      const result = await mo.updateSkill(node.id, body);
      celebrate(result.celebration);
      void query.refetch();
      setOpen(result.nodes.find((entry) => entry.id === node.id) ?? null);
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  return (
    <section className="panel rounded-[24px] p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-display text-[18px] font-semibold text-text">Skill tree</h2>
        <span className="tabular text-xs text-text-faint">
          {done}/{nodes.length} mastered
        </span>
        <Segmented label="Tree" size="sm" className="ml-auto" value={tree} onChange={setTree} segments={Object.entries(SKILL_TREES).map(([id, spec]) => ({ id, label: spec.name }))} />
      </div>
      {!query.data ? (
        <Skeleton className="mt-4 h-60 rounded-2xl" />
      ) : (
        <div className="mt-4 grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <ol className="relative space-y-2 pl-5">
            <span className="absolute bottom-3 left-[9px] top-3 w-0.5 rounded-full bg-line" aria-hidden />
            {nodes.map((node) => {
              const state = node.status;
              return (
                <li key={node.id} className="relative">
                  <span
                    className="absolute -left-5 top-3 flex size-[18px] items-center justify-center rounded-full ring-4 ring-[var(--color-panel)]"
                    style={{ background: state === 'done' ? tone('state-completed') : state === 'learning' ? tone('signal') : 'var(--color-line-bright)' }}
                  >
                    {state === 'done' ? <Check size={11} strokeWidth={3} className="text-ink" /> : state === 'locked' ? <Lock size={9} className="text-ink" /> : null}
                  </span>
                  <button
                    type="button"
                    onClick={() => (setOpen(node), setResources(null))}
                    className={clsx('w-full rounded-2xl border px-3 py-2 text-left transition-colors', open?.id === node.id ? 'border-signal/60 bg-signal/10' : 'border-line hover:border-line-bright', state === 'locked' && 'opacity-55')}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[14px] font-semibold text-text">{node.name}</span>
                      {node.level ? (
                        <span className="ml-auto flex gap-0.5">
                          {Array.from({ length: 5 }, (_, index) => (
                            <span key={index} className="size-1.5 rounded-full" style={{ background: index < node.level ? tone('signal') : 'var(--color-line-bright)' }} />
                          ))}
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate text-[11px] text-text-faint">{node.description}</div>
                  </button>
                </li>
              );
            })}
          </ol>
          {open ? (
            <div className="space-y-3 rounded-2xl bg-panel-raised/50 p-4">
              <div>
                <h3 className="font-display text-[17px] font-semibold text-text">{open.name}</h3>
                <p className="text-[13px] text-text-dim">{open.description}</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(['locked', 'learning', 'done'] as const).map((status) => (
                  <button key={status} type="button" aria-pressed={open.status === status} onClick={() => void update(open, { status })} className={clsx('h-8 rounded-full px-3 text-xs capitalize', open.status === status ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim hover:text-text')}>
                    {status === 'done' ? 'Mastered' : status}
                  </button>
                ))}
              </div>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-text-faint">Confidence</span>
                <input type="range" min={0} max={5} value={open.level} onChange={(event) => void update(open, { level: Number(event.target.value) })} className="w-full accent-[var(--color-signal)]" />
              </label>
              <div className="text-[12px] text-text-dim">
                <span className="font-medium text-text">Practical project:</span> {open.project}
              </div>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-text-faint">Notes — what you learned, what to revise</span>
                <textarea defaultValue={open.notes} onBlur={(event) => event.target.value !== open.notes && void update(open, { notes: event.target.value })} className="input min-h-20 py-2" />
              </label>
              <button type="button" onClick={() => void mo.resources(open.name).then((result) => setResources(result.text))} className="text-[12px] text-signal hover:underline">
                Suggest resources from the Guide
              </button>
              {resources ? (
                <div className="rounded-xl bg-panel p-3 text-[13px] text-text-dim">
                  <Markdown>{resources}</Markdown>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center justify-center rounded-2xl border border-dashed border-line p-6 text-center text-[13px] text-text-faint">Choose a skill to see its project, notes and progress.</div>
          )}
        </div>
      )}
    </section>
  );
}

function Review() {
  const toast = useToast();
  const [deck, setDeck] = useState('english');
  const query = useQuery({ queryKey: ['mo', 'cards', deck], queryFn: () => mo.cards(deck) });
  const [flipped, setFlipped] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ front: '', back: '', example: '' });
  const due = (query.data?.cards ?? []).filter((card) => Date.parse(card.dueAt) <= Date.now());
  const card = due[0];
  const grade = async (value: number) => {
    if (!card) return;
    await mo.review(card.id, value);
    setFlipped(false);
    void query.refetch();
  };
  return (
    <section className="panel flex flex-col rounded-[24px] p-5">
      <div className="flex items-center gap-2">
        <h2 className="font-display text-[18px] font-semibold text-text">Review</h2>
        <span className="tabular text-xs text-text-faint">{due.length} due</span>
        <select value={deck} onChange={(event) => setDeck(event.target.value)} className="ml-auto h-8 rounded-full border border-line bg-panel px-2 text-xs text-text">
          {[...new Set(['english', 'programming', ...(query.data?.decks ?? [])])].map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <button type="button" aria-label="Add card" onClick={() => setAdding((was) => !was)} className="flex size-8 items-center justify-center rounded-full border border-line text-text-dim hover:text-text">
          <Plus size={14} />
        </button>
      </div>
      <p className="text-[11px] text-text-faint">Answer in your head first, then flip. Spaced repetition brings each card back just before you forget it.</p>
      {adding ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void mo.createCard({ deck, front: draft.front, back: draft.back, example: draft.example || undefined }).then(
              () => (setDraft({ front: '', back: '', example: '' }), setAdding(false), query.refetch()),
              (error: Error) => toast.error(error.message),
            );
          }}
          className="mt-3 grid gap-2"
        >
          <input required value={draft.front} onChange={(event) => setDraft({ ...draft, front: event.target.value })} placeholder="Front — a word or question" className="input" />
          <input required value={draft.back} onChange={(event) => setDraft({ ...draft, back: event.target.value })} placeholder="Back — meaning or answer" className="input" />
          <input value={draft.example} onChange={(event) => setDraft({ ...draft, example: event.target.value })} placeholder="Example sentence (optional)" className="input" />
          <button type="submit" className="h-9 rounded-full bg-signal text-xs font-semibold text-ink">
            Add to {deck}
          </button>
        </form>
      ) : null}
      <div className="mt-4 flex flex-1 flex-col">
        {card ? (
          <>
            <button type="button" onClick={() => setFlipped((was) => !was)} className="flex min-h-44 flex-1 flex-col items-center justify-center rounded-[22px] border border-line-bright/60 bg-panel-raised/60 p-6 text-center transition-colors hover:border-signal/40">
              <span className="font-display text-[26px] font-semibold text-text">{card.front}</span>
              {flipped ? (
                <span className="mo-rise mt-3 block">
                  <span className="block text-[15px] text-text-dim">{card.back}</span>
                  {card.example ? <span className="mt-1 block text-[13px] italic text-text-faint">“{card.example}”</span> : null}
                </span>
              ) : (
                <span className="mt-3 text-[12px] text-text-faint">Tap to flip</span>
              )}
            </button>
            {flipped ? (
              <div className="mt-3 grid grid-cols-4 gap-1.5">
                {(
                  [
                    [1, 'Forgot'],
                    [3, 'Hard'],
                    [4, 'Good'],
                    [5, 'Easy'],
                  ] as const
                ).map(([value, label]) => (
                  <button key={value} type="button" onClick={() => void grade(value)} className="h-10 rounded-xl border border-line text-[13px] text-text hover:border-signal/60">
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center rounded-[22px] border border-dashed border-line p-6 text-center">
            <RotateCcw size={18} className="text-text-faint" />
            <p className="mt-2 text-[13px] text-text">All caught up in {deck}.</p>
            <p className="text-[11px] text-text-faint">Come back tomorrow, or add a new card.</p>
          </div>
        )}
      </div>
    </section>
  );
}

type Recognition = { start: () => void; stop: () => void; onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null; onend: (() => void) | null; continuous: boolean; interimResults: boolean; lang: string };

function English() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const toast = useToast();
  const history = useQuery({ queryKey: ['mo', 'speaking'], queryFn: mo.speaking });
  const [activity, setActivity] = useState<EnglishActivity>('speaking');
  const [promptIndex, setPromptIndex] = useState(0);
  const [transcript, setTranscript] = useState('');
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [confidence, setConfidence] = useState(3);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const spec = ENGLISH_ACTIVITIES[activity];
  const prompt = spec.prompts[promptIndex % spec.prompts.length]!;
  const supported = useMemo(() => typeof window !== 'undefined' && ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window), []);

  useEffect(() => () => recognition.current?.stop(), []);

  const toggleMic = () => {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Ctor = (window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => Recognition }).webkitSpeechRecognition;
    if (!Ctor) return;
    const instance = new Ctor();
    instance.continuous = true;
    instance.interimResults = false;
    instance.lang = 'en-US';
    instance.onresult = (event) => {
      const text = Array.from(event.results)
        .map((result) => result[0]!.transcript)
        .join(' ');
      setTranscript(text);
    };
    instance.onend = () => setListening(false);
    recognition.current = instance;
    instance.start();
    setListening(true);
    if (!startedAt) setStartedAt(Date.now());
  };

  const submit = async (withFeedback: boolean) => {
    setBusy(true);
    try {
      const minutes = startedAt ? Math.max(1, Math.round((Date.now() - startedAt) / 60_000)) : 2;
      const result = await mo.logSpeaking({ kind: activity, prompt, minutes, transcript, confidence, feedback: withFeedback });
      celebrate(result.celebration);
      setFeedback(result.session.feedback?.text ?? null);
      void history.refetch();
      void refresh();
      setTranscript('');
      setStartedAt(null);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel rounded-[24px] p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-display text-[18px] font-semibold text-text">English adventure</h2>
        <span className="text-[12px] text-text-faint">Speak naturally — fluency over perfection.</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {(Object.keys(ENGLISH_ACTIVITIES) as EnglishActivity[]).map((key) => (
          <button key={key} type="button" aria-pressed={activity === key} onClick={() => (setActivity(key), setPromptIndex(0), setFeedback(null))} className={clsx('inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs', activity === key ? 'bg-text font-semibold text-ink' : 'border border-line text-text-dim hover:text-text')}>
            <Glyph name={ENGLISH_ACTIVITIES[key].icon} size={13} />
            {ENGLISH_ACTIVITIES[key].title}
          </button>
        ))}
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="space-y-3">
          <div className="rounded-[20px] p-4" style={{ background: `color-mix(in oklab, ${tone('category-network')} 12%, transparent)` }}>
            <p className="font-display text-[18px] font-semibold leading-snug text-text">{prompt}</p>
            <button type="button" onClick={() => setPromptIndex(promptIndex + 1)} className="mt-2 text-[12px] text-text-faint hover:text-text">
              Another prompt
            </button>
          </div>
          <div className="relative">
            <textarea value={transcript} onChange={(event) => (setTranscript(event.target.value), !startedAt && setStartedAt(Date.now()))} placeholder={supported ? 'Press the mic and speak — or type what you said' : 'Speak out loud, then type roughly what you said for feedback'} className="input min-h-32 py-3 pr-12 text-[14px]" />
            {supported ? (
              <button type="button" onClick={toggleMic} aria-label={listening ? 'Stop listening' : 'Start dictation'} className={clsx('absolute right-2 top-2 flex size-9 items-center justify-center rounded-full', listening ? 'bg-state-failed text-ink pulse' : 'bg-panel-raised text-text')}>
                {listening ? <MicOff size={16} /> : <Mic size={16} />}
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-text-dim">
              How confident did you feel?
              <input type="range" min={1} max={5} value={confidence} onChange={(event) => setConfidence(Number(event.target.value))} className="accent-[var(--color-signal)]" />
            </label>
            <div className="ml-auto flex gap-2">
              <button type="button" disabled={busy} onClick={() => void submit(false)} className="h-9 rounded-full border border-line px-4 text-xs font-semibold text-text hover:border-signal/60">
                I practised
              </button>
              <button type="button" disabled={busy || transcript.trim().length < 20} onClick={() => void submit(true)} className="h-9 rounded-full bg-signal px-4 text-xs font-semibold text-ink disabled:opacity-40">
                {busy ? 'Listening back…' : 'Get feedback'}
              </button>
            </div>
          </div>
          {feedback ? (
            <div className="mo-rise rounded-2xl bg-panel-raised/60 p-4 text-[13px] leading-relaxed text-text-dim">
              <Markdown>{feedback}</Markdown>
            </div>
          ) : null}
        </div>
        <div>
          <h3 className="mb-2 text-[12px] font-medium text-text-faint">Recent sessions</h3>
          <ul className="space-y-1.5">
            {(history.data ?? []).slice(0, 6).map((session) => (
              <li key={session.id} className="rounded-xl bg-panel-raised/40 px-3 py-2">
                <div className="truncate text-[13px] text-text">{session.prompt}</div>
                <div className="text-[11px] text-text-faint">
                  {session.minutes} min · confidence {session.confidence ?? '—'}/5 · {formatRelativeTime(session.createdAt)}
                </div>
              </li>
            ))}
            {history.data?.length === 0 ? <li className="text-[12px] text-text-faint">Your first conversation is one prompt away.</li> : null}
          </ul>
        </div>
      </div>
    </section>
  );
}

function Explain() {
  const [concept, setConcept] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel rounded-[24px] p-5">
      <h2 className="font-display text-[18px] font-semibold text-text">Explain it to me</h2>
      <p className="text-[12px] text-text-faint">Any concept, simply, with an example and one question back.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!concept.trim()) return;
          setBusy(true);
          void mo.explain(concept.trim()).then((result) => (setAnswer(result.text), setBusy(false)));
        }}
        className="mt-3 flex gap-2"
      >
        <input value={concept} onChange={(event) => setConcept(event.target.value)} placeholder="e.g. database indexes, compound interest" className="input" />
        <button type="submit" disabled={busy} className="h-9 shrink-0 rounded-full bg-signal px-4 text-xs font-semibold text-ink">
          {busy ? 'Thinking…' : 'Explain'}
        </button>
      </form>
      {answer ? (
        <div className="mo-rise mt-3 rounded-2xl bg-panel-raised/50 p-4 text-[13px] leading-relaxed text-text-dim">
          <Markdown>{answer}</Markdown>
        </div>
      ) : null}
    </section>
  );
}

function Discoveries() {
  const reset = useQuickReset();
  const query = useQuery({ queryKey: ['mo', 'discoveries'], queryFn: mo.discoveries });
  const data = query.data;
  return (
    <section id="discoveries" className="panel scroll-mt-20 rounded-[24px] p-5">
      <div className="flex items-center gap-2">
        <h2 className="font-display text-[18px] font-semibold text-text">My Discoveries</h2>
        {data ? <span className="tabular text-xs text-text-faint">{data.items.length} activities · {data.minutes} min</span> : null}
      </div>
      {!data ? (
        <Skeleton className="mt-3 h-40 rounded-2xl" />
      ) : (
        <>
          <div className="mt-3 space-y-2">
            {data.tracks.map((track) => (
              <div key={track.key}>
                <div className="flex justify-between text-[12px]">
                  <span className="text-text">{track.label}</span>
                  <span className="tabular text-text-faint">
                    {track.explored.length}/{track.total}
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line">
                  <div className="h-full rounded-full bg-signal" style={{ width: `${(track.explored.length / track.total) * 100}%` }} />
                </div>
              </div>
            ))}
          </div>
          {data.topics.length ? (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {data.topics.map((topic) => (
                <span key={topic} className="rounded-full bg-panel-raised px-2.5 py-1 text-[11px] text-text-dim">
                  {topic}
                </span>
              ))}
            </div>
          ) : null}
          <ul className="mt-4 space-y-1">
            {data.items.slice(0, 8).map((item) => (
              <li key={item.id}>
                <button type="button" onClick={() => reset({ reset: item })} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-panel-raised/50">
                  <Glyph name={RESET_CATEGORIES[item.category].icon} size={15} style={{ color: tone(REGIONS[item.region].tone) }} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-text">{item.title}</span>
                  <span className="text-[11px] text-text-faint">{item.completedAt ? formatRelativeTime(item.completedAt) : ''}</span>
                </button>
              </li>
            ))}
            {data.items.length === 0 ? <li className="py-4 text-center text-[12px] text-text-faint">Finish a Quick Reset or a lesson and it lands here.</li> : null}
          </ul>
        </>
      )}
    </section>
  );
}
