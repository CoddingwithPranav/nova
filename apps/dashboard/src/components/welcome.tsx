'use client';

import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  Clapperboard,
  Cpu,
  FileText,
  FormInput,
  Lightbulb,
  ListChecks,
  RotateCcw,
  Smartphone,
  Sparkles,
  Volume2,
  VolumeX,
  Workflow,
} from 'lucide-react';
import type { NovaState } from '@homelab/nova-visual';
import { Orb } from './nova/orb';
import { useWelcomeMusic } from './welcome-sound';

/**
 * The welcome: what this lab is, shown once to a browser the first time it
 * signs in. Six short steps over the real orb — the WebGL hologram that is
 * Nova, drawn transparent so the page's own light runs through it — and each
 * step moves her into a different state, so the animation is Nova herself
 * rather than decoration around her. Every illustration is built from the
 * app's own parts: glass pills, node tiles, state colours.
 */

const KEY = 'homelab.welcome.seen';
const SOUND_KEY = 'homelab.welcome.sound';
const EVENT = 'homelab:welcome';

/** Whether this browser has seen the welcome; false on the server so the first paint never flashes it. */
export function useWelcomeSeen(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener(EVENT, onChange);
      return () => window.removeEventListener(EVENT, onChange);
    },
    () => {
      try {
        return window.localStorage.getItem(KEY) === '1';
      } catch {
        return true; // Storage blocked: never trap a person in a tour.
      }
    },
    () => true,
  );
}

export function setWelcomeSeen(seen: boolean): void {
  try {
    if (seen) window.localStorage.setItem(KEY, '1');
    else window.localStorage.removeItem(KEY);
  } catch {
    // Not remembered; the tour simply shows again next time.
  }
  window.dispatchEvent(new Event(EVENT));
}

interface Step {
  title: string;
  body: string;
  orb: NovaState;
  art: ReactNode;
}

const STEPS: Step[] = [
  {
    title: 'Meet Nova',
    body: 'Ask in plain words. She finds the right tool, runs it, and shows you what she made — on the web, or by voice on your phone.',
    orb: 'speaking',
    art: <AskArt />,
  },
  {
    title: 'One tool, everywhere',
    body: 'Add a tool once and it is a form you can run, a node for automations, a job the lab schedules and something Nova can use.',
    orb: 'thinking',
    art: <ToolArt />,
  },
  {
    title: 'Automations that run themselves',
    body: 'Connect tools into a graph, put it on a schedule, and every node runs as a job — retried, paced and kept in history.',
    orb: 'working',
    art: <FlowArt />,
  },
  {
    title: 'From an idea to a video',
    body: 'Research finds the ideas, Nova writes the script, scenes are rendered, and the result waits on your phone for a yes.',
    orb: 'listening',
    art: <IdeaArt />,
  },
  {
    title: 'Built to keep going',
    body: 'Work is admitted against the machine’s real capacity. An outage parks a job instead of failing it, and a lost worker is retried.',
    orb: 'working',
    art: <MachineArt />,
  },
  {
    title: 'You’re set',
    body: 'Everything lives behind the grid in the top bar. Nova is on the Overview whenever you want her.',
    orb: 'idle',
    art: null,
  },
];

export function Welcome({ onDone }: { onDone: () => void }) {
  const [index, setIndex] = useState(0);
  const step = STEPS[index]!;
  // The music, on unless this browser turned it off; reduced motion starts it off.
  const [sound, setSound] = useState(true);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(SOUND_KEY);
      if (stored) setSound(stored === 'on');
      else if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) setSound(false);
    } catch {
      // Storage blocked: the default stands.
    }
  }, []);
  const toggleSound = () =>
    setSound((was) => {
      try {
        window.localStorage.setItem(SOUND_KEY, was ? 'off' : 'on');
      } catch {
        // Not remembered.
      }
      return !was;
    });
  useWelcomeMusic(index, sound);
  const last = index === STEPS.length - 1;

  const next = useCallback(() => (last ? onDone() : setIndex((i) => Math.min(STEPS.length - 1, i + 1))), [last, onDone]);
  const back = useCallback(() => setIndex((i) => Math.max(0, i - 1)), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight' || event.key === 'Enter') next();
      else if (event.key === 'ArrowLeft') back();
      else if (event.key === 'Escape') onDone();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, back, onDone]);

  return (
    <div role="dialog" aria-modal="true" aria-label="Welcome to the lab" className="fixed inset-0 z-[60] flex flex-col overflow-hidden bg-ink">
      {/* The page's light, rising from the bottom, and the orb over it. */}
      <div className="home-glow pointer-events-none absolute inset-0" aria-hidden />
      <div className="welcome-orb pointer-events-none absolute inset-x-0 top-[5%] h-[46%] sm:top-[4%] sm:h-[50%]" aria-hidden>
        <Orb bare state={step.orb} level={0} zoom={null} />
      </div>

      <header className="relative z-10 flex items-center justify-between px-5 pt-[max(1.25rem,env(safe-area-inset-top))] sm:px-8">
        <span className="font-display text-[15px] font-semibold tracking-tight text-text">Home Lab</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={toggleSound}
            aria-pressed={sound}
            title={sound ? 'Mute the music' : 'Play the music'}
            className="grid size-10 place-items-center rounded-full text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text"
          >
            {sound ? <Volume2 size={18} strokeWidth={1.75} /> : <VolumeX size={18} strokeWidth={1.75} />}
            <span className="sr-only">{sound ? 'Mute the music' : 'Play the music'}</span>
          </button>
          {last ? null : (
            <button type="button" onClick={onDone} className="rounded-full px-3.5 py-2 text-[13px] font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-text">
              Skip
            </button>
          )}
        </div>
      </header>

      <div className="relative z-10 mt-auto flex flex-col items-center px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-8 sm:pb-10">
        {/* Keyed on the step, so each one plays its entrance. */}
        <div key={index} className="flex w-full max-w-xl flex-col items-center text-center">
          <div className="welcome-art mb-7 flex min-h-[7.5rem] w-full items-end justify-center">{step.art}</div>
          <h1 className="welcome-rise font-display text-[34px] leading-tight font-semibold tracking-[-0.025em] text-balance text-text sm:text-[46px]">
            {step.title}
          </h1>
          <p className="welcome-rise-late mt-3 max-w-[46ch] text-[15px] leading-relaxed text-pretty text-text-dim sm:text-base">{step.body}</p>
        </div>

        <div className="mt-8 flex w-full max-w-xl items-center gap-3">
          <button
            type="button"
            onClick={back}
            disabled={index === 0}
            aria-label="Back"
            className="glass grid size-12 shrink-0 place-items-center rounded-full text-text-dim transition-[opacity,color] hover:text-text disabled:opacity-0"
          >
            <ArrowLeft size={18} strokeWidth={1.9} />
          </button>
          <div className="flex flex-1 items-center gap-1.5" aria-label={`Step ${index + 1} of ${STEPS.length}`}>
            {STEPS.map((_, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setIndex(i)}
                aria-label={`Step ${i + 1}`}
                aria-current={i === index ? 'step' : undefined}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-text/10"
              >
                <span className={clsx('block h-full rounded-full bg-signal transition-[width] duration-500 ease-out', i < index ? 'w-full' : i === index ? 'w-full' : 'w-0')} />
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={next}
            autoFocus
            className="flex h-12 shrink-0 items-center gap-2 rounded-full bg-signal px-6 text-[15px] font-semibold text-ink shadow-[0_6px_20px_-8px_color-mix(in_oklab,var(--color-signal)_70%,transparent)] transition-transform hover:scale-[1.03] active:scale-[0.98]"
          >
            {last ? 'Start' : 'Next'}
            {last ? <Check size={18} strokeWidth={2.25} /> : <ArrowRight size={18} strokeWidth={2.25} />}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── The illustrations: the app's own parts, in motion ─────────────────── */

/** A question, three steps ticking off, an answer. */
function AskArt() {
  return (
    <div className="flex w-full max-w-sm flex-col gap-2 text-left">
      <span className="welcome-pop ml-auto rounded-[18px] rounded-br-md border border-signal/25 bg-signal/12 px-3.5 py-2 text-[13px] text-text [animation-delay:80ms]">
        Make a short about tomorrow’s weather
      </span>
      <div className="welcome-pop w-fit space-y-1 rounded-2xl border border-line-bright/30 bg-panel/60 px-3 py-2 [animation-delay:380ms]">
        {['Checking the weather', 'Writing the script', 'Rendering the clip'].map((text, i) => (
          <span key={text} className="welcome-tick flex items-center gap-2 text-xs text-text-dim" style={{ animationDelay: `${700 + i * 420}ms` }}>
            <span className="grid size-4 place-items-center rounded-full bg-state-completed/15 text-state-completed">
              <Check size={10} strokeWidth={3} />
            </span>
            {text}
          </span>
        ))}
      </div>
    </div>
  );
}

/** One tool tile, and the four things it becomes. */
function ToolArt() {
  const outs = [
    { icon: FormInput, label: 'Form' },
    { icon: Workflow, label: 'Node' },
    { icon: ListChecks, label: 'Job' },
    { icon: Bot, label: 'Nova' },
  ];
  return (
    <div className="flex items-center gap-4">
      <span className="welcome-pop grid size-14 place-items-center rounded-[18px] border border-signal/30 bg-signal/14 text-signal">
        <Sparkles size={24} strokeWidth={1.75} />
      </span>
      <span className="welcome-line h-px w-8 bg-gradient-to-r from-signal/70 to-line-bright/30" aria-hidden />
      <div className="grid grid-cols-2 gap-2">
        {outs.map(({ icon: Icon, label }, i) => (
          <span
            key={label}
            className="welcome-pop flex items-center gap-1.5 rounded-full border border-line-bright/40 bg-panel/60 px-3 py-1.5 text-xs font-medium text-text"
            style={{ animationDelay: `${450 + i * 140}ms` }}
          >
            <Icon size={13} className="text-signal" />
            {label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** A chain of nodes lighting in order along its edges. */
function FlowArt() {
  const nodes = [Lightbulb, FileText, Clapperboard, Smartphone];
  return (
    <div className="flex items-center">
      {nodes.map((Icon, i) => (
        <div key={i} className="flex items-center">
          <span
            className="welcome-node grid size-12 place-items-center rounded-2xl border border-line-bright/40 bg-panel/70 text-text-dim"
            style={{ animationDelay: `${i * 0.55}s` }}
          >
            <Icon size={20} strokeWidth={1.75} />
          </span>
          {i < nodes.length - 1 ? (
            <span className="relative mx-1.5 h-0.5 w-8 overflow-hidden rounded-full bg-line-bright/40 sm:w-12" aria-hidden>
              <span className="welcome-edge absolute inset-y-0 left-0 w-full rounded-full bg-signal" style={{ animationDelay: `${i * 0.55 + 0.3}s` }} />
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Research → script → scenes → a review on the phone. */
function IdeaArt() {
  const steps = [
    { icon: Lightbulb, label: 'Idea' },
    { icon: FileText, label: 'Script' },
    { icon: Clapperboard, label: 'Scenes' },
    { icon: Smartphone, label: 'Review' },
  ];
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {steps.map(({ icon: Icon, label }, i) => (
        <span key={label} className="flex items-center gap-2">
          <span
            className="welcome-pop flex items-center gap-1.5 rounded-full border border-line-bright/40 bg-panel/60 px-3.5 py-2 text-[13px] font-medium text-text"
            style={{ animationDelay: `${i * 220}ms` }}
          >
            <Icon size={14} className="text-signal" />
            {label}
          </span>
          {i < steps.length - 1 ? <ArrowRight size={14} className="welcome-pop text-text-faint" style={{ animationDelay: `${i * 220 + 110}ms` }} /> : null}
        </span>
      ))}
    </div>
  );
}

/** Two gauges breathing, and a failure parked then retried. */
function MachineArt() {
  return (
    <div className="flex w-full max-w-sm flex-col gap-2.5">
      {[
        { label: 'CPU', icon: Cpu, color: 'bg-trace-cpu', delay: '0s' },
        { label: 'Memory', icon: Cpu, color: 'bg-trace-memory', delay: '0.6s' },
      ].map(({ label, color, delay }) => (
        <div key={label} className="welcome-pop flex items-center gap-3 text-xs text-text-dim">
          <span className="w-14 text-left">{label}</span>
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-text/10">
            <span className={clsx('welcome-gauge block h-full rounded-full', color)} style={{ animationDelay: delay }} />
          </span>
        </div>
      ))}
      <span className="welcome-pop mx-auto mt-1 flex items-center gap-1.5 rounded-full border border-state-cancelled/30 bg-state-cancelled/10 px-3 py-1.5 text-xs font-medium text-state-cancelled [animation-delay:500ms]">
        <RotateCcw size={12} className="welcome-spin" />
        Gateway away — parked, retrying
      </span>
    </div>
  );
}
