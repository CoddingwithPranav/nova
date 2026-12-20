'use client';

import { useState } from 'react';
import { ArrowDown, ArrowUp, Diamond, Plus, Trash2 } from 'lucide-react';
import { STATUS_CATEGORIES, WB_TONES, suggestProjectKey, type StatusCategory, type WbProjectDto, type WbTone } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';
import { Modal } from '../ui/modal';
import { Button } from '../ui/button';
import { useToast } from '../ui/toast';
import { useConfirm } from '../ui/confirm';
import { Glyph, tone } from '../glyph';
import { StatusDot } from './atoms';
import { useWbRefresh, useWorkboard } from './use-workboard';

const PROJECT_ICONS = ['folder-kanban', 'rocket', 'code', 'sparkles', 'lightbulb', 'graduation-cap', 'briefcase', 'heart', 'palette', 'flask-conical', 'target', 'building-2'];

export function TonePicker({ value, onChange }: { value: string; onChange: (tone: WbTone) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {WB_TONES.map((option) => (
        <button
          key={option}
          type="button"
          aria-label={option}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className="size-6 rounded-full ring-offset-2 ring-offset-[var(--color-panel)] transition-transform hover:scale-110 aria-pressed:ring-2 aria-pressed:ring-text"
          style={{ background: tone(option) }}
        />
      ))}
    </div>
  );
}

/** A new project: a name, a key its cards are numbered under, a colour and an icon. */
export function NewProjectModal({ open, onClose, workspaceId, onCreated }: { open: boolean; onClose: () => void; workspaceId: string; onCreated: (key: string) => void }) {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const taken = [...lab.projects.values()].map((project) => project.key);
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [color, setColor] = useState<WbTone>('signal');
  const [icon, setIcon] = useState('folder-kanban');
  const [workspace, setWorkspace] = useState(workspaceId);
  const effectiveKey = keyTouched ? key : name ? suggestProjectKey(name, taken) : '';
  const submit = async () => {
    try {
      const project = await wb.createProject({ workspaceId: workspace || workspaceId, name: name.trim(), key: effectiveKey || undefined, description: description.trim() || undefined, color, icon });
      await refresh();
      toast.success(`${name} is ready`);
      setName('');
      setKey('');
      setKeyTouched(false);
      setDescription('');
      onCreated(project.key);
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New project"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} onClick={() => void submit()}>
            Create project
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
          <Field label="Name">
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Nova" className="input" />
          </Field>
          <Field label="Key">
            <input
              value={effectiveKey}
              onChange={(event) => {
                setKeyTouched(true);
                setKey(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10));
              }}
              placeholder="NOVA"
              className="input tabular"
            />
          </Field>
        </div>
        <Field label="Description">
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What is this project for?" className="input min-h-16 py-2" />
        </Field>
        {lab.data && lab.data.workspaces.length > 1 ? (
          <Field label="Workspace">
            <select value={workspace} onChange={(event) => setWorkspace(event.target.value)} className="input">
              {lab.data.workspaces.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Colour">
          <TonePicker value={color} onChange={setColor} />
        </Field>
        <Field label="Icon">
          <div className="flex flex-wrap gap-1.5">
            {PROJECT_ICONS.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={icon === option}
                onClick={() => setIcon(option)}
                className="flex size-9 items-center justify-center rounded-xl border border-line text-text-dim aria-pressed:border-transparent aria-pressed:text-ink"
                style={icon === option ? { background: tone(color) } : undefined}
              >
                <Glyph name={option} size={16} />
              </button>
            ))}
          </div>
        </Field>
        <p className="text-xs text-text-faint">Starts with the eight standard statuses (Draft → Done) and four labels. Both can be changed in settings.</p>
      </div>
    </Modal>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[11px] font-medium text-text-faint">{label}</span>
      {children}
    </label>
  );
}

/** Everything about one project that is not its cards. */
export function ProjectSettings({ project, open, onClose }: { project: WbProjectDto; open: boolean; onClose: () => void }) {
  const lab = useWorkboard();
  const refresh = useWbRefresh();
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [newStatus, setNewStatus] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [milestone, setMilestone] = useState({ name: '', dueDate: '' });
  const act = (promise: Promise<unknown>, message?: string) =>
    promise.then(
      () => {
        void refresh();
        if (message) toast.success(message);
      },
      (error: Error) => toast.error(error.message),
    );
  const statuses = project.statuses;

  return (
    <Modal open={open} onClose={onClose} title={`${project.name} settings`} subtitle={<span className="tabular">{project.key}</span>} size="lg">
      <div className="space-y-6">
        <section className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">
            <input value={name} onChange={(event) => setName(event.target.value)} onBlur={() => name.trim() && name !== project.name && void act(wb.updateProject(project.id, { name: name.trim() }))} className="input" />
          </Field>
          <Field label="Lead">
            <select value={project.leadId ?? ''} onChange={(event) => void act(wb.updateProject(project.id, { leadId: event.target.value || null }))} className="input">
              <option value="">No lead</option>
              {lab.data?.users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="sm:col-span-2">
            <Field label="Description">
              <textarea value={description} onChange={(event) => setDescription(event.target.value)} onBlur={() => description !== (project.description ?? '') && void act(wb.updateProject(project.id, { description }))} className="input min-h-14 py-2" />
            </Field>
          </div>
          <Field label="Colour">
            <TonePicker value={project.color} onChange={(color) => void act(wb.updateProject(project.id, { color }))} />
          </Field>
          <Field label="Members">
            <div className="flex flex-wrap gap-1.5">
              {lab.data?.users.map((user) => {
                const member = project.memberIds.includes(user.id);
                return (
                  <button
                    key={user.id}
                    type="button"
                    onClick={() => void act(wb.updateProject(project.id, { memberIds: member ? project.memberIds.filter((id) => id !== user.id) : [...project.memberIds, user.id] }))}
                    className={member ? 'h-7 rounded-full bg-signal/15 px-2.5 text-xs text-text ring-1 ring-signal/40' : 'h-7 rounded-full border border-line px-2.5 text-xs text-text-faint hover:text-text-dim'}
                  >
                    {user.name}
                  </button>
                );
              })}
            </div>
          </Field>
        </section>

        <section className="space-y-2">
          <h3 className="text-[13px] font-semibold text-text">Workflow</h3>
          <p className="text-xs text-text-faint">The columns of the board, in order. The category decides what counts as done.</p>
          <ul className="space-y-1">
            {statuses.map((status, index) => (
              <li key={status.id} className="flex items-center gap-2 rounded-xl border border-line bg-panel px-2 py-1.5">
                <StatusDot color={status.color} category={status.category} size={12} />
                <input
                  defaultValue={status.name}
                  onBlur={(event) => event.target.value.trim() && event.target.value !== status.name && void act(wb.updateStatus(status.id, { name: event.target.value.trim() }))}
                  className="h-7 min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none"
                />
                <select value={status.category} onChange={(event) => void act(wb.updateStatus(status.id, { category: event.target.value as StatusCategory }))} className="h-7 rounded-lg border border-line bg-panel-raised px-1.5 text-xs text-text-dim">
                  {STATUS_CATEGORIES.map((category) => (
                    <option key={category}>{category}</option>
                  ))}
                </select>
                <select value={status.color} onChange={(event) => void act(wb.updateStatus(status.id, { color: event.target.value as WbTone }))} className="h-7 w-28 rounded-lg border border-line bg-panel-raised px-1.5 text-xs text-text-dim">
                  {WB_TONES.map((option) => (
                    <option key={option}>{option}</option>
                  ))}
                </select>
                <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => void act(wb.updateStatus(status.id, { position: (statuses[index - 2]?.position ?? statuses[index - 1]!.position - 2048) / 2 + statuses[index - 1]!.position / 2 }))} className="text-text-faint hover:text-text disabled:opacity-30">
                  <ArrowUp size={13} />
                </button>
                <button type="button" aria-label="Move down" disabled={index === statuses.length - 1} onClick={() => void act(wb.updateStatus(status.id, { position: statuses[index + 1]!.position / 2 + (statuses[index + 2]?.position ?? statuses[index + 1]!.position + 2048) / 2 }))} className="text-text-faint hover:text-text disabled:opacity-30">
                  <ArrowDown size={13} />
                </button>
                <button
                  type="button"
                  aria-label="Delete status"
                  disabled={statuses.length < 2}
                  onClick={async () => {
                    const target = statuses.find((other) => other.id !== status.id)!;
                    if (await confirm({ title: `Delete “${status.name}”?`, body: `Its cards move to “${target.name}”.`, confirmLabel: 'Delete', danger: true })) await act(wb.deleteStatus(status.id, target.id));
                  }}
                  className="text-text-faint hover:text-state-failed disabled:opacity-30"
                >
                  <Trash2 size={13} />
                </button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (newStatus.trim()) void act(wb.createStatus(project.id, { name: newStatus.trim(), color: 'state-queued', category: 'todo' })).then(() => setNewStatus(''));
            }}
            className="flex gap-2"
          >
            <input value={newStatus} onChange={(event) => setNewStatus(event.target.value)} placeholder="New status, e.g. QA" className="input h-8" />
            <Button type="submit" size="sm" icon={<Plus size={13} />}>
              Add
            </Button>
          </form>
        </section>

        <section className="space-y-2">
          <h3 className="text-[13px] font-semibold text-text">Labels</h3>
          <div className="flex flex-wrap gap-1.5">
            {project.labels.map((label) => (
              <span key={label.id} className="group inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-text" style={{ background: `color-mix(in oklab, ${tone(label.color)} 16%, transparent)` }}>
                <span className="size-2 rounded-full" style={{ background: tone(label.color) }} />
                {label.name}
                <button type="button" aria-label={`Delete ${label.name}`} onClick={() => void act(wb.deleteLabel(label.id))} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
                  <Trash2 size={11} />
                </button>
              </span>
            ))}
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (newLabel.trim()) void act(wb.createLabel(project.id, { name: newLabel.trim(), color: WB_TONES[(project.labels.length + 7) % WB_TONES.length]! })).then(() => setNewLabel(''));
            }}
            className="flex gap-2"
          >
            <input value={newLabel} onChange={(event) => setNewLabel(event.target.value)} placeholder="New label" className="input h-8" />
            <Button type="submit" size="sm" icon={<Plus size={13} />}>
              Add
            </Button>
          </form>
        </section>

        <section className="space-y-2">
          <h3 className="text-[13px] font-semibold text-text">Milestones</h3>
          <ul className="space-y-1">
            {project.milestones.map((entry) => (
              <li key={entry.id} className="flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2">
                <Diamond size={13} fill={entry.doneAt ? tone('state-completed') : 'none'} style={{ color: tone(entry.doneAt ? 'state-completed' : 'signal') }} />
                <span className="min-w-0 flex-1 truncate text-[13px] text-text">{entry.name}</span>
                <span className="tabular text-[11px] text-text-faint">
                  {entry.done}/{entry.total}
                  {entry.dueDate ? ` · ${entry.dueDate.slice(0, 10)}` : ''}
                </span>
                <button type="button" onClick={() => void act(wb.updateMilestone(entry.id, { done: !entry.doneAt }), entry.doneAt ? undefined : `${entry.name} complete!`)} className="text-xs text-text-dim hover:text-signal">
                  {entry.doneAt ? 'Reopen' : 'Complete'}
                </button>
                <button type="button" aria-label="Delete milestone" onClick={() => void act(wb.deleteMilestone(entry.id))} className="text-text-faint hover:text-state-failed">
                  <Trash2 size={13} />
                </button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (milestone.name.trim()) void act(wb.createMilestone(project.id, { name: milestone.name.trim(), dueDate: milestone.dueDate || null })).then(() => setMilestone({ name: '', dueDate: '' }));
            }}
            className="flex gap-2"
          >
            <input value={milestone.name} onChange={(event) => setMilestone({ ...milestone, name: event.target.value })} placeholder="Milestone, e.g. Beta launch" className="input h-8" />
            <input type="date" value={milestone.dueDate} onChange={(event) => setMilestone({ ...milestone, dueDate: event.target.value })} className="input h-8 w-40" />
            <Button type="submit" size="sm" icon={<Plus size={13} />}>
              Add
            </Button>
          </form>
        </section>

        <section className="flex items-center gap-2 border-t border-line pt-4">
          <span className="text-xs text-text-faint">Archiving hides the project and its board; nothing is deleted.</span>
          <Button className="ml-auto" variant="default" onClick={() => void act(wb.updateProject(project.id, { archived: !project.archivedAt }), project.archivedAt ? 'Restored' : 'Archived').then(onClose)}>
            {project.archivedAt ? 'Restore project' : 'Archive project'}
          </Button>
        </section>
      </div>
    </Modal>
  );
}
