import type { ArtifactKind, MediaItem, MediaProbe, Timeline, TrackKind } from '@homelab/shared';
import { trackAccepts } from '@homelab/shared';
import { addItem, ensureTrack, findTrack, makeId } from '@homelab/timeline';
import { api } from '@/lib/api';

/** The drag payload a media tile carries onto the timeline. */
export const ARTIFACT_DRAG_TYPE = 'application/x-homelab-artifact';

/** A song from the Music tab — imported into Files when it lands. */
export const MUSIC_DRAG_TYPE = 'application/x-homelab-music';

export interface DraggedArtifact {
  id: string;
  kind: ArtifactKind;
  filename: string;
  /** Whose song it is and on what terms, for a track from the Music tab. */
  credit?: MediaItem['credit'];
  /** Place only this much of it — a song's 30-second preview. The whole source stays trimmable back out. */
  maxSeconds?: number;
}

export function mediaKindOf(kind: ArtifactKind): MediaItem['mediaKind'] | null {
  if (kind === 'VIDEO') return 'video';
  if (kind === 'AUDIO') return 'audio';
  if (kind === 'IMAGE') return 'image';
  return null;
}

const probes = new Map<string, Promise<MediaProbe>>();
/** The API caches probes beside the file; this keeps one in flight per id in the tab too. */
export function probeOf(artifactId: string): Promise<MediaProbe> {
  let probe = probes.get(artifactId);
  if (!probe) {
    probe = api.artifacts.probe(artifactId).catch((error: unknown) => {
      probes.delete(artifactId);
      throw error;
    });
    probes.set(artifactId, probe);
  }
  return probe;
}

/** Three seconds for a still — CapCut's default photo length. */
const STILL_SECONDS = 3;

/** A media item for an artifact, sized from its probe. */
export async function mediaItemFor(artifact: DraggedArtifact, timeline: Timeline, at: { trackId: string; from: number }): Promise<MediaItem | null> {
  const mediaKind = mediaKindOf(artifact.kind);
  if (!mediaKind) return null;
  const probe = await probeOf(artifact.id).catch(() => null);
  const fps = timeline.fps;
  const sourceDurationInFrames = mediaKind === 'image' || !probe?.durationSeconds ? undefined : Math.max(1, Math.round(probe.durationSeconds * fps));
  return {
    id: makeId(),
    trackId: at.trackId,
    from: Math.max(0, Math.round(at.from)),
    durationInFrames: Math.min(sourceDurationInFrames ?? STILL_SECONDS * fps, artifact.maxSeconds ? Math.max(1, Math.round(artifact.maxSeconds * fps)) : Infinity),
    type: 'media',
    mediaKind,
    assetId: artifact.id,
    sourceInFrames: 0,
    ...(sourceDurationInFrames ? { sourceDurationInFrames } : {}),
    speed: 1,
    volume: 1,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    filters: { brightness: 1, contrast: 1, saturation: 1, sepia: 0, grayscale: 0, hue: 0 },
    keyframes: {},
    label: artifact.credit ? `${artifact.credit.artist} — ${artifact.credit.title}` : artifact.filename,
    ...(artifact.credit ? { credit: artifact.credit } : {}),
  };
}

/**
 * Places an item on the track asked for when it fits there, otherwise on the
 * first track of the right kind (made if there is none).
 */
export function placeItem(timeline: Timeline, item: MediaItem): Timeline {
  const track = findTrack(timeline, item.trackId);
  if (track && !track.locked && trackAccepts(track.kind, item)) return addItem(timeline, item);
  const kind: TrackKind = item.mediaKind === 'audio' ? 'audio' : 'video';
  const ensured = ensureTrack(timeline, kind);
  return addItem(ensured.timeline, { ...item, trackId: ensured.trackId });
}

/** "1:02.15" — minutes, seconds, frames. */
export function formatTimecode(frame: number, fps: number): string {
  const total = Math.max(0, Math.floor(frame / fps));
  const f = Math.max(0, Math.round(frame - total * fps));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}.${String(f).padStart(2, '0')}`;
}
