'use client';

import clsx from 'clsx';
import { Check, Download, Gauge, Loader2, Mic, MicOff, Play, RotateCcw, Trash2 } from 'lucide-react';
import {
  WEB_PIPER_VOICES,
  WEB_SPEAKING_STEPS,
  WEB_SPEAKING_VOICES,
  WEB_SUPERTONIC_MODEL_ID,
  WEB_VOICE_MODELS,
  allWebVoiceModels,
  webVoiceModel,
  webVoiceModelBytes,
  webVoiceModelsFor,
  type WebHearingModelId,
  type WebSpeaker,
  type WebSpeakingSteps,
} from '@homelab/shared';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { useWebVoice, type TalkState } from './web-voice-provider';

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

const SPEAKER_LABEL: Record<WebSpeaker, string> = { piper: 'Piper', supertonic: 'Supertonic 3' };

/** The Session card's Voice line: what is set up, and the way into the panel. */
export function VoiceLine({ onOpen }: { onOpen: () => void }) {
  const voice = useWebVoice();
  const needed = webVoiceModelsFor(voice.effective, voice.settings);
  const ready = needed.every((id) => voice.installed[id]);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={clsx(
        'flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium whitespace-nowrap transition-colors',
        voice.talk !== 'off' ? 'bg-signal/15 text-signal hover:bg-signal/25' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
      )}
    >
      {voice.talk !== 'off' ? <Mic size={14} aria-hidden /> : <MicOff size={14} aria-hidden />}
      {voice.phase === 'downloading' && voice.progress
        ? `Downloading ${Math.round((voice.progress.received / Math.max(1, voice.progress.total)) * 100)}%`
        : ready
          ? `${SPEAKER_LABEL[voice.effective.speaker]}${voice.settings.mode === 'auto' ? ' · auto' : ''}`
          : 'Set up voice'}
    </button>
  );
}

/** The microphone button inside the Ask pill. */
export function TalkButton() {
  const voice = useWebVoice();
  const working = voice.phase === 'downloading' || voice.phase === 'loading' || voice.phase === 'measuring';
  const on = voice.talk !== 'off';
  const title = on
    ? 'Stop talking (or say “Nova, shut down”)'
    : working
      ? 'Setting up the voice…'
      : 'Talk to Nova — runs in this browser';
  return (
    <button
      type="button"
      onClick={() => void voice.toggleTalk()}
      disabled={working && !on}
      title={title}
      aria-pressed={on}
      className={clsx(
        'relative grid size-11 shrink-0 place-items-center rounded-full transition-colors disabled:cursor-progress',
        on ? 'bg-signal/18 text-signal' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text',
      )}
    >
      {working && !on ? <Loader2 size={18} className="animate-spin" aria-hidden /> : on ? <Mic size={18} aria-hidden /> : <MicOff size={18} aria-hidden />}
      {on && (voice.talk === 'listening' || voice.talk === 'hearing') ? (
        <span className={clsx('absolute inset-1 rounded-full ring-2 ring-signal/60', voice.talk === 'hearing' && 'pulse')} aria-hidden />
      ) : null}
      <span className="sr-only">{title}</span>
    </button>
  );
}

const TALK_WORDS: Record<TalkState, string> = {
  off: '',
  listening: 'Listening…',
  hearing: 'Hearing you',
  waiting: 'Nova is thinking',
  speaking: 'Nova is speaking',
};

/** One line under the pill while talking or setting up: what she hears, what is downloading. */
export function VoiceStatus() {
  const voice = useWebVoice();
  if (voice.phase === 'downloading' && voice.progress) {
    const fraction = voice.progress.received / Math.max(1, voice.progress.total);
    return (
      <div className="mx-auto mt-2 w-full max-w-2xl px-3" role="status">
        <div className="flex justify-between text-[12px] text-text-dim">
          <span>Downloading {voice.progress.label} to this browser</span>
          <span className="tabular">
            {megabytes(voice.progress.received)} / {megabytes(voice.progress.total)}
          </span>
        </div>
        <div className="mt-1 h-1 overflow-hidden rounded-full bg-panel-raised">
          <div className="h-full rounded-full bg-signal transition-[width] duration-200" style={{ width: `${Math.round(fraction * 100)}%` }} />
        </div>
      </div>
    );
  }
  const line =
    voice.phase === 'loading'
      ? 'Loading the voice…'
      : voice.phase === 'measuring'
        ? 'Timing this machine, once, to pick the best voice it can run…'
        : voice.error
          ? voice.error
          : voice.talk !== 'off'
            ? voice.partial || TALK_WORDS[voice.talk]
            : '';
  if (!line) return null;
  return (
    <p role="status" className={clsx('mx-auto mt-2 w-full max-w-2xl truncate px-3 text-center text-[13px]', voice.error ? 'text-state-failed' : 'text-text-dim')}>
      {line}
    </p>
  );
}

/** Settings → Voice, from the Session card. */
export function VoiceSettings() {
  const voice = useWebVoice();
  const { settings, update, effective, planned, installed } = voice;
  const needed = webVoiceModelsFor(effective, settings);
  const missing = needed.filter((id) => !installed[id]);
  const missingBytes = missing.reduce((sum, id) => sum + webVoiceModelBytes(webVoiceModel(id)!), 0);
  const working = voice.phase === 'downloading' || voice.phase === 'loading' || voice.phase === 'measuring';
  const english = WEB_PIPER_VOICES.filter((model) => model.language === 'en');
  const hindi = WEB_PIPER_VOICES.filter((model) => model.language === 'hi');
  const hearing = WEB_VOICE_MODELS.filter((model) => model.role === 'hear');
  const stored = allWebVoiceModels().filter((model) => installed[model.id]);

  return (
    <div className="space-y-5 p-4 text-[13px] text-text">
      <p className="text-text-dim">
        Nova speaks and hears in this browser. The models download once from Hugging Face and stay in the browser’s storage.
        Nothing runs on the lab’s server, and only your words are sent, the same as typing.
      </p>

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-[15px] font-semibold">Choose models</h3>
          <Segmented
            size="sm"
            label="How models are chosen"
            value={settings.mode}
            onChange={(mode) => update({ mode })}
            segments={[
              { id: 'auto', label: 'Best for this PC' },
              { id: 'manual', label: 'Manual' },
            ]}
          />
        </div>
        {settings.mode === 'auto' ? (
          <div className="rounded-2xl border border-line-bright/40 bg-panel/60 p-3">
            <p>
              <span className="font-semibold">{SPEAKER_LABEL[effective.speaker]}</span>
              {effective.speaker === 'supertonic' ? ` at ${effective.steps} steps` : ''} speaks;{' '}
              <span className="font-semibold">{webVoiceModel(effective.hearing)?.label}</span> hears.
            </p>
            <p className="mt-1 text-[12px] text-text-dim">
              {planned?.measured
                ? `Measured here: speech made at ${planned.measured.speakRtf.toFixed(2)}× real time, hearing at ${planned.measured.hearRtf.toFixed(2)}×. Below 1 is faster than speaking.`
                : 'A first guess from this computer’s cores and memory. Set up to time it once, and the choice follows what it can really keep up with.'}
            </p>
            {planned?.measured ? (
              <button type="button" onClick={() => void voice.remeasure()} className="mt-2 flex items-center gap-1.5 text-[12px] text-signal hover:underline">
                <Gauge size={13} aria-hidden /> Measure again
              </button>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Hearing">
              <select value={settings.hearing} onChange={(event) => update({ hearing: event.target.value as WebHearingModelId })} className={SELECT}>
                {hearing.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label} · {megabytes(webVoiceModelBytes(model))}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Voice engine">
              <select value={settings.speaker} onChange={(event) => update({ speaker: event.target.value as WebSpeaker })} className={SELECT}>
                <option value="piper">Piper — fast on any laptop</option>
                <option value="supertonic">Supertonic 3 — most natural, wants a fast CPU</option>
              </select>
            </Field>
            {settings.speaker === 'supertonic' ? (
              <Field label="Quality steps">
                <select value={settings.steps} onChange={(event) => update({ steps: Number(event.target.value) as WebSpeakingSteps })} className={SELECT}>
                  {WEB_SPEAKING_STEPS.map((steps) => (
                    <option key={steps} value={steps}>
                      {steps} {steps === 3 ? '(fastest)' : steps === 6 ? '(cleanest)' : ''}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="font-display text-[15px] font-semibold">Voice</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          {effective.speaker === 'supertonic' ? (
            <Field label="Supertonic speaker (English and Hindi)">
              <select value={settings.supertonicSid} onChange={(event) => update({ supertonicSid: Number(event.target.value) })} className={SELECT}>
                {WEB_SPEAKING_VOICES.map((option) => (
                  <option key={option.sid} value={option.sid}>
                    {option.label} — {option.detail}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <>
              <Field label="English">
                <select value={settings.piperEn} onChange={(event) => update({ piperEn: event.target.value })} className={SELECT}>
                  {english.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} — {model.detail}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Hindi (downloaded when a reply needs it)">
                <select value={settings.piperHi} onChange={(event) => update({ piperHi: event.target.value })} className={SELECT}>
                  {hindi.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} — {model.detail}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          )}
          <Field label={`Speed · ${settings.speed.toFixed(2)}×`}>
            <input type="range" min={0.8} max={1.5} step={0.05} value={settings.speed} onChange={(event) => update({ speed: Number(event.target.value) })} className="w-full accent-signal" />
          </Field>
          <Field label={`Pause that ends a sentence · ${settings.endSilence.toFixed(1)} s`}>
            <input
              type="range"
              min={0.6}
              max={3}
              step={0.1}
              value={settings.endSilence}
              onChange={(event) => update({ endSilence: Number(event.target.value) })}
              className="w-full accent-signal"
            />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-text-dim">
          <input type="checkbox" checked={settings.speak} onChange={(event) => update({ speak: event.target.checked })} className="accent-signal" />
          Speak Nova’s replies aloud
        </label>
      </section>

      <section className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={working} onClick={() => void voice.prepare()}>
          {working ? <Loader2 size={14} className="animate-spin" aria-hidden /> : missing.length ? <Download size={14} aria-hidden /> : <Check size={14} aria-hidden />}
          {missing.length ? `Download and set up · ${megabytes(missingBytes)}` : voice.phase === 'ready' ? 'Ready' : 'Set up'}
        </Button>
        <Button disabled={working} onClick={() => void voice.test()}>
          <Play size={14} aria-hidden /> Test voice
        </Button>
        {voice.phase === 'error' ? (
          <Button variant="ghost" onClick={() => void voice.prepare()}>
            <RotateCcw size={14} aria-hidden /> Try again
          </Button>
        ) : null}
      </section>
      <VoiceStatus />

      {stored.length ? (
        <section className="space-y-1.5">
          <h3 className="font-display text-[15px] font-semibold">In this browser</h3>
          <ul className="divide-y divide-line-bright/25 rounded-2xl border border-line-bright/40">
            {stored.map((model) => {
              const inUse = needed.includes(model.id) || (model.id === settings.piperHi && effective.speaker === 'piper');
              return (
                <li key={model.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0">
                    <span className="font-medium">{model.label}</span>
                    <span className="ml-2 text-[12px] text-text-faint">
                      {model.role === 'hear' ? 'hearing' : model.id === WEB_SUPERTONIC_MODEL_ID ? 'voice, English + Hindi' : `voice, ${model.language === 'hi' ? 'Hindi' : 'English'}`} ·{' '}
                      {megabytes(webVoiceModelBytes(model))}
                      {inUse ? ' · in use' : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void voice.removeModel(model.id)}
                    disabled={working || voice.talk !== 'off'}
                    title={`Remove ${model.label} from this browser`}
                    className="grid size-8 shrink-0 place-items-center rounded-full text-text-dim hover:bg-panel-raised hover:text-state-failed disabled:opacity-40"
                  >
                    <Trash2 size={14} aria-hidden />
                    <span className="sr-only">Remove {model.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

const SELECT = 'h-9 w-full rounded-xl border border-line-bright/40 bg-panel px-2.5 text-[13px] text-text focus:border-signal/60 focus:outline-none';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[12px] text-text-dim">{label}</span>
      {children}
    </label>
  );
}
