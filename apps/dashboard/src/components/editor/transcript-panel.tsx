'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Loader2, Scissors } from 'lucide-react';
import type { ContentIdea, MediaItem } from '@homelab/shared';
import { useQuery } from '@tanstack/react-query';
import { appendStoryboard, cutWords, wordsInItem } from '@homelab/timeline';
import { api } from '@/lib/api';
import { ensureStoryboard, useMakeVideo } from '@/components/ideas/make-video';
import { transcriptOf } from './captions';
import type { EditorApi } from './use-editor';

/**
 * Text-based editing (docs/editor.md, Descript's idea): the selected clip's
 * speech as words. Click a word to jump there; click and shift-click to pick a
 * stretch, Delete (or the button) cuts it out of the clip and closes the gap.
 * The transcript is the whole source's, kept on every item that uses it, so
 * it is transcribed once however many times the clip is cut.
 */
type Notify = (kind: 'success' | 'error' | 'info', message: string) => void;

/**
 * The Script tab (docs/editor.md): this video's script when it was made from
 * an idea — hook, story, each scene's words and voice line — or your saved
 * ideas to bring into it; and, for a selected clip with speech, its words to
 * cut by.
 */
export function TranscriptPanel({ editor, notify, ideaId }: { editor: EditorApi; notify: Notify; ideaId: string | null }) {
  const item = editor.selectedItems.length === 1 && editor.selectedItems[0]!.type === 'media' && editor.selectedItems[0]!.mediaKind !== 'image' ? (editor.selectedItems[0] as MediaItem) : null;
  return (
    <div className="h-full overflow-y-auto">
      {ideaId ? <IdeaScript editor={editor} ideaId={ideaId} /> : <YourIdeas editor={editor} notify={notify} />}
      <section className="border-t border-line">
        <h3 className="px-3 pt-3 text-[10px] uppercase tracking-wide text-text-faint">Cut by words</h3>
        {item ? <WordCutter key={item.id} editor={editor} item={item} notify={notify} /> : <p className="p-3 text-[10px] text-text-faint">Select a clip with speech to edit it by its words.</p>}
      </section>
    </div>
  );
}

/** The project's idea: its hook and story, and each scene as planned. Clicking a scene finds it on the timeline. */
function IdeaScript({ editor, ideaId }: { editor: EditorApi; ideaId: string }) {
  const idea = useQuery({ queryKey: ['ideas', 'one', ideaId], queryFn: () => api.ideas.get(ideaId), staleTime: 60_000 });
  if (idea.isLoading) return <p className="p-3 text-[11px] text-text-faint">Loading the script…</p>;
  if (!idea.data) return <p className="p-3 text-[11px] text-text-faint">This video's idea is gone.</p>;
  const { title, hook, story, storyboard } = idea.data;
  const jump = (scene: number) => {
    const hit = editor.timeline.items.find((i) => (i.type === 'pending' ? i.plan['scene'] === scene : i.type === 'media' && i.mediaKind !== 'audio' ? i.origin?.scene === scene : false));
    if (!hit) return;
    editor.setSelection([hit.id]);
    editor.setPlayhead(hit.from);
  };
  return (
    <section className="space-y-2 p-3">
      <h3 className="text-[10px] uppercase tracking-wide text-text-faint">This video's script</h3>
      <div className="font-display text-sm font-bold text-text">{title}</div>
      {hook ? <p className="text-xs text-text-dim"><span className="text-[10px] text-text-faint">Hook · </span>{hook}</p> : null}
      {story ? <p className="text-xs leading-relaxed text-text-dim">{story}</p> : null}
      {storyboard ? (
        <ol className="space-y-1.5">
          {storyboard.shots.map((shot, index) => (
            <li key={index}>
              <button type="button" onClick={() => jump(index)} className="w-full rounded-xl border border-line-bright/50 bg-panel-raised p-2 text-left hover:border-signal-dim">
                <div className="text-[10px] uppercase tracking-wide text-text-faint">Scene {index + 1} · {shot.durationSeconds}s</div>
                <div className="text-[11px] text-text-dim">{shot.prompt}</div>
                {shot.caption ? <div className="mt-1 text-[10px] text-text">“{shot.caption}”</div> : null}
                {shot.voice ? <div className="mt-0.5 text-[10px] italic text-text-faint">Voice: {shot.voice}</div> : null}
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

/** Saved ideas, to bring one's scenes into this video — or to make it a video of its own. */
function YourIdeas({ editor, notify }: { editor: EditorApi; notify: Notify }) {
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState<{ id: string; text: string } | null>(null);
  const saved = useQuery({ queryKey: ['ideas', 'saved-for-editor'], queryFn: () => api.ideas.list({ status: ['SAVED'], limit: 100 }) });
  const rows = (saved.data?.ideas ?? []).filter((i) => !search.trim() || `${i.title} ${i.hook}`.toLowerCase().includes(search.trim().toLowerCase()));
  const use = async (idea: ContentIdea) => {
    try {
      const storyboard = await ensureStoryboard(idea, (text) => setBusy({ id: idea.id, text }));
      editor.apply((t) => appendStoryboard(t, storyboard));
      notify('success', `${storyboard.shots.length} scenes from “${idea.title}” added — generate them in the Scenes tab`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="space-y-2 p-3">
      <h3 className="text-[10px] uppercase tracking-wide text-text-faint">Your ideas</h3>
      <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search saved ideas" className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-[11px] text-text outline-none placeholder:text-text-faint" />
      {saved.isLoading ? <p className="text-[10px] text-text-faint">Loading…</p> : null}
      {!saved.isLoading && rows.length === 0 ? <p className="text-[10px] text-text-faint">No saved ideas. Save the ones you want to make on the Ideas page.</p> : null}
      {rows.map((idea) => (
        <IdeaCard key={idea.id} idea={idea} busy={busy?.id === idea.id ? busy.text : null} disabled={!!busy} onUse={() => void use(idea)} />
      ))}
    </section>
  );
}

function IdeaCard({ idea, busy, disabled, onUse }: { idea: ContentIdea; busy: string | null; disabled: boolean; onUse: () => void }) {
  const { making, make, dialog } = useMakeVideo(idea);
  return (
    <div className="space-y-1 rounded-2xl border border-line-bright/50 bg-panel-raised p-2">
      <div className="text-xs font-medium text-text">{idea.title}</div>
      {idea.hook ? <p className="line-clamp-2 text-[11px] text-text-dim">{idea.hook}</p> : null}
      <div className="flex gap-1">
        <button type="button" disabled={disabled || !!making} onClick={onUse} className="flex flex-1 items-center justify-center gap-1 rounded-full border border-signal-dim bg-signal/10 px-1.5 py-1 text-[10px] text-signal disabled:opacity-50">
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          {busy ?? 'Use in this video'}
        </button>
        <button type="button" disabled={disabled || !!making} onClick={() => void make()} className="rounded-xl border border-line-bright/50 px-1.5 py-1 text-[10px] text-text-dim hover:text-signal disabled:opacity-50">
          {making ?? 'Make a video'}
        </button>
      </div>
      {dialog}
    </div>
  );
}

function WordCutter({ editor, item, notify }: { editor: EditorApi; item: MediaItem; notify: Notify }) {
  const [status, setStatus] = useState<string | null>(null);
  const [picked, setPicked] = useState<{ from: number; to: number } | null>(null);
  const fps = editor.timeline.fps;
  const words = useMemo(() => wordsInItem(item, fps), [item, fps]);

  const transcribe = async () => {
    try {
      const words = await transcriptOf(editor, item, setStatus);
      if (words.length === 0) notify('info', 'No speech found in that clip');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setStatus(null);
    }
  };

  const selected = picked ? words.filter((w) => w.index >= picked.from && w.index <= picked.to).map((w) => w.index) : [];
  const cut = () => {
    if (!selected.length) return;
    let removed = 0;
    editor.apply((t) => {
      const result = cutWords(t, item.id, selected);
      removed = result.removedFrames;
      return result.timeline;
    });
    setPicked(null);
    notify('success', `Cut ${selected.length} word${selected.length === 1 ? '' : 's'}${removed ? ` (${(removed / fps).toFixed(1)}s)` : ''} — undo brings them back`);
  };

  return (
    <div className="flex flex-col" onKeyDown={(e) => {
        // Handled here, and marked so the page's own Delete (remove the clip) stands aside.
        if ((e.key === 'Delete' || e.key === 'Backspace') && selected.length) {
          e.preventDefault();
          cut();
        }
      }}
      tabIndex={-1}>
      <div className="flex items-center gap-2 border-b border-line p-2">
        {item.transcript?.length ? (
          <button type="button" disabled={!selected.length} onClick={cut} className="flex items-center gap-1 rounded-full border border-signal-dim bg-signal/10 px-2 py-1 text-[11px] text-signal disabled:opacity-40">
            <Scissors className="h-3 w-3" /> Cut {selected.length || ''} word{selected.length === 1 ? '' : 's'}
          </button>
        ) : (
          <button type="button" disabled={!!status} onClick={() => void transcribe()} className="rounded-full border border-signal-dim bg-signal/10 px-2 py-1 text-[11px] text-signal disabled:opacity-40">
            Transcribe this clip
          </button>
        )}
        {status ? (
          <span className="flex items-center gap-1 text-[10px] text-text-dim">
            <Loader2 className="h-3 w-3 animate-spin" /> {status}
          </span>
        ) : null}
      </div>
      <div className="p-3 leading-7">
        {item.transcript?.length && words.length === 0 ? <p className="text-[11px] text-text-faint">No words in the part this clip plays.</p> : null}
        {words.map((w) => {
          const on = selected.includes(w.index);
          const at = Math.round(item.from + (w.start * fps - item.sourceInFrames) / item.speed);
          const playing = editor.playhead >= at && editor.playhead < Math.round(item.from + (w.end * fps - item.sourceInFrames) / item.speed);
          return (
            <button
              key={w.index}
              type="button"
              onClick={(e) => {
                editor.setPlayhead(Math.max(item.from, at));
                setPicked(e.shiftKey && picked ? { from: Math.min(picked.from, w.index), to: Math.max(picked.to, w.index) } : { from: w.index, to: w.index });
              }}
              className={clsx('mr-1 rounded-full px-0.5 text-sm', on ? 'bg-state-failed/25 text-text line-through' : playing ? 'bg-signal/20 text-text' : 'text-text-dim hover:bg-panel-raised/70 hover:text-text')}
            >
              {w.text}
            </button>
          );
        })}
      </div>
      {item.transcript?.length ? <p className="border-t border-line p-2 text-[10px] text-text-faint">Click a word, shift-click another to pick a stretch, then Cut — or press Delete.</p> : null}
    </div>
  );
}
