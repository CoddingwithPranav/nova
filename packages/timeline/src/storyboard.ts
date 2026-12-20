import { durationOf, emptyTimeline, textStyleSchema, type PendingItem, type Storyboard, type TextItem, type Timeline } from '@homelab/shared';
import { addItem, addTrack, ensureTrack, makeId } from './ops.js';

/**
 * A storyboard as a starting timeline (docs/ideas-studio.md): each shot a
 * placeholder on the main track, laid end to end at its planned length, its
 * caption as a text item over it. Nothing is generated — a shot placeholder
 * has no job until the operator presses Generate on it, which is the point:
 * the plan is free to change until then.
 */
export function storyboardToTimeline(storyboard: Storyboard, fps = 30): Timeline {
  const base = emptyTimeline(storyboard.aspect, fps);
  const videoTrack = base.tracks.find((t) => t.kind === 'video')!.id;
  const textTrack = base.tracks.find((t) => t.kind === 'text')!.id;
  const items: (PendingItem | TextItem)[] = [];
  let cursor = 0;
  storyboard.shots.forEach((shot, index) => {
    const duration = Math.max(1, Math.round(shot.durationSeconds * fps));
    items.push({
      id: makeId('s'),
      trackId: videoTrack,
      from: cursor,
      durationInFrames: duration,
      type: 'pending',
      kind: 'shot',
      label: `Shot ${index + 1}: ${shot.prompt.slice(0, 80)}`,
      jobIds: [],
      plan: { expect: 'video', scene: index, prompt: storyboard.style ? `${shot.prompt} ${storyboard.style}` : shot.prompt, camera: shot.camera, voice: shot.voice },
    });
    if (shot.caption.trim()) {
      items.push({
        id: makeId('t'),
        trackId: textTrack,
        from: cursor,
        durationInFrames: duration,
        type: 'text',
        text: shot.caption.trim(),
        style: textStyleSchema.parse({ size: 72, animation: 'pop' }),
        transform: { x: 0, y: Math.round(base.height * 0.28), scale: 1, rotation: 0, opacity: 1 },
        keyframes: {},
      });
    }
    cursor += duration;
  });
  return { ...base, items };
}

/**
 * A storyboard's scenes added to an existing project, after everything on
 * it: scene placeholders on its first video track, captions on its first
 * text track (made if missing). Scene numbers continue from the project's
 * own, so voice lines stay matched to their scenes.
 */
export function appendStoryboard(timeline: Timeline, storyboard: Storyboard): Timeline {
  const incoming = storyboardToTimeline(storyboard, timeline.fps);
  const start = timeline.items.length ? durationOf(timeline) : 0;
  const scenes = timeline.items.flatMap((i) => {
    const n = i.type === 'pending' ? i.plan['scene'] : i.type === 'media' ? i.origin?.scene : undefined;
    return typeof n === 'number' ? [n] : [];
  });
  const offset = scenes.length ? Math.max(...scenes) + 1 : 0;
  let next = timeline;
  const video = ensureTrack(next, 'video');
  next = video.timeline;
  const text = ensureTrack(next, 'text');
  next = text.timeline;
  for (const item of incoming.items) {
    const moved = item.type === 'pending'
      ? { ...item, id: makeId('s'), trackId: video.trackId, from: item.from + start, plan: { ...item.plan, scene: Number(item.plan['scene'] ?? 0) + offset } }
      : { ...item, id: makeId('t'), trackId: text.trackId, from: item.from + start };
    next = addItem(next, moved);
  }
  return next;
}

/**
 * An idea as an editable project (docs/ideas-studio.md, "Make it in the
 * editor"): the storyboard's scenes and captions, plus — when asked — a
 * **Voice** track with one placeholder per voice line at its scene's start
 * and a **Music** track with one placeholder under the whole video. Every
 * placeholder becomes its own clip when its job lands; nothing is merged.
 * Returns the placeholders by role so the caller can give each its job.
 */
export function buildIdeaProject(
  storyboard: Storyboard,
  options: { fps?: number; voice?: boolean; music?: boolean; musicPrompt?: string },
): { timeline: Timeline; scenes: { itemId: string; scene: number; prompt: string; camera: string }[]; voices: { itemId: string; scene: number; text: string }[]; music: { itemId: string; prompt: string } | null } {
  const fps = options.fps ?? 30;
  let timeline = storyboardToTimeline(storyboard, fps);
  const sceneItems = timeline.items.filter((i): i is PendingItem => i.type === 'pending').sort((a, b) => a.from - b.from);
  const scenes = sceneItems.map((i) => ({ itemId: i.id, scene: Number(i.plan['scene'] ?? 0), prompt: String(i.plan['prompt'] ?? ''), camera: String(i.plan['camera'] ?? '') }));
  // Scene clips keep the storyboard's timing; the planned lengths are the edit.
  timeline = { ...timeline, items: timeline.items.map((i) => (i.type === 'pending' ? { ...i, plan: { ...i.plan, fit: 'slot' } } : i)) };
  const total = durationOf(timeline);
  const voices: { itemId: string; scene: number; text: string }[] = [];
  if (options.voice && storyboard.shots.some((s) => s.voice.trim())) {
    const track = addTrack(timeline, 'audio');
    timeline = { ...track.timeline, tracks: track.timeline.tracks.map((t) => (t.id === track.trackId ? { ...t, name: 'Voice' } : t)) };
    storyboard.shots.forEach((shot, index) => {
      const text = shot.voice.trim();
      if (!text) return;
      const at = sceneItems[index]?.from ?? 0;
      const estimate = Math.max(fps, Math.round((text.split(/\s+/).length / 2.6) * fps));
      const item: PendingItem = { id: makeId('v'), trackId: track.trackId, from: at, durationInFrames: estimate, type: 'pending', kind: 'voice', label: `Scene ${index + 1} voice`, jobIds: [], plan: { expect: 'audio', prompt: text, scene: index } };
      timeline = addItem(timeline, item);
      const placed = timeline.items.find((i) => i.id === item.id);
      if (placed) voices.push({ itemId: item.id, scene: index, text });
    });
  }
  let music: { itemId: string; prompt: string } | null = null;
  if (options.music) {
    const track = addTrack(timeline, 'audio');
    timeline = { ...track.timeline, tracks: track.timeline.tracks.map((t) => (t.id === track.trackId ? { ...t, name: 'Music' } : t)) };
    const prompt = options.musicPrompt ?? `An original instrumental bed for a short video. ${storyboard.style}`.trim();
    const item: PendingItem = { id: makeId('m'), trackId: track.trackId, from: 0, durationInFrames: Math.max(1, total), type: 'pending', kind: 'music', label: 'Music', jobIds: [], plan: { expect: 'audio', prompt, fit: 'slot', volume: 0.35 } };
    timeline = addItem(timeline, item);
    music = { itemId: item.id, prompt };
  }
  return { timeline, scenes, voices, music };
}
