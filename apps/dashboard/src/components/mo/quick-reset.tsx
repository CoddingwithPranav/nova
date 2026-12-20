'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRight, Check, ExternalLink, Pause, Play, RefreshCw, RotateCcw, X } from 'lucide-react';
import { REGIONS, RESET_CATEGORIES, RESET_FEELINGS, isSafeLink, type ResetCategory, type ResetDto, type ResetFeeling } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { Glyph, tone } from '../glyph';
import { useToast } from '../ui/toast';
import { useCelebrate, useMoRefresh } from './use-momentum';

interface OpenOptions {
  category?: ResetCategory;
  feeling?: ResetFeeling;
  /** Open an existing activity straight into its session (a discovery replayed). */
  reset?: ResetDto;
}

const QuickResetContext = createContext<(options?: OpenOptions) => void>(() => undefined);

export function useQuickReset() {
  return useContext(QuickResetContext);
}

export function QuickResetProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<OpenOptions | null>(null);
  const open = useCallback((next?: OpenOptions) => setOptions(next ?? {}), []);
  return (
    <QuickResetContext.Provider value={open}>
      {children}
      {options ? <QuickReset initial={options} onClose={() => setOptions(null)} /> : null}
    </QuickResetContext.Provider>
  );
}

type Step = 'ask' | 'preparing' | 'recommend' | 'session' | 'done';

/**
 * Quick Reset AI. One tap → the Guide understands the moment → one activity
 * → start. Nothing here needs typing; every choice can be skipped. It is a
 * practical activity guide, not a therapist.
 */
function QuickReset({ initial, onClose }: { initial: OpenOptions; onClose: () => void }) {
  const toast = useToast();
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const [step, setStep] = useState<Step>(initial.reset ? 'session' : initial.category ? 'preparing' : 'ask');
  const [feeling, setFeeling] = useState<ResetFeeling | undefined>(initial.feeling);
  const [minutes, setMinutes] = useState<2 | 5 | 10>(5);
  const [energy, setEnergy] = useState<'low' | 'medium' | 'high' | undefined>();
  const [reset, setReset] = useState<ResetDto | null>(initial.reset ?? null);
  const startedAt = useRef<number>(0);

  const prepare = useCallback(
    async (overrides: { replacing?: string; category?: ResetCategory } = {}) => {
      setStep('preparing');
      try {
        const next = await mo.quickReset({ feeling, minutes, energy, category: overrides.category ?? initial.category, replacing: overrides.replacing });
        setReset(next);
        setStep('recommend');
      } catch (error) {
        toast.error((error as Error).message);
        setStep('ask');
      }
    },
    [feeling, minutes, energy, initial.category, toast],
  );

  // Opened on a category (Learn Something, Focus With Me): prepare at once.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    if (initial.category && !initial.reset) void prepare();
  }, [initial, prepare]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const start = async () => {
    if (!reset) return;
    startedAt.current = Date.now();
    setStep('session');
    void mo.startReset(reset.id).catch(() => undefined);
  };

  const finish = async (helpful: 'yes' | 'little' | 'no' | undefined, correct?: number) => {
    if (!reset) return;
    const spent = startedAt.current ? Math.max(1, Math.round((Date.now() - startedAt.current) / 60_000)) : reset.minutes;
    try {
      const result = await mo.completeReset(reset.id, { helpful, minutes: Math.min(spent, reset.minutes * 3), correct });
      celebrate(result.celebration);
      void refresh();
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };

  const region = reset ? REGIONS[reset.region] : null;
  return (
    <div className="fixed inset-0 z-[65] flex flex-col overflow-y-auto" style={{ background: `radial-gradient(120% 90% at 50% 0%, color-mix(in oklab, ${tone(region?.tone ?? 'category-ai')} 22%, var(--color-ink)), var(--color-ink) 70%)` }} role="dialog" aria-label="Quick Reset">
      <div className="flex items-center gap-3 px-5 pt-5">
        <span className="font-display text-[15px] font-semibold text-text">Quick Reset</span>
        <button type="button" onClick={onClose} aria-label="Close" className="glass ml-auto flex size-10 items-center justify-center rounded-full text-text-dim hover:text-text">
          <X size={17} />
        </button>
      </div>
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-5 py-8">
        {step === 'ask' ? (
          <Ask feeling={feeling} setFeeling={setFeeling} minutes={minutes} setMinutes={setMinutes} energy={energy} setEnergy={setEnergy} onGo={() => void prepare()} />
        ) : step === 'preparing' ? (
          <Preparing />
        ) : step === 'recommend' && reset ? (
          <Recommend reset={reset} onStart={() => void start()} onAnother={() => void prepare({ replacing: reset.id })} onAlternative={(category) => void prepare({ replacing: reset.id, category })} />
        ) : step === 'session' && reset ? (
          <Session reset={reset} onFinish={() => setStep('done')} />
        ) : step === 'done' && reset ? (
          <Done reset={reset} onFinish={finish} />
        ) : null}
      </div>
    </div>
  );
}

function Ask({
  feeling,
  setFeeling,
  minutes,
  setMinutes,
  energy,
  setEnergy,
  onGo,
}: {
  feeling?: ResetFeeling;
  setFeeling: (value: ResetFeeling | undefined) => void;
  minutes: 2 | 5 | 10;
  setMinutes: (value: 2 | 5 | 10) => void;
  energy?: 'low' | 'medium' | 'high';
  setEnergy: (value: 'low' | 'medium' | 'high' | undefined) => void;
  onGo: () => void;
}) {
  return (
    <div className="mo-rise space-y-8 text-center">
      <div>
        <h1 className="font-display text-[34px] font-semibold leading-tight tracking-tight text-text sm:text-[40px]">Let’s find a better next action.</h1>
        <p className="mt-2 text-[15px] text-text-dim">Tap one if it fits — or skip straight ahead.</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {RESET_FEELINGS.map((option) => (
          <button
            key={option.key}
            type="button"
            aria-pressed={feeling === option.key}
            onClick={() => setFeeling(feeling === option.key ? undefined : option.key)}
            className={clsx('h-11 rounded-full px-4 text-[14px] transition-colors', feeling === option.key ? 'bg-text text-ink' : 'glass text-text hover:border-signal/60')}
          >
            {option.label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-6 text-[13px] text-text-dim">
        <div className="flex items-center gap-2">
          <span>Time</span>
          {([2, 5, 10] as const).map((value) => (
            <button key={value} type="button" aria-pressed={minutes === value} onClick={() => setMinutes(value)} className={clsx('h-9 w-12 rounded-full', minutes === value ? 'bg-panel-raised font-semibold text-text ring-1 ring-line-bright' : 'text-text-dim hover:text-text')}>
              {value}m
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <span>Energy</span>
          {(['low', 'medium', 'high'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={energy === value} onClick={() => setEnergy(energy === value ? undefined : value)} className={clsx('h-9 rounded-full px-3 capitalize', energy === value ? 'bg-panel-raised font-semibold text-text ring-1 ring-line-bright' : 'text-text-dim hover:text-text')}>
              {value}
            </button>
          ))}
        </div>
      </div>
      <button type="button" onClick={onGo} className="glow-signal mx-auto inline-flex h-14 items-center gap-2 rounded-full bg-signal px-8 text-[16px] font-semibold text-ink transition-transform active:scale-[0.98]">
        {feeling ? 'Find my next action' : 'Just give me one'} <ArrowRight size={18} />
      </button>
    </div>
  );
}

/** While the Guide prepares — itself a small reset: breathe with the circle. */
function Preparing() {
  return (
    <div className="mo-rise flex flex-col items-center gap-8 text-center">
      <BreathingCircle pattern={[4, 0, 6, 0]} size={180} />
      <div>
        <p className="font-display text-[22px] font-semibold text-text">Preparing your next adventure…</p>
        <p className="mt-1 text-[14px] text-text-dim">Breathe with the circle while it’s made for you.</p>
      </div>
    </div>
  );
}

function Recommend({ reset, onStart, onAnother, onAlternative }: { reset: ResetDto; onStart: () => void; onAnother: () => void; onAlternative: (category: ResetCategory) => void }) {
  const category = RESET_CATEGORIES[reset.category];
  const region = REGIONS[reset.region];
  return (
    <div className="mo-rise space-y-6">
      <div className="text-center text-[13px] font-medium" style={{ color: tone(region.tone) }}>
        Your next adventure
      </div>
      <article className="panel rounded-[28px] p-6 sm:p-8">
        <div className="flex items-center gap-3">
          <span className="flex size-12 items-center justify-center rounded-2xl" style={{ background: `color-mix(in oklab, ${tone(region.tone)} 20%, transparent)` }}>
            <Glyph name={category.icon} size={22} style={{ color: tone(region.tone) }} />
          </span>
          <div className="text-[13px] text-text-dim">
            {reset.minutes} minutes · {region.name}
            <div className="text-[11px] text-text-faint">{category.label}</div>
          </div>
        </div>
        <h2 className="mt-5 font-display text-[28px] font-semibold leading-tight tracking-tight text-text sm:text-[32px]">{reset.title}</h2>
        <p className="mt-3 text-[15px] leading-relaxed text-text-dim">{reset.why}</p>
        <ol className="mt-5 space-y-1.5">
          {reset.steps.slice(0, 4).map((stepText, index) => (
            <li key={index} className="flex gap-3 text-[14px] text-text-dim">
              <span className="tabular mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-panel-raised text-[11px] font-semibold text-text">{index + 1}</span>
              {stepText}
            </li>
          ))}
        </ol>
        <div className="mt-7 flex flex-wrap items-center gap-3">
          <button type="button" onClick={onStart} className="glow-signal inline-flex h-12 items-center gap-2 rounded-full bg-signal px-7 text-[15px] font-semibold text-ink transition-transform active:scale-[0.98]" autoFocus>
            <Play size={16} fill="currentColor" /> Start now
          </button>
          <button type="button" onClick={onAnother} className="inline-flex h-12 items-center gap-2 rounded-full px-4 text-[14px] text-text-dim hover:text-text">
            <RefreshCw size={15} /> Another idea
          </button>
        </div>
      </article>
      {reset.alternative ? (
        <button type="button" onClick={() => onAlternative(reset.alternative!.category)} className="mx-auto flex items-center gap-2 text-[13px] text-text-dim hover:text-text">
          Alternative: <span className="text-text">{reset.alternative.title}</span> · {reset.alternative.minutes} min <ArrowRight size={13} />
        </button>
      ) : null}
      {reset.source === 'library' ? <p className="text-center text-[11px] text-text-faint">The Guide is busy, so this one is from the library.</p> : null}
    </div>
  );
}

function Session({ reset, onFinish }: { reset: ResetDto; onFinish: () => void }) {
  const region = REGIONS[reset.region];
  const [active, setActive] = useState(0);
  const total = reset.timerSeconds ?? reset.minutes * 60;
  const [left, setLeft] = useState(total);
  const [running, setRunning] = useState(reset.category !== 'learn');
  useEffect(() => {
    if (!running || left <= 0) return;
    const timer = window.setTimeout(() => setLeft((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [running, left]);
  const mm = String(Math.floor(Math.max(0, left) / 60));
  const ss = String(Math.max(0, left) % 60).padStart(2, '0');

  return (
    <div className="mo-rise space-y-6">
      <div className="flex items-center gap-3">
        <Glyph name={RESET_CATEGORIES[reset.category].icon} size={18} style={{ color: tone(region.tone) }} />
        <h2 className="min-w-0 flex-1 font-display text-[22px] font-semibold leading-tight text-text">{reset.title}</h2>
        <div className="glass flex items-center gap-2 rounded-full py-1 pl-4 pr-1">
          <span className="tabular text-[17px] font-semibold text-text">
            {mm}:{ss}
          </span>
          <button type="button" aria-label={running ? 'Pause timer' : 'Start timer'} onClick={() => setRunning((was) => !was)} className="flex size-8 items-center justify-center rounded-full bg-panel-raised text-text">
            {running ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button type="button" aria-label="Reset timer" onClick={() => setLeft(total)} className="flex size-8 items-center justify-center rounded-full text-text-faint hover:text-text">
            <RotateCcw size={13} />
          </button>
        </div>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-line">
        <div className="h-full rounded-full transition-[width] duration-1000 ease-linear" style={{ width: `${((total - Math.max(0, left)) / total) * 100}%`, background: tone(region.tone) }} />
      </div>

      {reset.lesson ? <Lesson reset={reset} /> : null}

      {reset.category === 'mind' && !reset.lesson ? (
        <div className="flex justify-center py-2">
          <BreathingCircle pattern={[4, 2, 6, 1]} size={160} />
        </div>
      ) : null}

      <ol className="space-y-2">
        {reset.steps.map((stepText, index) => (
          <li key={index}>
            <button
              type="button"
              onClick={() => setActive(index + 1)}
              className={clsx('flex w-full gap-3 rounded-2xl px-4 py-3 text-left transition-colors', index < active ? 'bg-panel/40 text-text-faint' : index === active ? 'panel text-text' : 'text-text-dim hover:bg-panel/40')}
            >
              <span className={clsx('tabular mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold', index < active ? 'text-ink' : 'bg-panel-raised text-text')} style={index < active ? { background: tone(region.tone) } : undefined}>
                {index < active ? <Check size={13} strokeWidth={3} /> : index + 1}
              </span>
              <span className={clsx('text-[15px] leading-relaxed', index < active && 'line-through decoration-text-faint/50')}>{stepText}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="flex justify-center pt-2">
        <button type="button" onClick={onFinish} className="inline-flex h-12 items-center gap-2 rounded-full bg-text px-7 text-[15px] font-semibold text-ink">
          <Check size={16} strokeWidth={3} /> I did it
        </button>
      </div>
    </div>
  );
}

/** Learn With Me: explain, example, questions (answer revealed on tap), a small challenge, a source. */
function Lesson({ reset }: { reset: ResetDto }) {
  const lesson = reset.lesson!;
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [picked, setPicked] = useState<Record<number, string>>({});
  return (
    <div className="space-y-4">
      <section className="panel rounded-[22px] p-5">
        <div className="text-[11px] font-medium text-text-faint">The idea</div>
        <p className="mt-1.5 whitespace-pre-line text-[15px] leading-relaxed text-text">{lesson.explanation}</p>
      </section>
      <section className="panel rounded-[22px] p-5">
        <div className="text-[11px] font-medium text-text-faint">An example</div>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap font-sans text-[14px] leading-relaxed text-text-dim">{lesson.example}</pre>
      </section>
      {lesson.questions.length ? (
        <section className="panel space-y-4 rounded-[22px] p-5">
          <div className="text-[11px] font-medium text-text-faint">Check yourself — answer before you look</div>
          {lesson.questions.map((question, index) => (
            <div key={index} className="space-y-2">
              <p className="text-[14px] font-medium text-text">
                {index + 1}. {question.question}
              </p>
              {question.choices?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {question.choices.map((choice) => {
                    const chosen = picked[index] === choice;
                    const right = choice === question.answer;
                    return (
                      <button
                        key={choice}
                        type="button"
                        onClick={() => (setPicked({ ...picked, [index]: choice }), setRevealed(new Set([...revealed, index])))}
                        className={clsx('rounded-full px-3 py-1.5 text-[13px] transition-colors', revealed.has(index) && right ? 'bg-state-completed/20 text-text ring-1 ring-state-completed/60' : chosen ? 'bg-state-cancelled/20 text-text ring-1 ring-state-cancelled/60' : 'border border-line text-text-dim hover:text-text')}
                      >
                        {choice}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {revealed.has(index) ? (
                <p className="text-[13px] text-text-dim">
                  <span className="font-semibold text-state-completed">Answer:</span> {question.answer}
                </p>
              ) : (
                <button type="button" onClick={() => setRevealed(new Set([...revealed, index]))} className="text-[12px] text-text-faint hover:text-signal">
                  Show the answer
                </button>
              )}
            </div>
          ))}
        </section>
      ) : null}
      {lesson.challenge ? (
        <section className="rounded-[22px] p-5" style={{ background: `color-mix(in oklab, ${tone('state-cancelled')} 12%, transparent)` }}>
          <div className="text-[11px] font-medium" style={{ color: tone('state-cancelled') }}>
            Your small challenge
          </div>
          <p className="mt-1.5 text-[15px] leading-relaxed text-text">{lesson.challenge}</p>
        </section>
      ) : null}
      {lesson.source && isSafeLink(lesson.source.url) ? (
        <a href={lesson.source.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1.5 text-[12px] text-text-faint hover:text-signal">
          <ExternalLink size={12} /> Learn more: {lesson.source.title}
        </a>
      ) : null}
    </div>
  );
}

function Done({ reset, onFinish }: { reset: ResetDto; onFinish: (helpful: 'yes' | 'little' | 'no' | undefined, correct?: number) => void }) {
  const [correct, setCorrect] = useState<number | undefined>();
  const questions = reset.lesson?.questions.length ?? 0;
  return (
    <div className="mo-rise space-y-8 text-center">
      <div>
        <h2 className="font-display text-[32px] font-semibold text-text">Well done.</h2>
        <p className="mt-2 text-[15px] text-text-dim">You chose something on purpose. That counts.</p>
      </div>
      {questions ? (
        <div className="space-y-2">
          <p className="text-[14px] text-text">How many questions did you get right?</p>
          <div className="flex justify-center gap-2">
            {Array.from({ length: questions + 1 }, (_, index) => (
              <button key={index} type="button" aria-pressed={correct === index} onClick={() => setCorrect(index)} className={clsx('tabular size-11 rounded-full text-[15px]', correct === index ? 'bg-text font-semibold text-ink' : 'glass text-text')}>
                {index}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="space-y-3">
        <p className="text-[15px] text-text">Was this helpful?</p>
        <div className="flex flex-wrap justify-center gap-2">
          {(
            [
              ['yes', 'Yes'],
              ['little', 'A little'],
              ['no', 'Not really'],
            ] as const
          ).map(([value, label]) => (
            <button key={value} type="button" onClick={() => onFinish(value, correct)} className="glass h-12 rounded-full px-6 text-[15px] text-text hover:border-signal/60">
              {label}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => onFinish(undefined, correct)} className="text-[12px] text-text-faint hover:text-text-dim">
          Skip
        </button>
      </div>
    </div>
  );
}

/** A breathing circle: grows on the in-breath, holds, shrinks on the out-breath. Words say which. */
export function BreathingCircle({ pattern, size = 200, label = true }: { pattern: readonly [number, number, number, number]; size?: number; label?: boolean }) {
  const [phase, setPhase] = useState(0);
  const phases = ['Breathe in', 'Hold', 'Breathe out', 'Hold'] as const;
  useEffect(() => {
    let index = 0;
    let timer: number;
    const next = () => {
      // Skip phases of zero seconds.
      do index = (index + 1) % 4;
      while (pattern[index] === 0);
      setPhase(index);
      timer = window.setTimeout(next, pattern[index]! * 1000);
    };
    setPhase(0);
    timer = window.setTimeout(next, pattern[0] * 1000);
    return () => window.clearTimeout(timer);
  }, [pattern]);
  const big = phase === 0 || phase === 1;
  const duration = pattern[phase]!;
  return (
    <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
      <div
        className="absolute rounded-full"
        style={{
          width: size,
          height: size,
          transform: `scale(${big ? 1 : 0.55})`,
          transition: `transform ${duration}s cubic-bezier(0.45, 0, 0.55, 1)`,
          background: `radial-gradient(circle, color-mix(in oklab, var(--color-category-ai) 55%, transparent), color-mix(in oklab, var(--color-signal) 18%, transparent) 70%, transparent)`,
        }}
      />
      <div
        className="absolute rounded-full border"
        style={{
          width: size * 0.55,
          height: size * 0.55,
          borderColor: 'color-mix(in oklab, var(--color-text) 30%, transparent)',
        }}
      />
      {label ? <span className="relative font-display text-[15px] font-semibold text-text">{phases[phase]}</span> : null}
    </div>
  );
}
