'use client';

import { useState } from 'react';
import clsx from 'clsx';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { COMPANION_SPECIES, DEFAULT_MISSION, REGIONS, REGION_IDS, STARTING_ROUTINE, type CompanionSpecies, type Region } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Glyph, tone } from '@/components/glyph';
import { CompanionFigure } from '@/components/mo/avatar';
import { World } from '@/components/mo/world';
import { useMoRefresh } from '@/components/mo/use-momentum';
import { useToast } from '@/components/ui/toast';

const FREE_TIME = ['Early morning', 'Morning', 'Lunch break', 'Evening', 'Late night', 'Weekends'];
const JOYS = ['Music', 'Walking', 'Cooking', 'Games', 'Reading', 'Drawing', 'Photography', 'Friends', 'Nature', 'Films', 'Sport', 'Building things'];
const REMINDERS = [
  { id: 'none', label: 'No reminders', blurb: 'I will open it when I want.' },
  { id: 'gentle', label: 'One gentle nudge a day', blurb: 'A friendly hello, never a guilt trip.' },
  { id: 'morning-evening', label: 'Morning and evening', blurb: 'Plan in the morning, reflect at night.' },
] as const;

/**
 * The first adventure (spec §15): six questions, a companion, and a small
 * starting routine — never twenty habits.
 */
export default function MomentumStart() {
  const router = useRouter();
  const refresh = useMoRefresh();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [identity, setIdentity] = useState('');
  const [focusAreas, setFocusAreas] = useState<Region[]>(['CAREER', 'MIND', 'KNOWLEDGE']);
  const [mission, setMission] = useState(DEFAULT_MISSION);
  const [ambition, setAmbition] = useState('');
  const [freeTime, setFreeTime] = useState<string[]>([]);
  const [joys, setJoys] = useState<string[]>([]);
  const [reminderStyle, setReminderStyle] = useState<(typeof REMINDERS)[number]['id']>('gentle');
  const [species, setSpecies] = useState<CompanionSpecies>('sprout');
  const [name, setName] = useState('Pip');
  const [busy, setBusy] = useState(false);
  const toggle = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value]);

  const finish = async () => {
    setBusy(true);
    try {
      await mo.onboard({ identity, focusAreas, ambition, yearlyMission: mission, freeTime, joys, reminderStyle, companion: { species, name: name.trim() || 'Pip' } });
      await refresh();
      router.replace('/momentum');
    } catch (error) {
      toast.error((error as Error).message);
      setBusy(false);
    }
  };

  const steps = [
    {
      title: 'Welcome to your adventure.',
      body: 'One year from now, become someone you are proud to be. Momentum turns real progress into a world that grows with you — and it never punishes a missed day.',
      content: <World regions={REGION_IDS.map((region, index) => ({ region, stage: [3, 2, 1, 2, 1][index]!, progress: 0.4 }))} hour={new Date().getHours()} compact />,
      valid: true,
    },
    {
      title: 'What kind of person would you like to become?',
      body: 'A sentence is plenty. You can change it any time.',
      content: <textarea autoFocus value={identity} onChange={(event) => setIdentity(event.target.value)} placeholder="Calm, skilled, healthy, and free to work from anywhere." className="input min-h-28 py-3 text-[15px]" />,
      valid: true,
    },
    {
      title: 'Which three areas matter most right now?',
      body: 'They get a little more attention in your daily adventure.',
      content: (
        <div className="grid gap-2 sm:grid-cols-2">
          {REGION_IDS.map((region) => {
            const spec = REGIONS[region];
            const on = focusAreas.includes(region);
            return (
              <button
                key={region}
                type="button"
                aria-pressed={on}
                onClick={() => setFocusAreas(on ? focusAreas.filter((entry) => entry !== region) : focusAreas.length >= 3 ? [...focusAreas.slice(1), region] : [...focusAreas, region])}
                className={clsx('flex items-center gap-3 rounded-2xl border p-3 text-left transition-colors', on ? 'border-transparent' : 'border-line hover:border-line-bright')}
                style={on ? { background: `color-mix(in oklab, ${tone(spec.tone)} 18%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${tone(spec.tone)} 60%, transparent)` } : undefined}
              >
                <Glyph name={spec.icon} size={20} style={{ color: tone(spec.tone) }} />
                <span>
                  <span className="block text-[14px] font-semibold text-text">{spec.name}</span>
                  <span className="block text-xs text-text-dim">{spec.blurb}</span>
                </span>
              </button>
            );
          })}
        </div>
      ),
      valid: focusAreas.length > 0,
    },
    {
      title: 'What is your biggest long-term ambition?',
      body: 'Your yearly mission is pre-filled with yours — rewrite it in your own words if you like.',
      content: (
        <div className="space-y-3">
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-text-faint">This year’s mission</span>
            <textarea value={mission} onChange={(event) => setMission(event.target.value)} className="input min-h-20 py-3 text-[15px]" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-text-faint">Anything bigger, further out? (optional)</span>
            <input value={ambition} onChange={(event) => setAmbition(event.target.value)} placeholder="Build my own product one day" className="input" />
          </label>
        </div>
      ),
      valid: mission.trim().length > 0,
    },
    {
      title: 'When do you usually have free time?',
      body: 'So suggestions fit your day.',
      content: <Chips options={FREE_TIME} value={freeTime} onToggle={(value) => setFreeTime(toggle(freeTime, value))} />,
      valid: true,
    },
    {
      title: 'What genuinely makes you happy?',
      body: 'Happiness Island will suggest more of it.',
      content: <Chips options={JOYS} value={joys} onToggle={(value) => setJoys(toggle(joys, value))} />,
      valid: true,
    },
    {
      title: 'What kind of reminders do you prefer?',
      body: 'Momentum never sends a guilt-trip notification.',
      content: (
        <div className="grid gap-2">
          {REMINDERS.map((option) => (
            <button key={option.id} type="button" aria-pressed={reminderStyle === option.id} onClick={() => setReminderStyle(option.id)} className={clsx('rounded-2xl border px-4 py-3 text-left', reminderStyle === option.id ? 'border-signal/60 bg-signal/10' : 'border-line hover:border-line-bright')}>
              <span className="block text-[14px] font-semibold text-text">{option.label}</span>
              <span className="block text-xs text-text-dim">{option.blurb}</span>
            </button>
          ))}
        </div>
      ),
      valid: true,
    },
    {
      title: 'Choose a companion.',
      body: 'It celebrates with you, and it is never sad when you miss a day.',
      content: (
        <div className="space-y-4">
          <div className="flex flex-wrap justify-center gap-3">
            {COMPANION_SPECIES.filter((option) => option !== 'dragon').map((option) => (
              <button key={option} type="button" aria-pressed={species === option} onClick={() => setSpecies(option)} className={clsx('rounded-3xl p-2 transition-colors', species === option ? 'bg-panel-raised ring-2 ring-signal' : 'hover:bg-panel')}>
                <CompanionFigure companion={{ species: option, name, accessory: null }} mood={species === option ? 'cheer' : 'happy'} size={84} bob={species === option} />
                <span className="block text-xs capitalize text-text-dim">{option}</span>
              </button>
            ))}
          </div>
          <label className="mx-auto block max-w-xs space-y-1.5 text-left">
            <span className="text-[12px] font-medium text-text-faint">Its name</span>
            <input value={name} onChange={(event) => setName(event.target.value)} maxLength={24} className="input text-center text-[15px]" />
          </label>
          <p className="text-center text-xs text-text-faint">A little dragon hatches at level 6.</p>
        </div>
      ),
      valid: true,
    },
    {
      title: 'Your first adventure is ready.',
      body: 'Five small commitments to start. Each has an Easy, Normal and Challenge version — on a low-energy day, Easy still counts.',
      content: (
        <ul className="grid gap-2">
          {STARTING_ROUTINE.map((seed) => (
            <li key={seed.name} className="panel flex items-center gap-3 rounded-2xl px-4 py-3">
              <Glyph name={seed.icon} size={18} style={{ color: tone(REGIONS[seed.region].tone) }} />
              <span className="min-w-0 flex-1">
                <span className="block text-[14px] font-semibold text-text">{seed.name}</span>
                <span className="block text-xs text-text-dim">
                  {seed.normal.text} · {seed.days.length === 7 ? 'daily' : seed.days.length === 5 ? 'weekdays' : 'weekly'}
                </span>
              </span>
              {seed.slot === 'main' ? <span className="rounded-full bg-signal/15 px-2 py-0.5 text-[11px] font-semibold text-signal">Main quest</span> : null}
            </li>
          ))}
        </ul>
      ),
      valid: true,
    },
  ];
  const current = steps[step]!;
  const last = step === steps.length - 1;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center py-6">
      <div className="mb-6 flex gap-1.5">
        {steps.map((_, index) => (
          <span key={index} className={clsx('h-1 flex-1 rounded-full transition-colors', index <= step ? 'bg-signal' : 'bg-line')} />
        ))}
      </div>
      <div key={step} className="mo-rise space-y-6">
        <div>
          <h1 className="font-display text-[30px] font-semibold leading-tight tracking-tight text-text">{current.title}</h1>
          <p className="mt-2 text-[15px] leading-relaxed text-text-dim">{current.body}</p>
        </div>
        {current.content}
      </div>
      <div className="mt-8 flex items-center gap-3">
        {step > 0 ? (
          <button type="button" onClick={() => setStep(step - 1)} className="inline-flex h-11 items-center gap-1.5 rounded-full px-4 text-[14px] text-text-dim hover:text-text">
            <ArrowLeft size={15} /> Back
          </button>
        ) : null}
        <button
          type="button"
          disabled={!current.valid || busy}
          onClick={() => (last ? void finish() : setStep(step + 1))}
          className="glow-signal ml-auto inline-flex h-12 items-center gap-2 rounded-full bg-signal px-7 text-[15px] font-semibold text-ink disabled:opacity-40"
        >
          {last ? (busy ? 'Starting…' : 'Begin my adventure') : step === 0 ? 'Let’s begin' : 'Continue'} <ArrowRight size={16} />
        </button>
      </div>
    </div>
  );
}

function Chips({ options, value, onToggle }: { options: string[]; value: string[]; onToggle: (value: string) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((option) => (
        <button key={option} type="button" aria-pressed={value.includes(option)} onClick={() => onToggle(option)} className={clsx('h-10 rounded-full px-4 text-[14px] transition-colors', value.includes(option) ? 'bg-text text-ink' : 'glass text-text hover:border-signal/60')}>
          {option}
        </button>
      ))}
    </div>
  );
}
