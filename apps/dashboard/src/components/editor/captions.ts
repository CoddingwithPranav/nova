import { isTerminalStatus, type CaptionItem, type MediaItem, type TranscriptWord } from '@homelab/shared';
import { addItem, captionsFromWords, ensureTrack, itemsOnTrack, updateItem, wordsFromSegments, type TimedWord } from '@homelab/timeline';
import { api } from '@/lib/api';
import type { EditorApi } from './use-editor';

/**
 * Speech → words → captions, in one place (docs/editor.md): the Text tab's
 * Auto captions, the AI tab's and the Script tab all call these. A source is
 * transcribed once — the words are kept on every item that plays it — so
 * captioning after a text edit, or a text edit after captioning, costs no
 * second transcription.
 */

/** The item's source words: kept ones, or a local `stt.local` Job's, stored for next time. */
export async function transcriptOf(editor: EditorApi, item: MediaItem, onStatus: (text: string) => void): Promise<TranscriptWord[]> {
  if (item.transcript?.length) return item.transcript;
  onStatus('Queued');
  let job = await api.jobs.create('stt.local', { file: { artifactId: item.assetId }, format: 'json' });
  while (!isTerminalStatus(job.status)) {
    await new Promise((r) => setTimeout(r, 1500));
    job = await api.jobs.get(job.id);
    onStatus(job.status === 'QUEUED' ? (job.blockedReason ?? 'Queued') : `Listening · ${job.progress}%`);
  }
  if (job.status !== 'COMPLETED') throw new Error(job.error ?? 'Transcription failed');
  const words = wordsFromSegments((job.output as { segments?: { start: number; end: number; text: string }[] }).segments ?? []);
  if (words.length) editor.apply((t) => t.items.reduce((acc, i) => (i.type === 'media' && i.assetId === item.assetId ? updateItem(acc, i.id, { transcript: words } as Partial<MediaItem>) : acc), t));
  return words;
}

/** The words an item actually plays, moved onto the timeline (seconds). */
export function placedWords(item: MediaItem, words: readonly TranscriptWord[], fps: number): TimedWord[] {
  const inStart = item.sourceInFrames / fps;
  const inEnd = inStart + (item.durationInFrames * item.speed) / fps;
  const toTimeline = (s: number) => (item.from + (s * fps - item.sourceInFrames) / item.speed) / fps;
  return words.filter((w) => w.end > inStart && w.start < inEnd).map((w) => ({ text: w.text, start: Math.max(item.from / fps, toTimeline(w.start)), end: toTimeline(Math.min(w.end, inEnd)) }));
}

/** Items worth captioning: clips and sounds on audible tracks. */
export function audibleItems(editor: EditorApi): MediaItem[] {
  const muted = new Set(editor.timeline.tracks.filter((t) => t.muted).map((t) => t.id));
  return editor.timeline.items.filter((i): i is MediaItem => i.type === 'media' && i.mediaKind !== 'image' && i.volume > 0 && !muted.has(i.trackId)).sort((a, b) => a.from - b.from);
}

/**
 * Captions for these items on the captions track, replacing what that track
 * held over the same stretch so captioning twice does not stack two lines.
 */
export async function autoCaption(
  editor: EditorApi,
  items: readonly MediaItem[],
  options: { preset: CaptionItem['preset']; maxWords: number; onStatus: (text: string) => void },
): Promise<number> {
  const fps = editor.timeline.fps;
  const timed: TimedWord[] = [];
  for (const [index, item] of items.entries()) {
    const words = await transcriptOf(editor, item, (s) => options.onStatus(`${index + 1}/${items.length} · ${s}`));
    timed.push(...placedWords(item, words, fps));
  }
  if (timed.length === 0) return 0;
  timed.sort((a, b) => a.start - b.start);
  const from = Math.floor(timed[0]!.start * fps);
  const to = Math.ceil(timed[timed.length - 1]!.end * fps);
  editor.apply((t) => {
    const ensured = ensureTrack(t, 'caption');
    const stale = new Set(itemsOnTrack(ensured.timeline, ensured.trackId).filter((i) => i.from < to && i.from + i.durationInFrames > from).map((i) => i.id));
    let next = { ...ensured.timeline, items: ensured.timeline.items.filter((i) => !stale.has(i.id)) };
    for (const caption of captionsFromWords(timed, { fps, trackId: ensured.trackId, maxWords: options.maxWords, preset: options.preset })) next = addItem(next, caption);
    return next;
  });
  return timed.length;
}
