'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRight, X } from 'lucide-react';
import { PAUSE_ALTERNATIVES, PAUSE_ENVIRONMENT, PAUSE_FEELINGS, PAUSE_RETURN_MESSAGE, RIDE_THE_WAVE, type PauseFeeling } from '@homelab/shared';
import { mo } from '@/lib/momentum-api';
import { BreathingCircle } from './quick-reset';

const PauseContext = createContext<() => void>(() => undefined);
export function usePauseChoose() {
  return useContext(PauseContext);
}

export function PauseChooseProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  return (
    <PauseContext.Provider value={show}>
      {children}
      {open ? <PauseChoose onClose={() => setOpen(false)} /> : null}
    </PauseContext.Provider>
  );
}

const STEPS = ['Pause', 'Understand', 'Change the room', 'Ride the wave', 'Choose', 'Return'] as const;

/**
 * Pause & Choose (spec §6): for the moment you feel pulled away from your
 * plans. Simple and private — no judgement, no questions you must answer,
 * no score. Every step can be skipped.
 */
function PauseChoose({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState(0);
  const [left, setLeft] = useState(60);
  const [feelings, setFeelings] = useState<PauseFeeling[]>([]);
  const [action, setAction] = useState<string | undefined>();
  const [wave, setWave] = useState(0);

  useEffect(() => {
    if (step !== 0 || left <= 0) return;
    const timer = window.setTimeout(() => setLeft((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [step, left]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const next = () => {
    if (step === 4) void mo.pause(feelings, action).catch(() => undefined);
    setStep((value) => Math.min(STEPS.length - 1, value + 1));
  };
  const environment = feelings.length ? [...new Set(feelings.flatMap((feeling) => PAUSE_ENVIRONMENT[feeling]))].slice(0, 4) : PAUSE_ENVIRONMENT.default;

  return (
    <div className="fixed inset-0 z-[66] flex flex-col overflow-y-auto bg-ink" style={{ background: 'radial-gradient(110% 80% at 50% 10%, color-mix(in oklab, var(--color-category-network) 16%, var(--color-ink)), var(--color-ink) 70%)' }} role="dialog" aria-label="Pause and choose">
      <div className="flex items-center gap-2 px-5 pt-5">
        <div className="flex gap-1.5" aria-label={`Step ${step + 1} of ${STEPS.length}`}>
          {STEPS.map((name, index) => (
            <span key={name} className={clsx('h-1 w-6 rounded-full transition-colors', index <= step ? 'bg-text' : 'bg-line-bright')} />
          ))}
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="glass ml-auto flex size-10 items-center justify-center rounded-full text-text-dim hover:text-text">
          <X size={17} />
        </button>
      </div>
      <div key={step} className="mo-rise mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center gap-8 px-5 py-10 text-center">
        {step === 0 ? (
          <>
            <BreathingCircle pattern={[4, 2, 6, 0]} size={200} />
            <div>
              <h2 className="font-display text-[28px] font-semibold text-text">Pause.</h2>
              <p className="mt-1 text-[15px] text-text-dim">Just breathe for a minute. Nothing else to do.</p>
              <p className="tabular mt-3 text-[13px] text-text-faint">{left > 0 ? `${left}s` : 'Ready when you are.'}</p>
            </div>
          </>
        ) : step === 1 ? (
          <>
            <div>
              <h2 className="font-display text-[28px] font-semibold text-text">What is here right now?</h2>
              <p className="mt-1 text-[15px] text-text-dim">Optional. Pick any that fit, or none.</p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {PAUSE_FEELINGS.map((feeling) => (
                <button
                  key={feeling}
                  type="button"
                  aria-pressed={feelings.includes(feeling)}
                  onClick={() => setFeelings((list) => (list.includes(feeling) ? list.filter((entry) => entry !== feeling) : [...list, feeling]))}
                  className={clsx('h-11 rounded-full px-4 text-[14px]', feelings.includes(feeling) ? 'bg-text text-ink' : 'glass text-text')}
                >
                  {feeling}
                </button>
              ))}
            </div>
          </>
        ) : step === 2 ? (
          <>
            <div>
              <h2 className="font-display text-[28px] font-semibold text-text">Change your surroundings.</h2>
              <p className="mt-1 text-[15px] text-text-dim">A different place makes a different choice easier.</p>
            </div>
            <div className="grid w-full gap-2">
              {environment.map((option) => (
                <button key={option} type="button" aria-pressed={action === option} onClick={() => setAction(option)} className={clsx('rounded-2xl px-5 py-4 text-left text-[15px]', action === option ? 'bg-text text-ink' : 'panel text-text')}>
                  {option}
                </button>
              ))}
            </div>
          </>
        ) : step === 3 ? (
          <>
            <div>
              <h2 className="font-display text-[28px] font-semibold text-text">Ride the wave.</h2>
              <p className="mt-1 text-[15px] text-text-dim">Watch the feeling without obeying it.</p>
            </div>
            <div className="panel w-full rounded-[24px] p-6">
              <p className="min-h-16 font-display text-[19px] leading-relaxed text-text">{RIDE_THE_WAVE[wave]}</p>
              <div className="mt-4 flex items-center justify-between">
                <span className="tabular text-[12px] text-text-faint">
                  {wave + 1} / {RIDE_THE_WAVE.length}
                </span>
                {wave < RIDE_THE_WAVE.length - 1 ? (
                  <button type="button" onClick={() => setWave(wave + 1)} className="text-[13px] text-text-dim hover:text-text">
                    Next
                  </button>
                ) : null}
              </div>
            </div>
          </>
        ) : step === 4 ? (
          <>
            <div>
              <h2 className="font-display text-[28px] font-semibold text-text">Choose something new.</h2>
              <p className="mt-1 text-[15px] text-text-dim">How long do you have?</p>
            </div>
            <div className="grid w-full gap-4 text-left">
              {([3, 5, 10] as const).map((minutes) => (
                <div key={minutes}>
                  <div className="mb-1.5 text-[12px] font-medium text-text-faint">{minutes} minutes</div>
                  <div className="grid gap-1.5 sm:grid-cols-3">
                    {PAUSE_ALTERNATIVES[minutes].map((option) => (
                      <button key={option} type="button" aria-pressed={action === option} onClick={() => setAction(option)} className={clsx('rounded-2xl px-3 py-3 text-[13px]', action === option ? 'bg-text text-ink' : 'panel text-text')}>
                        {option}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <BreathingCircle pattern={[4, 0, 4, 0]} size={120} label={false} />
            <h2 className="max-w-md font-display text-[28px] font-semibold leading-snug text-text">{PAUSE_RETURN_MESSAGE}</h2>
            {action ? <p className="text-[15px] text-text-dim">Your next step: {action}.</p> : null}
            <button type="button" onClick={onClose} className="h-12 rounded-full bg-text px-8 text-[15px] font-semibold text-ink">
              Back to my day
            </button>
          </>
        )}
        {step < STEPS.length - 1 ? (
          <div className="flex items-center gap-4">
            <button type="button" onClick={next} className="inline-flex h-12 items-center gap-2 rounded-full bg-text px-7 text-[15px] font-semibold text-ink">
              {step === 0 && left > 0 ? 'Continue' : 'Next'} <ArrowRight size={16} />
            </button>
            {step > 0 ? (
              <button type="button" onClick={next} className="text-[13px] text-text-faint hover:text-text-dim">
                Skip
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
