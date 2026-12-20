'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { useRouter } from 'next/navigation';
import { CARD_TYPES, CARD_TYPE_IDS, PRIORITIES, PRIORITY_LABEL, type CardType, type Priority } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { useToast } from '../ui/toast';
import { PriorityIcon, TypeGlyph } from './atoms';
import { useWbRefresh, useWorkboard } from './use-workboard';

interface CaptureOptions {
  projectId?: string | null;
  statusId?: string;
  type?: CardType;
  dueDate?: string;
}

const CaptureContext = createContext<(options?: CaptureOptions) => void>(() => undefined);

export function useQuickCapture() {
  return useContext(CaptureContext);
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/**
 * Quick Capture: a thought becomes a card in two keystrokes, from any page of
 * the lab. `C` opens it anywhere nothing is being typed; with no project it
 * lands in the Idea Inbox — capture first, organise later.
 */
export function QuickCaptureProvider({ children }: { children: ReactNode }) {
  const [options, setOptions] = useState<CaptureOptions | null>(null);
  const open = useCallback((next?: CaptureOptions) => setOptions(next ?? {}), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'c' || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      setOptions((current) => current ?? {});
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <CaptureContext.Provider value={open}>
      {children}
      {options ? <CaptureDialog initial={options} onClose={() => setOptions(null)} /> : null}
    </CaptureContext.Provider>
  );
}

function CaptureDialog({ initial, onClose }: { initial: CaptureOptions; onClose: () => void }) {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<CardType>(initial.type ?? (initial.projectId ? 'TASK' : 'IDEA'));
  const [projectId, setProjectId] = useState<string>(initial.projectId ?? '');
  const [priority, setPriority] = useState<Priority>('none');
  const [dueDate, setDueDate] = useState(initial.dueDate ?? '');
  const [templateId, setTemplateId] = useState('');
  const [keepOpen, setKeepOpen] = useState(false);
  const [options, setOptions] = useState(!!initial.dueDate);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const projects = [...lab.projects.values()];
  const templates = (lab.data?.templates ?? []).filter((template) => !template.projectId || template.projectId === projectId);

  useEffect(() => {
    titleRef.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const card = await wb.createCard({
        title: title.trim(),
        description: description.trim() || undefined,
        type,
        projectId: projectId || null,
        statusId: projectId && initial.projectId === projectId ? initial.statusId : undefined,
        priority,
        dueDate: dueDate || null,
        templateId: templateId || undefined,
      });
      void refresh();
      toast.success(card.key ? `Created ${card.key}` : 'Saved to the Idea Inbox');
      if (keepOpen) {
        setTitle('');
        setDescription('');
        titleRef.current?.focus();
      } else onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-ink/55 px-3 pt-[12vh] backdrop-blur-[2px]" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div role="dialog" aria-label="Quick capture" className="glass panel-in w-full max-w-xl overflow-hidden rounded-[22px]">
        <div className="flex items-center gap-1 px-4 pt-3">
          {CARD_TYPE_IDS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setType(option)}
              className={clsx('inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors', type === option ? 'bg-panel-raised text-text ring-1 ring-line-bright' : 'text-text-faint hover:text-text-dim')}
            >
              <TypeGlyph type={option} size={12} />
              {CARD_TYPES[option].label}
            </button>
          ))}
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="px-4 pb-3 pt-2"
        >
          <input
            ref={titleRef}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={type === 'IDEA' ? 'What is the idea?' : type === 'BUG' ? 'What is broken?' : `${CARD_TYPES[type].label} title`}
            className="w-full bg-transparent font-display text-[19px] font-semibold text-text outline-none placeholder:text-text-faint"
          />
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void submit();
            }}
            placeholder="Details, if you have them (optional)"
            className="field-sizing-content mt-1 max-h-48 min-h-10 w-full resize-none bg-transparent text-[13px] text-text-dim outline-none placeholder:text-text-faint"
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Chip>
              <select value={projectId} onChange={(event) => setProjectId(event.target.value)} aria-label="Project" className="bg-transparent text-xs text-text outline-none">
                <option value="">Idea Inbox</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Chip>
            {options ? (
            <>
            <Chip>
              <PriorityIcon priority={priority} size={12} />
              <select value={priority} onChange={(event) => setPriority(event.target.value as Priority)} aria-label="Priority" className="bg-transparent text-xs text-text outline-none">
                {PRIORITIES.map((option) => (
                  <option key={option} value={option}>
                    {PRIORITY_LABEL[option]}
                  </option>
                ))}
              </select>
            </Chip>
            <Chip>
              <input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} aria-label="Due date" className="bg-transparent text-xs text-text outline-none [color-scheme:inherit]" />
            </Chip>
            {templates.length ? (
              <Chip>
                <select value={templateId} onChange={(event) => setTemplateId(event.target.value)} aria-label="Template" className="bg-transparent text-xs text-text outline-none">
                  <option value="">No template</option>
                  {templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                    </option>
                  ))}
                </select>
              </Chip>
            ) : null}
            </>
            ) : (
              <button type="button" onClick={() => setOptions(true)} className="h-7 rounded-full px-2.5 text-xs text-text-faint hover:text-text">
                More options
              </button>
            )}
          </div>
          <div className="mt-3 flex items-center gap-3 border-t border-line pt-3">
            <label className="flex items-center gap-1.5 text-xs text-text-faint">
              <input type="checkbox" checked={keepOpen} onChange={(event) => setKeepOpen(event.target.checked)} className="accent-[var(--color-signal)]" />
              Create more
            </label>
            <button type="button" onClick={() => (onClose(), router.push('/workboard/inbox'))} className="text-xs text-text-faint hover:text-text-dim">
              Open Inbox
            </button>
            <span className="ml-auto text-[11px] text-text-faint">Enter to save · Esc to close</span>
            <button type="submit" disabled={!title.trim() || busy} className="h-8 rounded-full bg-signal px-4 text-xs font-semibold text-ink disabled:opacity-40">
              {busy ? 'Saving…' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Chip({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line bg-panel px-2.5">{children}</span>;
}
