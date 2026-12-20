'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EditProject, Timeline } from '@homelab/shared';
import { canRedo, canUndo, createHistory, push, redo, replace, undo, type History } from '@homelab/timeline';
import { api, ApiError } from '@/lib/api';

export type SaveState = 'saved' | 'saving' | 'dirty' | 'conflict' | 'error';

const AUTOSAVE_MS = 1200;

/**
 * The editor's whole state (docs/editor.md): the timeline under undo, the
 * selection, the playhead, and autosave. Every edit goes through `apply`
 * with a pure op from `@homelab/timeline`, so what the dashboard does is what
 * that package's tests prove.
 *
 * Autosave is a compare-and-swap on the project's `version`. A 409 means
 * another tab saved first; the editor stops saving and offers to reload
 * rather than overwrite a newer document.
 */
export function useEditor(project: EditProject) {
  const [history, setHistory] = useState<History<Timeline>>(() => createHistory(project.timeline));
  const [selection, setSelection] = useState<string[]>([]);
  const [playhead, setPlayhead] = useState(0);
  const [name, setName] = useState(project.name);
  const [save, setSave] = useState<SaveState>('saved');
  const version = useRef(project.version);
  const saved = useRef<{ timeline: Timeline; name: string }>({ timeline: project.timeline, name: project.name });
  // A drag replaces the present many times; its undo step starts from here.
  const dragBase = useRef<Timeline | null>(null);

  const timeline = history.present;

  const lastEdit = useRef<{ key: string; at: number } | null>(null);
  /**
   * One edit, one undo step — except that edits sharing a `coalesce` key less
   * than a second apart (a slider being dragged, a word being typed) fold into
   * the step the first of them made.
   */
  const apply = useCallback((op: (t: Timeline) => Timeline, coalesce?: string) => {
    const now = Date.now();
    const fold = coalesce !== undefined && lastEdit.current?.key === coalesce && now - lastEdit.current.at < 1000;
    lastEdit.current = coalesce !== undefined ? { key: coalesce, at: now } : null;
    setHistory((h) => (fold ? replace(h, op(h.present)) : push(h, op(h.present))));
  }, []);

  // Refs read outside state updaters: StrictMode runs an updater twice, and
  // one that consumed a ref would find it empty the second time.
  const historyRef = useRef(history);
  const nameRef = useRef(name);
  historyRef.current = history;
  nameRef.current = name;

  /** A live change with no undo step yet — call `commitDrag` to record one. */
  const preview = useCallback((op: (base: Timeline) => Timeline) => {
    const base = dragBase.current ?? historyRef.current.present;
    dragBase.current = base;
    setHistory((h) => replace(h, op(base)));
  }, []);

  const commitDrag = useCallback(() => {
    const base = dragBase.current;
    dragBase.current = null;
    if (!base) return;
    setHistory((h) => (base === h.present ? h : push({ ...h, present: base }, h.present)));
  }, []);

  const cancelDrag = useCallback(() => {
    const base = dragBase.current;
    dragBase.current = null;
    if (base) setHistory((h) => replace(h, base));
  }, []);

  const doUndo = useCallback(() => setHistory((h) => undo(h)), []);
  const doRedo = useCallback(() => setHistory((h) => redo(h)), []);

  // Selection drops ids that no longer exist (an undo removed them).
  useEffect(() => {
    setSelection((sel) => {
      const ids = new Set(timeline.items.map((i) => i.id));
      const kept = sel.filter((id) => ids.has(id));
      return kept.length === sel.length ? sel : kept;
    });
  }, [timeline]);

  // ---- Autosave ----
  const saving = useRef(false);
  const flush = useCallback(async () => {
    if (saving.current || save === 'conflict') return;
    const current = { timeline: historyRef.current.present, name: nameRef.current };
    if (current.timeline === saved.current.timeline && current.name === saved.current.name) return;
    if (dragBase.current) return; // mid-drag: save the result, not a frame of it
    saving.current = true;
    setSave('saving');
    try {
      const result = await api.editor.update(project.id, {
        version: version.current,
        ...(current.timeline !== saved.current.timeline ? { timeline: current.timeline } : {}),
        ...(current.name !== saved.current.name ? { name: current.name } : {}),
      });
      version.current = result.version;
      saved.current = current;
      const stillDirty = historyRef.current.present !== current.timeline || nameRef.current !== current.name;
      setSave(stillDirty ? 'dirty' : 'saved');
    } catch (error) {
      setSave(error instanceof ApiError && error.status === 409 ? 'conflict' : 'error');
    } finally {
      saving.current = false;
    }
  }, [project.id, save]);

  useEffect(() => {
    if (timeline === saved.current.timeline && name === saved.current.name) return;
    if (save === 'conflict') return;
    setSave((s) => (s === 'saving' ? s : 'dirty'));
    const timer = setTimeout(() => void flush(), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [timeline, name, flush, save]);

  // Leaving with unsaved edits: one last save, and the browser's own prompt.
  useEffect(() => {
    const onLeave = (event: BeforeUnloadEvent) => {
      if (historyRef.current.present !== saved.current.timeline) {
        void flush();
        event.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, [flush]);

  /** After a conflict: take the newer saved document and drop local edits. */
  const reload = useCallback(async () => {
    const fresh = await api.editor.get(project.id);
    version.current = fresh.version;
    saved.current = { timeline: fresh.timeline, name: fresh.name };
    setHistory(createHistory(fresh.timeline));
    setName(fresh.name);
    setSave('saved');
  }, [project.id]);

  const selectedItems = useMemo(() => timeline.items.filter((i) => selection.includes(i.id)), [timeline, selection]);

  return {
    projectId: project.id,
    timeline,
    apply,
    preview,
    commitDrag,
    cancelDrag,
    undo: doUndo,
    redo: doRedo,
    canUndo: canUndo(history),
    canRedo: canRedo(history),
    selection,
    selectedItems,
    setSelection,
    playhead,
    setPlayhead,
    name,
    setName,
    save,
    flush,
    reload,
  };
}

export type EditorApi = ReturnType<typeof useEditor>;
