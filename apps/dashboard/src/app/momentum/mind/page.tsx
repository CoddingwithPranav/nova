'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { Check, ExternalLink, Pause, Play, Plus, Trash2, Volume2, VolumeX, X } from 'lucide-react';
import { FOCUS_SHIELD_PRESETS, MEDITATIONS, MIND_CHALLENGES, REGIONS, meditationJourneyMinutes, type MeditationSpec } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { usePauseChoose } from '@/components/mo/pause-choose';
import { BreathingCircle } from '@/components/mo/quick-reset';
import { useCelebrate, useMoRefresh } from '@/components/mo/use-momentum';
import { todayKey } from '@/components/wb/use-workboard';

const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** Mind Valley: the sanctuary, Pause & Choose, Focus Shield and the quiet challenges (spec §6). */
export default function MindPage() {
  const pause = usePauseChoose();
  const history = useQuery({ queryKey: ['mo', 'meditations'], queryFn: mo.meditations });
  const [session, setSession] = useState<MeditationSpec | null>(null);
  const journey = meditationJourneyMinutes(history.data?.dayIndex ?? 0);
  return (
    <div className="space-y-6">
      <section className="relative overflow-hidden rounded-[28px] p-6 sm:p-8" style={{ background: `radial-gradient(120% 120% at 80% 0%, color-mix(in oklab, ${tone(REGIONS.MIND.tone)} 30%, var(--color-panel)), var(--color-panel) 70%)` }}>
        <div className="flex flex-wrap items-center gap-6">
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-[28px] font-semibold text-text">Meditation sanctuary</h2>
            <p className="mt-1 max-w-lg text-[14px] text-text-dim">
              Your journey suggests <span className="font-semibold text-text">{journey} minutes</span> today. {history.data ? `${history.data.total} sessions · ${history.data.totalMinutes} minutes so far.` : ''}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" onClick={() => setSession({ ...MEDITATIONS.find((entry) => entry.key === 'breathing')!, minutes: journey })} className="glow-signal inline-flex h-11 items-center gap-2 rounded-full bg-signal px-5 text-[14px] font-semibold text-ink">
                <Play size={15} fill="currentColor" /> Begin {journey}-minute session
              </button>
              <button type="button" onClick={pause} className="glass inline-flex h-11 items-center gap-2 rounded-full px-5 text-[14px] text-text">
                <Pause size={15} /> Pause & Choose
              </button>
            </div>
          </div>
          <BreathingCircle pattern={[4, 1, 6, 1]} size={150} label={false} />
        </div>
      </section>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {MEDITATIONS.map((meditation) => (
          <button key={meditation.key} type="button" onClick={() => setSession(meditation)} className="panel group flex items-start gap-3 rounded-[22px] p-4 text-left transition-colors hover:border-line-bright">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl" style={{ background: `color-mix(in oklab, ${tone(REGIONS.MIND.tone)} 18%, transparent)` }}>
              <Glyph name="flower-2" size={18} style={{ color: tone(REGIONS.MIND.tone) }} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="text-[14px] font-semibold text-text">{meditation.title}</span>
                <span className="tabular ml-auto text-[11px] text-text-faint">{meditation.minutes} min</span>
              </span>
              <span className="block text-[12px] text-text-dim">{meditation.blurb}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <FocusShield />
        <Challenges />
      </div>

      {session ? <Session meditation={session} onClose={() => setSession(null)} onDone={() => void history.refetch()} /> : null}
    </div>
  );
}

/** Soft noise from the browser itself — rain, ocean or wind — so the sanctuary needs no files. */
function useAmbient(kind: 'rain' | 'ocean' | 'wind' | 'off') {
  const context = useRef<AudioContext | null>(null);
  useEffect(() => {
    if (kind === 'off') return;
    const audio = new AudioContext();
    context.current = audio;
    const buffer = audio.createBuffer(1, audio.sampleRate * 4, audio.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < data.length; i += 1) {
      const white = Math.random() * 2 - 1;
      last = kind === 'rain' ? white * 0.6 : (last + 0.02 * white) / 1.02;
      data[i] = kind === 'rain' ? last : last * 3.5;
    }
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const filter = audio.createBiquadFilter();
    filter.type = kind === 'rain' ? 'highpass' : 'lowpass';
    filter.frequency.value = kind === 'rain' ? 900 : kind === 'ocean' ? 500 : 900;
    const gain = audio.createGain();
    gain.gain.value = kind === 'rain' ? 0.08 : 0.25;
    if (kind === 'ocean') {
      const lfo = audio.createOscillator();
      const depth = audio.createGain();
      lfo.frequency.value = 0.1;
      depth.gain.value = 0.18;
      lfo.connect(depth).connect(gain.gain);
      lfo.start();
    }
    source.connect(filter).connect(gain).connect(audio.destination);
    source.start();
    return () => void audio.close();
  }, [kind]);
}

function Session({ meditation, onClose, onDone }: { meditation: MeditationSpec; onClose: () => void; onDone: () => void }) {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const toast = useToast();
  const [minutes, setMinutes] = useState(meditation.minutes);
  const [running, setRunning] = useState(false);
  const [left, setLeft] = useState(meditation.minutes * 60);
  const [sound, setSound] = useState<'rain' | 'ocean' | 'wind' | 'off'>('off');
  const [finished, setFinished] = useState(false);
  useAmbient(running ? sound : 'off');
  useEffect(() => setLeft(minutes * 60), [minutes]);
  useEffect(() => {
    if (!running) return;
    if (left <= 0) {
      setRunning(false);
      setFinished(true);
      void mo.meditate(meditation.key, minutes).then(
        (result) => (celebrate(result.celebration), refresh(), onDone()),
        (error: Error) => toast.error(error.message),
      );
      return;
    }
    const timer = window.setTimeout(() => setLeft((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [running, left]);
  const elapsed = minutes * 60 - left;
  const line = meditation.script[Math.min(meditation.script.length - 1, Math.floor((elapsed / (minutes * 60)) * meditation.script.length))]!;
  const finishEarly = () => {
    const done = Math.max(1, Math.round(elapsed / 60));
    setRunning(false);
    setFinished(true);
    void mo.meditate(meditation.key, done).then((result) => (celebrate(result.celebration), refresh(), onDone()));
  };
  return (
    <div className="fixed inset-0 z-[66] flex flex-col bg-ink" style={{ background: `radial-gradient(100% 80% at 50% 30%, color-mix(in oklab, ${tone(REGIONS.MIND.tone)} 22%, var(--color-ink)), var(--color-ink) 75%)` }} role="dialog" aria-label={meditation.title}>
      <div className="flex items-center gap-3 px-5 pt-5">
        <span className="font-display text-[15px] font-semibold text-text">{meditation.title}</span>
        <button type="button" onClick={onClose} aria-label="Close" className="glass ml-auto flex size-10 items-center justify-center rounded-full text-text-dim">
          <X size={17} />
        </button>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-8 px-5 text-center">
        {finished ? (
          <div className="mo-rise space-y-4">
            <Check size={40} className="mx-auto" style={{ color: tone(REGIONS.MIND.tone) }} />
            <h2 className="font-display text-[30px] font-semibold text-text">Well rested.</h2>
            <p className="text-[15px] text-text-dim">Notice how you feel now. Carry a little of it into what comes next.</p>
            <button type="button" onClick={onClose} className="h-12 rounded-full bg-text px-8 text-[15px] font-semibold text-ink">
              Done
            </button>
          </div>
        ) : (
          <>
            <BreathingCircle pattern={meditation.breath} size={240} />
            <p className="min-h-14 max-w-md font-display text-[19px] leading-relaxed text-text">{running ? line : meditation.blurb}</p>
            <div className="tabular font-display text-[34px] font-semibold text-text">
              {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
            </div>
            {!running && elapsed === 0 ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {[1, 3, 5, 7, 10, 15].map((value) => (
                  <button key={value} type="button" aria-pressed={minutes === value} onClick={() => setMinutes(value)} className={clsx('tabular h-9 w-12 rounded-full text-[13px]', minutes === value ? 'bg-text font-semibold text-ink' : 'glass text-text')}>
                    {value}m
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-3">
              <div className="glass flex items-center gap-0.5 rounded-full p-1">
                {(['off', 'rain', 'ocean', 'wind'] as const).map((option) => (
                  <button key={option} type="button" aria-pressed={sound === option} onClick={() => setSound(option)} className={clsx('inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs capitalize', sound === option ? 'bg-panel-raised text-text' : 'text-text-dim')}>
                    {option === 'off' ? <VolumeX size={12} /> : <Volume2 size={12} />}
                    {option}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex gap-3">
              <button type="button" onClick={() => setRunning((was) => !was)} className="inline-flex h-12 items-center gap-2 rounded-full bg-text px-8 text-[15px] font-semibold text-ink">
                {running ? <Pause size={16} /> : <Play size={16} fill="currentColor" />} {running ? 'Pause' : elapsed ? 'Resume' : 'Begin'}
              </button>
              {elapsed > 30 ? (
                <button type="button" onClick={finishEarly} className="h-12 rounded-full px-5 text-[14px] text-text-dim hover:text-text">
                  Finish here
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function FocusShield() {
  const toast = useToast();
  const shields = useQuery({ queryKey: ['mo', 'shields'], queryFn: mo.shields });
  const list = shields.data ?? [];
  const add = (preset: (typeof FOCUS_SHIELD_PRESETS)[number]) =>
    mo.createShield({ name: preset.name, kind: preset.kind, start: preset.start, end: preset.end, days: preset.days, steps: preset.steps }).then(
      () => shields.refetch(),
      (error: Error) => toast.error(error.message),
    );
  return (
    <section className="panel rounded-[24px] p-5">
      <h2 className="font-display text-[18px] font-semibold text-text">Focus Shield</h2>
      <p className="text-[12px] text-text-faint">Your own protection routines. Private — nobody is watching, including Momentum.</p>
      <ul className="mt-3 space-y-2">
        {list.map((shield) => (
          <li key={shield.id} className={clsx('rounded-2xl border px-3 py-2.5', shield.active ? 'border-line-bright/60 bg-panel-raised/40' : 'border-line opacity-60')}>
            <div className="flex items-center gap-2">
              <Glyph name="target" size={14} style={{ color: tone(REGIONS.MIND.tone) }} />
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-text">{shield.name}</span>
              <span className="tabular text-[11px] text-text-faint">
                {shield.start}–{shield.end}
              </span>
              <button type="button" onClick={() => void mo.updateShield(shield.id, { active: !shield.active }).then(() => shields.refetch())} className="text-[11px] text-text-dim hover:text-signal">
                {shield.active ? 'Pause' : 'Turn on'}
              </button>
              <button type="button" aria-label="Delete shield" onClick={() => void mo.deleteShield(shield.id).then(() => shields.refetch())} className="text-text-faint hover:text-state-failed">
                <Trash2 size={13} />
              </button>
            </div>
            <div className="mt-1 flex gap-0.5">
              {DAYS.map((day, index) => (
                <span key={index} className={clsx('flex size-5 items-center justify-center rounded-full text-[10px]', shield.days.includes(index) ? 'bg-signal/20 text-text' : 'text-text-faint')}>
                  {day}
                </span>
              ))}
            </div>
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[12px] text-text-dim">
              {shield.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {FOCUS_SHIELD_PRESETS.filter((preset) => !list.some((shield) => shield.kind === preset.kind)).map((preset) => (
          <button key={preset.kind} type="button" onClick={() => void add(preset)} className="inline-flex h-8 items-center gap-1 rounded-full border border-line px-3 text-xs text-text-dim hover:border-signal/60 hover:text-text">
            <Plus size={12} /> {preset.name}
          </button>
        ))}
      </div>
      <p className="mt-3 flex items-center gap-1.5 text-[11px] text-text-faint">
        <ExternalLink size={11} /> On your phone: Settings → Digital Wellbeing → Focus mode or Bedtime mode applies these for real.
      </p>
    </section>
  );
}

function Challenges() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const done = useQuery({ queryKey: ['mo', 'challenges'], queryFn: mo.challenges });
  const today = todayKey();
  const isDone = (key: string) => (done.data ?? []).some((entry) => entry.key === key && entry.date === today);
  return (
    <section className="panel rounded-[24px] p-5">
      <h2 className="font-display text-[18px] font-semibold text-text">Mental strength challenges</h2>
      <p className="text-[12px] text-text-faint">Optional. They build awareness, not suppression.</p>
      <ul className="mt-3 space-y-1.5">
        {MIND_CHALLENGES.map((challenge) => {
          const complete = isDone(challenge.key);
          return (
            <li key={challenge.key}>
              <button
                type="button"
                disabled={complete}
                onClick={() => void mo.answer(challenge.key).then((result) => (celebrate(result.celebration), done.refetch(), refresh()))}
                className={clsx('flex w-full items-start gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors', complete ? 'bg-panel-raised/40' : 'hover:bg-panel-raised/50')}
              >
                <span className={clsx('mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border', complete ? 'border-transparent text-ink' : 'border-line-bright')} style={complete ? { background: tone(REGIONS.MIND.tone) } : undefined}>
                  {complete ? <Check size={12} strokeWidth={3} /> : null}
                </span>
                <span className="min-w-0">
                  <span className={clsx('block text-[13px]', complete ? 'text-text-dim' : 'text-text')}>{challenge.title}</span>
                  <span className="block text-[11px] text-text-faint">{challenge.detail}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
