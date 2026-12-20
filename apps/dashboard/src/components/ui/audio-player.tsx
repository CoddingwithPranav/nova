'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Pause, Play, Volume1, Volume2, VolumeX } from 'lucide-react';

/**
 * The lab's own audio control: play, a scrubber, the clock, and a volume
 * slider that is always there.
 *
 * The native `<audio controls>` hides its volume control below a width of
 * about 300 px — which is every compact place a preview sits (the Overview's
 * trending tracks, a JSON viewer's inline preview) — so an operator had no
 * volume on exactly the previews that autoplay loudest. One component,
 * every call site; the level is remembered per browser, because a volume is
 * a fact about this pair of speakers and nobody else's.
 */

const VOLUME_KEY = 'homelab.audio.volume';

function readVolume(): number {
  try {
    const raw = window.localStorage.getItem(VOLUME_KEY);
    const value = raw === null ? NaN : Number(raw);
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
  } catch {
    return 1;
  }
}

function rememberVolume(value: number): void {
  try {
    window.localStorage.setItem(VOLUME_KEY, String(value));
  } catch {
    /* private window, blocked storage: the slider still works for this page */
  }
}

function clock(seconds: number): string {
  if (!Number.isFinite(seconds)) return '–:––';
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, '0')}`;
}

export function AudioPlayer({
  src,
  preload = 'metadata',
  compact = false,
  className,
  onLoadedMetadata,
  onError,
}: {
  src: string;
  preload?: 'none' | 'metadata' | 'auto';
  /** One row high, no clock: for a list of tracks. */
  compact?: boolean;
  className?: string;
  onLoadedMetadata?: (duration: number) => void;
  onError?: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);

  // The remembered level is applied after mount: prerendering has no storage.
  useEffect(() => {
    const level = readVolume();
    setVolume(level);
    if (audio.current) audio.current.volume = level;
  }, []);

  const toggle = () => {
    const element = audio.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => undefined);
    else element.pause();
  };

  const setLevel = (level: number) => {
    setVolume(level);
    setMuted(level === 0);
    rememberVolume(level);
    if (audio.current) {
      audio.current.volume = level;
      audio.current.muted = level === 0;
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (audio.current) audio.current.muted = next;
  };

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      className={clsx(
        'flex items-center gap-2 rounded-2xl border border-line-bright/50 bg-ink/40 px-2',
        compact ? 'h-8' : 'h-10 px-3',
        className,
      )}
      role="group"
      aria-label="Audio player"
    >
      <audio
        ref={audio}
        src={src}
        preload={preload}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => {
          setDuration(event.currentTarget.duration);
          onLoadedMetadata?.(event.currentTarget.duration);
        }}
        onError={onError}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? 'Pause' : 'Play'}
        className="grid size-7 shrink-0 place-items-center rounded-full shrink-0 text-text hover:bg-panel-raised/70 hover:text-signal"
      >
        {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
      </button>
      <input
        type="range"
        min={0}
        max={duration && Number.isFinite(duration) ? duration : 0}
        step={0.1}
        value={Math.min(time, duration ?? 0)}
        onChange={(event) => {
          const next = Number(event.target.value);
          setTime(next);
          if (audio.current) audio.current.currentTime = next;
        }}
        aria-label="Position"
        className="min-w-0 flex-1 accent-signal"
      />
      {!compact ? (
        <span className="tabular shrink-0 text-[10px] text-text-dim">
          {clock(time)} / {clock(duration ?? NaN)}
        </span>
      ) : null}
      <button
        type="button"
        onClick={toggleMute}
        aria-label={muted ? 'Unmute' : 'Mute'}
        className="grid size-7 shrink-0 place-items-center rounded-full shrink-0 text-text-dim hover:bg-panel-raised/70 hover:text-text"
      >
        <VolumeIcon className="size-3.5" />
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.02}
        value={muted ? 0 : volume}
        onChange={(event) => setLevel(Number(event.target.value))}
        aria-label="Volume"
        className={clsx('shrink-0 accent-signal', compact ? 'w-12' : 'w-20')}
      />
    </div>
  );
}
