import React, { useEffect, useState } from 'react';
import { AbsoluteFill, Audio, Img, OffthreadVideo, Sequence, continueRender, delayRender, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import {
  CAPTION_DESIGNS,
  captionFrame,
  cssFilterOf,
  fadeAt,
  fontsUsed,
  weightFor,
  valueAt,
  type CaptionItem,
  type MediaItem,
  type PendingItem,
  type TextItem,
  type Timeline,
  type TimelineItem,
  type Track,
  type Transition,
} from '@homelab/shared';

/**
 * The editor's one composition (docs/editor.md, ADR 0041): the dashboard's
 * Player previews a timeline with it and `editor.render` exports with it, so
 * what the operator sees is what the file is. It reads only the timeline
 * document and a map of asset id → URL — the dashboard passes the API's
 * content route, the worker a loopback server over the job's own files.
 */

export interface TimelineCompositionProps extends Record<string, unknown> {
  timeline: Timeline;
  /** asset id → a URL the renderer can load. */
  assets: Record<string, string>;
  /** The Player marks pending items; an export never has any. */
  showPending?: boolean;
  /** Where the fonts in `TEXT_FONTS` are served — the API in the Player, the render's loopback server in an export. */
  fontBase?: string;
}

/**
 * Loads the timeline's fonts before any frame is drawn: `delayRender` holds
 * the render (and the Player shows its buffering state) until each face is in
 * `document.fonts`, so an export never paints a frame in a fallback face.
 */
function useFonts(timeline: Timeline, fontBase: string | undefined): void {
  const key = fontsUsed(timeline).map((f) => f.family).join('|');
  const [handle] = useState(() => (fontBase ? delayRender('Loading fonts', { timeoutInMilliseconds: 60_000 }) : null));
  useEffect(() => {
    if (!fontBase) return;
    const faces = fontsUsed(timeline).flatMap((font) =>
      font.files.map((file) => new FontFace(font.family, `url(${fontBase.replace(/\/$/, '')}/${encodeURIComponent(file.file)})`, { weight: file.weight })),
    );
    let done = false;
    const finish = () => {
      if (done || handle === null) return;
      done = true;
      continueRender(handle);
    };
    Promise.all(faces.map((face) => face.load().then((loaded) => document.fonts.add(loaded)).catch(() => undefined))).then(finish, finish);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fontBase]);
}

export const TimelineComposition: React.FC<TimelineCompositionProps> = ({ timeline, assets, showPending = true, fontBase }) => {
  useFonts(timeline, fontBase);
  const byTrack = new Map<string, TimelineItem[]>();
  for (const item of timeline.items) {
    const list = byTrack.get(item.trackId) ?? [];
    list.push(item);
    byTrack.set(item.trackId, list);
  }
  const transitionsTo = new Map<string, Transition>();
  const transitionsFrom = new Map<string, Transition>();
  for (const t of timeline.transitions) {
    transitionsTo.set(t.toItemId, t);
    transitionsFrom.set(t.fromItemId, t);
  }
  return (
    <AbsoluteFill style={{ backgroundColor: timeline.background, overflow: 'hidden' }}>
      {/* Array order is z-order: the first track is drawn first, underneath. */}
      {timeline.tracks.map((track) => (
        <TrackLayer
          key={track.id}
          track={track}
          items={byTrack.get(track.id) ?? []}
          assets={assets}
          showPending={showPending}
          transitionsTo={transitionsTo}
          transitionsFrom={transitionsFrom}
        />
      ))}
    </AbsoluteFill>
  );
};

const TrackLayer: React.FC<{
  track: Track;
  items: TimelineItem[];
  assets: Record<string, string>;
  showPending: boolean;
  transitionsTo: Map<string, Transition>;
  transitionsFrom: Map<string, Transition>;
}> = ({ track, items, assets, showPending, transitionsTo, transitionsFrom }) => {
  const visual = track.kind !== 'audio';
  if (visual && track.hidden && track.kind !== 'video') return null;
  return (
    <>
      {items.map((item) => (
        <Sequence key={item.id} from={item.from} durationInFrames={item.durationInFrames} layout="none">
          <ItemView
            item={item}
            track={track}
            assets={assets}
            showPending={showPending}
            transitionIn={transitionsTo.get(item.id)}
            transitionOut={transitionsFrom.get(item.id)}
          />
        </Sequence>
      ))}
    </>
  );
};

const ItemView: React.FC<{
  item: TimelineItem;
  track: Track;
  assets: Record<string, string>;
  showPending: boolean;
  transitionIn?: Transition;
  transitionOut?: Transition;
}> = ({ item, track, assets, showPending, transitionIn, transitionOut }) => {
  switch (item.type) {
    case 'media':
      return <MediaView item={item} track={track} src={assets[item.assetId]} transitionIn={transitionIn} transitionOut={transitionOut} />;
    case 'text':
      return track.hidden ? null : <TextView item={item} />;
    case 'caption':
      return track.hidden ? null : <CaptionView item={item} />;
    case 'pending':
      return showPending && !track.hidden ? <PendingView item={item} /> : null;
  }
};

/** Opacity and motion a transition applies at `frame` into the item. */
function transitionStyle(frame: number, duration: number, transitionIn?: Transition, transitionOut?: Transition, width = 1080): { opacity: number; dx: number; zoom: number; clip?: string } {
  let opacity = 1;
  let dx = 0;
  let zoom = 1;
  let clip: string | undefined;
  if (transitionIn && frame < transitionIn.durationInFrames) {
    const p = frame / transitionIn.durationInFrames;
    if (transitionIn.type === 'fade') opacity *= p;
    if (transitionIn.type === 'slide') dx = (1 - p) * width;
    if (transitionIn.type === 'zoom') {
      zoom = 1.3 - 0.3 * p;
      opacity *= p;
    }
    if (transitionIn.type === 'wipe') clip = `inset(0 ${(1 - p) * 100}% 0 0)`;
  }
  if (transitionOut && transitionOut.type === 'fade') {
    const fromEnd = duration - frame;
    if (fromEnd < transitionOut.durationInFrames) opacity *= fromEnd / transitionOut.durationInFrames;
  }
  return { opacity, dx, zoom, ...(clip ? { clip } : {}) };
}

const MediaView: React.FC<{ item: MediaItem; track: Track; src: string | undefined; transitionIn?: Transition; transitionOut?: Transition }> = ({ item, track, src, transitionIn, transitionOut }) => {
  const frame = useCurrentFrame();
  const { width } = useVideoConfig();
  if (!src) return null;
  const k = item.keyframes;
  const muted = track.muted || item.volume === 0;
  const volume = (f: number): number => (muted ? 0 : Math.max(0, valueAt(k.volume, f, item.volume) * fadeAt(item, f)));

  if (item.mediaKind === 'audio') {
    return <Audio src={src} trimBefore={item.sourceInFrames} playbackRate={item.speed} volume={volume} />;
  }

  const t = transitionStyle(frame, item.durationInFrames, transitionIn, transitionOut, width);
  const x = valueAt(k.x, frame, item.transform.x) + t.dx;
  const y = valueAt(k.y, frame, item.transform.y);
  const scale = valueAt(k.scale, frame, item.transform.scale) * t.zoom;
  const rotation = valueAt(k.rotation, frame, item.transform.rotation);
  const opacity = valueAt(k.opacity, frame, item.transform.opacity) * t.opacity * fadeAt(item, frame) * (track.hidden ? 0 : 1);
  const { crop, filters } = item;
  const style: React.CSSProperties = {
    width: '100%',
    height: '100%',
    objectFit: 'contain',
    clipPath: t.clip ?? (crop.left || crop.top || crop.right || crop.bottom ? `inset(${crop.top * 100}% ${crop.right * 100}% ${crop.bottom * 100}% ${crop.left * 100}%)` : undefined),
    filter: cssFilterOf(filters),
  };
  return (
    <AbsoluteFill style={{ transform: `translate(${x}px, ${y}px) scale(${scale}) rotate(${rotation}deg)`, opacity }}>
      {item.mediaKind === 'image' ? (
        <Img src={src} style={style} />
      ) : (
        <OffthreadVideo src={src} trimBefore={item.sourceInFrames} playbackRate={item.speed} volume={volume} muted={muted} style={style} />
      )}
    </AbsoluteFill>
  );
};

const TextView: React.FC<{ item: TextItem }> = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { style } = item;
  const k = item.keyframes;
  let enter = 1;
  let rise = 0;
  let visibleChars = item.text.length;
  switch (style.animation) {
    case 'fade':
      enter = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });
      break;
    case 'pop':
      enter = spring({ frame, fps, config: { damping: 12, stiffness: 180 } });
      break;
    case 'slide-up':
      enter = interpolate(frame, [0, 10], [0, 1], { extrapolateRight: 'clamp' });
      rise = (1 - enter) * 80;
      break;
    case 'typewriter':
      visibleChars = Math.floor(interpolate(frame, [0, Math.max(1, item.text.length * 1.5)], [0, item.text.length], { extrapolateRight: 'clamp' }));
      break;
    default:
      break;
  }
  const scale = valueAt(k.scale, frame, item.transform.scale) * (style.animation === 'pop' ? 0.6 + 0.4 * enter : 1);
  const opacity = valueAt(k.opacity, frame, item.transform.opacity) * (style.animation === 'pop' ? 1 : enter);
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <div
        style={{
          transform: `translate(${valueAt(k.x, frame, item.transform.x)}px, ${valueAt(k.y, frame, item.transform.y) + rise}px) scale(${scale}) rotate(${valueAt(k.rotation, frame, item.transform.rotation)}deg)`,
          opacity,
          fontFamily: `'${style.font}', Inter, system-ui, sans-serif`,
          fontSize: style.size,
          fontWeight: weightFor(style.font, style.weight),
          fontStyle: style.italic ? 'italic' : 'normal',
          textTransform: style.uppercase ? 'uppercase' : 'none',
          letterSpacing: style.letterSpacing ? `${style.letterSpacing}px` : undefined,
          color: style.color,
          WebkitTextStroke: style.strokeWidth ? `${style.strokeWidth}px ${style.stroke}` : undefined,
          paintOrder: 'stroke fill',
          textShadow: style.shadow ? `${style.shadow.x}px ${style.shadow.y}px ${style.shadow.blur}px ${style.shadow.color}${style.shadow.x === 0 && style.shadow.y === 0 ? `, 0 0 ${style.shadow.blur * 2}px ${style.shadow.color}` : ''}` : undefined,
          background: style.background,
          padding: style.background ? '0.15em 0.4em' : undefined,
          borderRadius: style.background ? '0.2em' : undefined,
          textAlign: style.align,
          whiteSpace: 'pre-wrap',
          maxWidth: '90%',
          lineHeight: 1.15,
        }}
      >
        {item.text.slice(0, visibleChars)}
      </div>
    </AbsoluteFill>
  );
};

const CaptionView: React.FC<{ item: CaptionItem }> = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps, height } = useVideoConfig();
  const d = CAPTION_DESIGNS[item.preset];
  const size = Math.round(height * d.size);
  const { shown, active } = captionFrame(item.words, d.mode, frame);
  // A word-at-a-time design pops each word; the others pop the line once.
  const since = d.mode === 'word' && active >= 0 ? frame - item.words[active]!.startFrame : frame;
  const pop = d.pop ? 0.82 + 0.18 * spring({ frame: since, fps, config: { damping: 14, stiffness: 220 } }) : 1;
  const glow = d.glow ? `0 0 ${Math.round(size * 0.25)}px ${d.glow}, 0 0 ${Math.round(size * 0.5)}px ${d.glow}` : '';
  const drop = d.shadow ? `${d.shadow.x}px ${d.shadow.y}px 0 ${d.shadow.color}` : '';
  return (
    <AbsoluteFill style={{ alignItems: 'center' }}>
      <div
        style={{
          position: 'absolute',
          top: `${item.position * 100}%`,
          transform: `translateY(-50%) scale(${pop})`,
          maxWidth: '88%',
          textAlign: 'center',
          fontFamily: `'${d.font}', Inter, system-ui, sans-serif`,
          fontWeight: weightFor(d.font, d.weight),
          fontStyle: d.italic ? 'italic' : 'normal',
          fontSize: size,
          lineHeight: 1.25,
          textTransform: d.uppercase ? 'uppercase' : 'none',
          color: d.color,
          WebkitTextStroke: d.stroke && d.strokeWidth ? `${Math.max(1, Math.round(size * d.strokeWidth))}px ${d.stroke}` : undefined,
          paintOrder: 'stroke fill',
          textShadow: [glow, drop].filter(Boolean).join(', ') || undefined,
          background: d.box,
          padding: d.box ? '0.15em 0.45em' : undefined,
          borderRadius: '0.25em',
        }}
      >
        {shown.map((index) => {
          const on = index === active && d.mode !== 'line' && d.mode !== 'word';
          return (
            <span
              key={index}
              style={{
                display: 'inline-block',
                margin: '0 0.12em',
                color: on && d.activeColor ? d.activeColor : undefined,
                background: on && d.activeBox ? d.activeBox : undefined,
                borderRadius: on && d.activeBox ? '0.18em' : undefined,
                padding: on && d.activeBox ? '0 0.12em' : undefined,
                WebkitTextStroke: on && d.activeBox ? '0px transparent' : undefined,
                transform: on ? 'scale(1.1)' : undefined,
              }}
            >
              {item.words[index]!.text}
            </span>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

const PendingView: React.FC<{ item: PendingItem }> = ({ item }) => (
  <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', background: 'rgba(20,20,28,0.85)' }}>
    <div style={{ color: item.error ? '#ff7676' : '#c9c9d9', fontFamily: 'Inter, system-ui, sans-serif', fontSize: 42, textAlign: 'center', padding: 40 }}>
      {item.error ? `Failed: ${item.label}` : `Generating… ${item.label}`}
    </div>
  </AbsoluteFill>
);
