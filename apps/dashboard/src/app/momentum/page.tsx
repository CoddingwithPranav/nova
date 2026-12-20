'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BedDouble, Compass, GraduationCap, Rocket, Sparkles, Target, X } from 'lucide-react';
import { REGIONS, RESET_CATEGORIES } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { AvatarFigure, CompanionFigure } from '@/components/mo/avatar';
import { QuestCard } from '@/components/mo/quest-card';
import { useQuickReset } from '@/components/mo/quick-reset';
import { World } from '@/components/mo/world';
import { greeting, useCelebrate, useMoRefresh, useToday } from '@/components/mo/use-momentum';

/** Today: the day's adventure, the world it grows, and the one-tap way back to a good next action. */
export default function MomentumToday() {
  const router = useRouter();
  const today = useToday();
  const data = today.data;

  useEffect(() => {
    if (data && !data.profile.onboardedAt) router.replace('/momentum/start');
  }, [data, router]);

  if (!data || !data.profile.onboardedAt) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-40 rounded-[24px]" />
        <Skeleton className="h-72 rounded-[24px]" />
      </div>
    );
  }

  const main = data.quests.find((quest) => quest.slot === 'MAIN');
  const sides = data.quests.filter((quest) => quest.slot === 'SIDE');
  const bonus = data.quests.find((quest) => quest.slot === 'BONUS');
  const owed = data.quests.filter((quest) => quest.slot !== 'BONUS');
  const doneCount = owed.filter((quest) => quest.state === 'DONE').length;
  const name = data.profile.companion.name;

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="min-w-0 space-y-5">
        <header className="flex flex-wrap items-end gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] text-text-dim">
              {new Date(`${data.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })} · {data.chapter.title}
            </p>
            <h2 className="mt-1 font-display text-[30px] font-semibold leading-tight tracking-tight text-text sm:text-[36px]">{greeting(data.hour)}.</h2>
            <p className="mt-1 max-w-xl text-[15px] text-text-dim">
              {data.day.isRest
                ? 'A rest day. Rest is part of the adventure.'
                : owed.length === 0
                  ? 'Nothing is scheduled today — an open day for whatever you choose.'
                  : doneCount === owed.length
                    ? 'Everything done. Go and enjoy the rest of your day.'
                    : `${doneCount} of ${owed.length} quests done${data.run > 1 ? ` · ${data.run} days of momentum` : ''}.`}
            </p>
          </div>
          {data.daysToMission !== null ? (
            <div className="text-right">
              <div className="tabular font-display text-[30px] font-semibold leading-none text-text">{data.daysToMission}</div>
              <div className="text-[11px] text-text-faint">days to your mission</div>
            </div>
          ) : null}
        </header>

        <World regions={data.regions} hour={data.hour} />

        <HomeTiles />

        {data.checkInDue ? <CheckIn /> : null}
        {data.adapt ? <AdaptOffer commitmentId={data.adapt.commitmentId} name={data.adapt.name} /> : null}

        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <h2 className="font-display text-[20px] font-semibold text-text">Today’s adventure</h2>
            <RestToggle date={data.date} isRest={data.day.isRest} />
          </div>
          {main ? <QuestCard quest={main} rest={data.day.isRest} /> : null}
          {sides.length ? (
            <div className="grid gap-3 md:grid-cols-2">
              {sides.map((quest) => (
                <QuestCard key={quest.id} quest={quest} rest={data.day.isRest} />
              ))}
            </div>
          ) : null}
          {bonus ? <QuestCard quest={bonus} /> : null}
          {data.quests.length === 0 ? (
            <p className="panel rounded-[20px] px-4 py-6 text-[13px] text-text-dim">
              No quests today. Add commitments on the <Link href="/momentum/character" className="text-signal">Character</Link> page, or tap Quick Reset.
            </p>
          ) : null}
        </section>
      </div>

      <aside className="space-y-4">
        <section className="panel relative overflow-hidden rounded-[24px] p-5">
          <div className="flex items-center gap-4">
            <AvatarFigure avatar={data.profile.avatar} size={96} level={data.level.level} />
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium text-text-faint">Level {data.level.level}</div>
              <div className="font-display text-[19px] font-semibold text-text">{data.level.title}</div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-line">
                <div className="h-full rounded-full bg-signal transition-[width] duration-700" style={{ width: `${Math.round(data.level.progress * 100)}%` }} />
              </div>
              <div className="tabular mt-1 text-[11px] text-text-faint">{data.level.next ? `${data.level.xp - data.level.floor} / ${data.level.next - data.level.floor} XP to level ${data.level.level + 1}` : `${data.level.xp} XP · top level`}</div>
            </div>
          </div>
          <div className="mt-4 flex items-end gap-3 rounded-2xl bg-panel-raised/60 p-3">
            <CompanionFigure companion={data.profile.companion} mood={data.companion.mood} size={72} />
            <p className="mb-2 text-[13px] leading-snug text-text-dim">{data.companion.line}</p>
          </div>
          <p className="mt-3 text-[12px] leading-relaxed text-text-faint">
            <span className="font-medium text-text-dim">Mission:</span> {data.profile.yearlyMission}
          </p>
        </section>

        <GuidePrompt date={data.date} kind={data.guidePrompt.kind} question={data.guidePrompt.question} mattersMost={data.day.mattersMost} proudOf={data.day.proudOf} companionName={name} />

        <DailyChallenge challenge={data.challenge} />

        <Suggestions />
      </aside>
    </div>
  );
}

/** The one-tap entries (Quick Reset spec §13): the AI can launch any of them. */
function HomeTiles() {
  const reset = useQuickReset();
  const tiles = [
    { key: 'reset', title: 'Quick Reset', blurb: 'One tap, one good next action', icon: Sparkles, token: 'signal', onClick: () => reset() },
    { key: 'learn', title: 'Learn Something', blurb: 'A five-minute discovery', icon: GraduationCap, token: RESET_CATEGORIES.learn.region === 'KNOWLEDGE' ? 'category-network' : 'signal', onClick: () => reset({ category: 'learn' }) },
    { key: 'focus', title: 'Focus With Me', blurb: 'A short guided work session', icon: Rocket, token: 'signal', onClick: () => reset({ category: 'start' }) },
    { key: 'discover', title: 'Something Fun', blurb: 'Off-screen and enjoyable', icon: Compass, token: 'state-cancelled', onClick: () => reset({ category: 'discover' }) },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      {tiles.map(({ key, title, blurb, icon: Icon, token, onClick }, index) => (
        <button
          key={key}
          type="button"
          onClick={onClick}
          className={index === 0 ? 'glow-signal col-span-2 flex items-center gap-4 rounded-[22px] bg-signal p-4 text-left text-ink transition-transform active:scale-[0.99] lg:col-span-1 lg:flex-col lg:items-start' : 'panel flex items-center gap-3 rounded-[22px] p-4 text-left transition-colors hover:border-line-bright lg:flex-col lg:items-start'}
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl" style={index === 0 ? { background: 'color-mix(in oklab, var(--color-ink) 14%, transparent)' } : { background: `color-mix(in oklab, ${tone(token)} 18%, transparent)` }}>
            <Icon size={19} style={index === 0 ? undefined : { color: tone(token) }} />
          </span>
          <span className="min-w-0">
            <span className={index === 0 ? 'block text-[15px] font-semibold' : 'block text-[14px] font-semibold text-text'}>{title}</span>
            <span className={index === 0 ? 'block text-xs opacity-80' : 'block text-xs text-text-dim'}>{blurb}</span>
          </span>
        </button>
      ))}
      <Link href="/momentum/learn#discoveries" className="panel flex items-center gap-3 rounded-[22px] p-4 transition-colors hover:border-line-bright lg:flex-col lg:items-start">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl" style={{ background: `color-mix(in oklab, ${tone('category-ai')} 18%, transparent)` }}>
          <Glyph name="telescope" size={19} style={{ color: tone('category-ai') }} />
        </span>
        <span>
          <span className="block text-[14px] font-semibold text-text">My Discoveries</span>
          <span className="block text-xs text-text-dim">Everything you’ve explored</span>
        </span>
      </Link>
    </div>
  );
}

function RestToggle({ date, isRest }: { date: string; isRest: boolean }) {
  const refresh = useMoRefresh();
  return (
    <button type="button" onClick={() => void mo.updateDay(date, { isRest: !isRest }).then(refresh)} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs text-text-dim hover:text-text" title="A rest day is never a missed day">
      <BedDouble size={14} /> {isRest ? 'Rest day — undo' : 'Make it a rest day'}
    </button>
  );
}

function GuidePrompt({ date, kind, question, mattersMost, proudOf, companionName }: { date: string; kind: string; question: string; mattersMost: string | null; proudOf: string | null; companionName: string }) {
  const refresh = useMoRefresh();
  const toast = useToast();
  const field = kind === 'morning' ? 'mattersMost' : 'proudOf';
  const saved = field === 'mattersMost' ? mattersMost : proudOf;
  const [text, setText] = useState(saved ?? '');
  const [editing, setEditing] = useState(!saved);
  useEffect(() => {
    setText(saved ?? '');
    setEditing(!saved);
  }, [saved]);
  const save = () =>
    mo.updateDay(date, kind === 'weekly' ? { journal: text } : { [field]: text || null }).then(
      () => (setEditing(false), refresh(), toast.success(`${companionName} saved it for you`)),
      (error: Error) => toast.error(error.message),
    );
  return (
    <section className="panel rounded-[24px] p-5">
      <div className="flex items-center gap-2 text-[11px] font-medium text-signal">
        <Glyph name="message-circle" size={13} /> Your Guide
      </div>
      <p className="mt-1.5 font-display text-[17px] font-semibold text-text">{question}</p>
      {editing ? (
        <div className="mt-3 space-y-2">
          <textarea value={text} onChange={(event) => setText(event.target.value)} placeholder="A few words is plenty" className="input min-h-20 py-2" />
          <div className="flex justify-end gap-2">
            {saved ? (
              <button type="button" onClick={() => setEditing(false)} className="h-8 px-2 text-xs text-text-faint">
                Cancel
              </button>
            ) : null}
            <button type="button" disabled={!text.trim()} onClick={() => void save()} className="h-8 rounded-full bg-signal px-4 text-xs font-semibold text-ink disabled:opacity-40">
              Save
            </button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="mt-2 block w-full rounded-2xl bg-panel-raised/50 px-3 py-2 text-left text-[14px] text-text-dim hover:bg-panel-raised">
          “{saved}”
        </button>
      )}
      <Link href="/momentum/guide" className="mt-3 inline-flex items-center gap-1 text-[12px] text-text-faint hover:text-signal">
        Talk it through with the Guide <ArrowRight size={12} />
      </Link>
    </section>
  );
}

function DailyChallenge({ challenge }: { challenge: { key: string; kind: string; prompt: string; choices: readonly string[] | null; done: { correct: boolean | null; answer: string | null } | null } }) {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const [answer, setAnswer] = useState('');
  const [result, setResult] = useState<{ correct: boolean | null; explanation: string | null; answer: string | null } | null>(null);
  const submit = async (value: string) => {
    const response = await mo.answer(challenge.key, value);
    setResult(response);
    celebrate(response.celebration);
    void refresh();
  };
  const done = result ?? (challenge.done ? { correct: challenge.done.correct, explanation: null, answer: null } : null);
  return (
    <section className="panel rounded-[24px] p-5">
      <div className="flex items-center gap-2 text-[11px] font-medium" style={{ color: tone(REGIONS.KNOWLEDGE.tone) }}>
        <Target size={13} /> Daily challenge · <span className="capitalize">{challenge.kind}</span>
      </div>
      <p className="mt-1.5 text-[15px] font-medium leading-snug text-text">{challenge.prompt}</p>
      {done ? (
        <div className="mt-3 space-y-1 text-[13px]">
          <p style={{ color: tone(done.correct ? 'state-completed' : 'state-cancelled') }}>{done.correct ? 'Correct — nicely done.' : 'Not quite — and trying still counts.'}</p>
          {done.answer ? <p className="text-text-dim">Answer: {done.answer}</p> : null}
          {done.explanation ? <p className="text-text-faint">{done.explanation}</p> : null}
        </div>
      ) : challenge.choices ? (
        <div className="mt-3 grid gap-1.5">
          {challenge.choices.map((choice) => (
            <button key={choice} type="button" onClick={() => void submit(choice)} className="rounded-xl border border-line px-3 py-2 text-left text-[13px] text-text hover:border-signal/60">
              {choice}
            </button>
          ))}
        </div>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (answer.trim()) void submit(answer.trim());
          }}
          className="mt-3 flex gap-2"
        >
          <input value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Your answer" className="input" />
          <button type="submit" className="h-9 shrink-0 rounded-full bg-signal px-4 text-xs font-semibold text-ink">
            Check
          </button>
        </form>
      )}
    </section>
  );
}

function Suggestions() {
  const reset = useQuickReset();
  const query = useQuery({ queryKey: ['mo', 'suggestions'], queryFn: mo.suggestions, staleTime: 60_000 });
  if (!query.data) return null;
  return (
    <section className="panel rounded-[24px] p-5">
      <h3 className="text-[14px] font-semibold capitalize text-text">This {query.data.part}, maybe…</h3>
      <p className="text-[11px] text-text-faint">Suggestions, never a schedule.</p>
      <ul className="mt-2 space-y-1">
        {query.data.items.map((item) => (
          <li key={item.title}>
            <button type="button" onClick={() => reset({ category: item.category })} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-panel-raised/60">
              <Glyph name={RESET_CATEGORIES[item.category].icon} size={15} style={{ color: tone(REGIONS[RESET_CATEGORIES[item.category].region].tone) }} />
              <span className="min-w-0 flex-1 truncate text-[13px] text-text">{item.title}</span>
              <span className="tabular text-[11px] text-text-faint">{item.minutes}m</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AdaptOffer({ commitmentId, name }: { commitmentId: string; name: string }) {
  const refresh = useMoRefresh();
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[20px] px-4 py-3" style={{ background: `color-mix(in oklab, ${tone('category-ai')} 12%, transparent)` }}>
      <Glyph name="sparkles" size={16} style={{ color: tone('category-ai') }} />
      <p className="min-w-0 flex-1 text-[13px] text-text">
        <span className="font-semibold">{name}</span> has been hard to fit in lately. Would a smaller target or a different time make it easier?
      </p>
      <Link href="/momentum/character#commitments" className="h-8 rounded-full bg-text px-3 text-xs font-semibold leading-8 text-ink">
        Adjust it
      </Link>
      <button type="button" aria-label="Not now" onClick={() => void mo.dismissAdapt(commitmentId).then(refresh)} className="text-text-faint hover:text-text">
        <X size={15} />
      </button>
    </div>
  );
}

function CheckIn() {
  const refresh = useMoRefresh();
  const toast = useToast();
  const [answers, setAnswers] = useState({ easy: '', hard: '', enjoyable: '' });
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel rounded-[22px] p-5">
      <h3 className="font-display text-[17px] font-semibold text-text">Two weeks in — how is it going?</h3>
      <p className="text-[13px] text-text-dim">Your answers shape what comes next. Write as much or as little as you like.</p>
      {reply ? (
        <div className="mt-3 space-y-3">
          <p className="whitespace-pre-line rounded-2xl bg-panel-raised/60 p-3 text-[14px] leading-relaxed text-text">{reply}</p>
          <button type="button" onClick={() => void refresh()} className="h-8 rounded-full bg-text px-4 text-xs font-semibold text-ink">
            Thanks
          </button>
        </div>
      ) : (
        <div className="mt-3 grid gap-2 md:grid-cols-3">
          {(
            [
              ['easy', 'What feels easy?'],
              ['hard', 'What feels difficult?'],
              ['enjoyable', 'What do you enjoy?'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="space-y-1">
              <span className="text-[11px] font-medium text-text-faint">{label}</span>
              <textarea value={answers[key]} onChange={(event) => setAnswers({ ...answers, [key]: event.target.value })} className="input min-h-16 py-2" />
            </label>
          ))}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void mo.checkIn(answers).then(
                (result) => setReply(result.reply),
                (error: Error) => (toast.error(error.message), setBusy(false)),
              );
            }}
            className="h-9 rounded-full bg-signal px-4 text-xs font-semibold text-ink md:col-span-3 md:justify-self-end"
          >
            {busy ? 'The Guide is thinking…' : 'Share with the Guide'}
          </button>
        </div>
      )}
    </section>
  );
}
