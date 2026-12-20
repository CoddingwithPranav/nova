'use client';

import { useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useQuery } from '@tanstack/react-query';
import { Check, ExternalLink, MessageCircle, Plus, Swords, Trash2 } from 'lucide-react';
import { JOB_APPLICATION_STATUSES, REGIONS, chapterFor } from '@homelab/shared';
import { mo, type MoJob } from '@/lib/momentum-api';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { Glyph, tone } from '@/components/glyph';
import { useCelebrate, useMoRefresh, useToday } from '@/components/mo/use-momentum';
import { todayKey } from '@/components/wb/use-workboard';

const TONE = REGIONS.CAREER.tone;

/** BUILD YOUR FUTURE — the main campaign, the job search, and the monthly boss (spec §8). */
export default function CareerPage() {
  const today = useToday();
  return (
    <div className="space-y-6">
      <section className="rounded-[28px] p-6" style={{ background: `radial-gradient(120% 120% at 90% 0%, color-mix(in oklab, ${tone(TONE)} 22%, var(--color-panel)), var(--color-panel) 70%)` }}>
        <div className="text-[12px] font-semibold tracking-wide" style={{ color: tone(TONE) }}>
          BUILD YOUR FUTURE
        </div>
        <h2 className="mt-1 font-display text-[28px] font-semibold leading-tight text-text">{today.data?.profile.yearlyMission ?? '…'}</h2>
        {today.data?.daysToMission !== null && today.data ? <p className="mt-1 text-[14px] text-text-dim">{today.data.daysToMission} days to go. One mission at a time.</p> : null}
      </section>
      <Campaign />
      <Jobs />
      <Bosses />
    </div>
  );
}

function Campaign() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const query = useQuery({ queryKey: ['mo', 'campaign'], queryFn: mo.campaign });
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const milestones = query.data?.milestones ?? [];
  const selected = milestones.find((milestone) => milestone.key === (open ?? query.data?.current)) ?? milestones[0];
  return (
    <section className="panel rounded-[24px] p-5">
      <h2 className="font-display text-[20px] font-semibold text-text">The campaign map</h2>
      <div className="mt-4 overflow-x-auto pb-2">
        <ol className="flex min-w-max items-center">
          {milestones.map((milestone, index) => {
            const active = selected?.key === milestone.key;
            return (
              <li key={milestone.key} className="flex items-center">
                <button type="button" onClick={() => setOpen(milestone.key)} className="flex w-24 flex-col items-center gap-1.5 text-center" title={milestone.title}>
                  <span
                    className={clsx('flex size-12 items-center justify-center rounded-full ring-4 transition-transform', active ? 'scale-110 ring-[color-mix(in_oklab,var(--color-signal)_35%,transparent)]' : 'ring-transparent')}
                    style={{ background: milestone.complete ? tone('state-completed') : milestone.key === query.data?.current ? tone(TONE) : 'var(--color-panel-raised)' }}
                  >
                    {milestone.complete ? <Check size={20} strokeWidth={3} className="text-ink" /> : <Glyph name={milestone.icon} size={19} style={{ color: milestone.key === query.data?.current ? 'var(--color-ink)' : 'var(--color-text-dim)' }} />}
                  </span>
                  <span className={clsx('line-clamp-2 text-[11px] leading-tight', active ? 'font-semibold text-text' : 'text-text-dim')}>{milestone.title}</span>
                  <span className="tabular text-[10px] text-text-faint">
                    {milestone.done}/{milestone.total}
                  </span>
                </button>
                {index < milestones.length - 1 ? <span className="mb-10 h-0.5 w-6 rounded-full" style={{ background: milestone.complete ? tone('state-completed') : 'var(--color-line-bright)' }} /> : null}
              </li>
            );
          })}
        </ol>
      </div>
      {selected ? (
        <div className="mt-3 rounded-2xl bg-panel-raised/50 p-4">
          <h3 className="font-display text-[17px] font-semibold text-text">{selected.title}</h3>
          <p className="text-[13px] text-text-dim">{selected.blurb}</p>
          <ul className="mt-3 space-y-1">
            {selected.missions.map((mission) => (
              <li key={mission.id} className="group flex items-center gap-3 rounded-xl px-2 py-1.5 hover:bg-panel">
                <button
                  type="button"
                  aria-label={mission.doneAt ? 'Mark not done' : 'Mark done'}
                  onClick={() => void mo.updateMission(mission.id, { done: !mission.doneAt }).then((result) => (celebrate(result.celebration), query.refetch(), refresh()))}
                  className={clsx('flex size-5 shrink-0 items-center justify-center rounded-md border', mission.doneAt ? 'border-transparent text-ink' : 'border-line-bright hover:border-signal')}
                  style={mission.doneAt ? { background: tone('state-completed') } : undefined}
                >
                  {mission.doneAt ? <Check size={12} strokeWidth={3} /> : null}
                </button>
                <span className={clsx('min-w-0 flex-1 text-[13px]', mission.doneAt ? 'text-text-faint line-through' : 'text-text')}>{mission.title}</span>
                <button type="button" aria-label="Remove mission" onClick={() => void mo.deleteMission(mission.id).then(() => query.refetch())} className="text-text-faint opacity-0 hover:text-state-failed group-hover:opacity-100">
                  <Trash2 size={12} />
                </button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim()) void mo.createMission({ milestoneKey: selected.key, title: draft.trim() }).then(() => (setDraft(''), query.refetch()));
            }}
            className="mt-2 flex items-center gap-2 px-2"
          >
            <Plus size={14} className="text-text-faint" />
            <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Add your own mission" className="h-8 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-text-faint" />
          </form>
        </div>
      ) : null}
    </section>
  );
}

function Jobs() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const toast = useToast();
  const query = useQuery({ queryKey: ['mo', 'jobs'], queryFn: mo.jobs });
  const [editing, setEditing] = useState<Partial<MoJob> | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const jobs = query.data ?? [];
  const move = (id: string, status: MoJob['status']) =>
    mo.updateJob(id, { status }).then(
      (result) => (celebrate(result.celebration), query.refetch(), refresh()),
      (error: Error) => toast.error(error.message),
    );
  const columns = JOB_APPLICATION_STATUSES.filter((status) => status.key !== 'ARCHIVED');
  const applied = jobs.filter((job) => job.appliedAt).length;
  const interviews = jobs.filter((job) => ['SCHEDULED', 'TECHNICAL', 'FINAL', 'OFFER'].includes(job.status)).length;
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-display text-[20px] font-semibold text-text">Job search</h2>
        <span className="tabular text-[12px] text-text-faint">
          {jobs.length} tracked · {applied} applied · {interviews} interviewing
        </span>
        <Link href="/momentum/guide?thread=interview" className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-full border border-line px-3 text-xs text-text-dim hover:text-text">
          <MessageCircle size={13} /> Mock interview
        </Link>
        <button type="button" onClick={() => setEditing({ status: 'RESEARCHING', location: 'Remote' })} className="inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold text-ink" style={{ background: tone(TONE) }}>
          <Plus size={14} /> Add application
        </button>
      </div>
      <div className="flex gap-3 overflow-x-auto pb-2">
        {columns.map((status) => {
          const list = jobs.filter((job) => job.status === status.key);
          return (
            <div
              key={status.key}
              onDragOver={(event) => event.preventDefault()}
              onDrop={() => dragging && void move(dragging, status.key)}
              className="flex w-56 shrink-0 flex-col rounded-[20px] bg-panel/45 p-2"
            >
              <div className="flex items-center gap-2 px-1.5 pb-2 pt-1">
                <span className="size-2 rounded-full" style={{ background: tone(status.tone) }} />
                <span className="text-[12px] font-semibold text-text">{status.label}</span>
                <span className="tabular text-[11px] text-text-faint">{list.length}</span>
              </div>
              <div className="flex min-h-16 flex-col gap-1.5">
                {list.map((job) => (
                  <button
                    key={job.id}
                    type="button"
                    draggable
                    onDragStart={() => setDragging(job.id)}
                    onDragEnd={() => setDragging(null)}
                    onClick={() => setEditing(job)}
                    className="rounded-xl border border-line bg-panel px-3 py-2 text-left hover:border-line-bright"
                  >
                    <div className="truncate text-[13px] font-semibold text-text">{job.company}</div>
                    <div className="truncate text-[11px] text-text-dim">{job.role}</div>
                    <div className="mt-1 flex items-center gap-2 text-[10px] text-text-faint">
                      {job.quality ? <span>{'★'.repeat(job.quality)}</span> : null}
                      {job.followUpAt ? <span>follow up {job.followUpAt.slice(5)}</span> : null}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {editing ? <JobEditor job={editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), query.refetch(), refresh())} /> : null}
    </section>
  );
}

function JobEditor({ job, onClose, onSaved }: { job: Partial<MoJob>; onClose: () => void; onSaved: () => void }) {
  const celebrate = useCelebrate();
  const toast = useToast();
  const [form, setForm] = useState<Partial<MoJob>>({ interviews: [], improvements: [], ...job });
  const [interview, setInterview] = useState({ date: todayKey(), stage: '', feedback: '' });
  const set = (patch: Partial<MoJob>) => setForm({ ...form, ...patch });
  const save = async () => {
    try {
      const body = { ...form, url: form.url || null };
      const result = form.id ? await mo.updateJob(form.id, body) : await mo.createJob({ ...body, company: form.company ?? '', role: form.role ?? '' });
      celebrate(result.celebration);
      onSaved();
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={form.id ? `${form.company} · ${form.role}` : 'New application'}
      size="lg"
      footer={
        <>
          {form.id ? (
            <Button variant="ghost" onClick={() => void mo.deleteJob(form.id!).then(onSaved)} icon={<Trash2 size={13} />}>
              Delete
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!form.company?.trim() || !form.role?.trim()} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <input value={form.company ?? ''} onChange={(event) => set({ company: event.target.value })} placeholder="Company" className="input" />
        <input value={form.role ?? ''} onChange={(event) => set({ role: event.target.value })} placeholder="Role" className="input" />
        <select value={form.status} onChange={(event) => set({ status: event.target.value as MoJob['status'] })} className="input">
          {JOB_APPLICATION_STATUSES.map((status) => (
            <option key={status.key} value={status.key}>
              {status.label}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-2">
          <input value={form.url ?? ''} onChange={(event) => set({ url: event.target.value })} placeholder="Job link" className="input" />
          {form.url ? (
            <a href={form.url} target="_blank" rel="noreferrer noopener" className="text-text-faint hover:text-signal">
              <ExternalLink size={14} />
            </a>
          ) : null}
        </div>
        <input value={form.location ?? ''} onChange={(event) => set({ location: event.target.value })} placeholder="Location" className="input" />
        <input value={form.salary ?? ''} onChange={(event) => set({ salary: event.target.value })} placeholder="Salary range" className="input" />
        <label className="space-y-1">
          <span className="text-[11px] text-text-faint">Applied</span>
          <input type="date" value={form.appliedAt ?? ''} onChange={(event) => set({ appliedAt: event.target.value || null })} className="input" />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-text-faint">Follow up</span>
          <input type="date" value={form.followUpAt ?? ''} onChange={(event) => set({ followUpAt: event.target.value || null })} className="input" />
        </label>
        <div className="flex items-center gap-2 sm:col-span-2">
          <span className="text-[12px] text-text-dim">Application quality</span>
          {[1, 2, 3, 4, 5].map((value) => (
            <button key={value} type="button" onClick={() => set({ quality: value })} className={clsx('text-[18px]', (form.quality ?? 0) >= value ? 'text-state-cancelled' : 'text-line-bright')}>
              ★
            </button>
          ))}
        </div>
        <textarea value={form.notes ?? ''} onChange={(event) => set({ notes: event.target.value })} placeholder="Notes — what they need, why you fit" className="input min-h-20 py-2 sm:col-span-2" />
        <div className="space-y-2 sm:col-span-2">
          <h4 className="text-[12px] font-semibold text-text">Interviews and feedback</h4>
          {(form.interviews ?? []).map((entry, index) => (
            <div key={index} className="rounded-xl bg-panel-raised/50 px-3 py-2 text-[12px]">
              <span className="font-semibold text-text">{entry.stage}</span> <span className="text-text-faint">· {entry.date}</span>
              <p className="text-text-dim">{entry.feedback}</p>
            </div>
          ))}
          <div className="grid gap-2 sm:grid-cols-[120px_160px_minmax(0,1fr)_auto]">
            <input type="date" value={interview.date} onChange={(event) => setInterview({ ...interview, date: event.target.value })} className="input" />
            <input value={interview.stage} onChange={(event) => setInterview({ ...interview, stage: event.target.value })} placeholder="Stage" className="input" />
            <input value={interview.feedback} onChange={(event) => setInterview({ ...interview, feedback: event.target.value })} placeholder="What went well, what to improve" className="input" />
            <Button size="sm" disabled={!interview.stage.trim()} onClick={() => (set({ interviews: [...(form.interviews ?? []), interview] }), setInterview({ date: todayKey(), stage: '', feedback: '' }))}>
              Add
            </Button>
          </div>
        </div>
        <label className="space-y-1 sm:col-span-2">
          <span className="text-[11px] text-text-faint">Improvement areas (comma separated)</span>
          <input value={(form.improvements ?? []).join(', ')} onChange={(event) => set({ improvements: event.target.value.split(',').map((entry) => entry.trim()).filter(Boolean) })} placeholder="System design, talking through trade-offs" className="input" />
        </label>
      </div>
    </Modal>
  );
}

function Bosses() {
  const celebrate = useCelebrate();
  const refresh = useMoRefresh();
  const query = useQuery({ queryKey: ['mo', 'bosses'], queryFn: mo.bosses });
  const month = todayKey().slice(0, 7);
  const chapter = chapterFor(month);
  const current = (query.data ?? []).filter((boss) => boss.month === month);
  const [reflection, setReflection] = useState('');
  return (
    <section className="panel rounded-[24px] p-5">
      <div className="flex items-center gap-2">
        <Swords size={18} style={{ color: tone('state-failed') }} />
        <h2 className="font-display text-[20px] font-semibold text-text">Boss battle</h2>
        <span className="text-[12px] text-text-faint">· {chapter.title}</span>
      </div>
      <p className="text-[13px] text-text-dim">Once a month, one real-world challenge. Not a score — something you can point to.</p>
      {current.length === 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl bg-panel-raised/50 p-4">
          <span className="min-w-0 flex-1 text-[14px] text-text">Suggested: {chapter.boss}</span>
          <Button variant="primary" onClick={() => void mo.createBoss({ month, title: chapter.boss }).then(() => query.refetch())}>
            Accept the challenge
          </Button>
        </div>
      ) : (
        current.map((boss) => (
          <div key={boss.id} className="mt-3 space-y-2 rounded-2xl bg-panel-raised/50 p-4">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 font-display text-[17px] font-semibold text-text">{boss.title}</span>
              {boss.doneAt ? <span className="text-[12px] font-semibold text-state-completed">Defeated</span> : null}
            </div>
            {boss.doneAt ? (
              boss.reflection ? <p className="text-[13px] text-text-dim">{boss.reflection}</p> : null
            ) : (
              <>
                <textarea value={reflection} onChange={(event) => setReflection(event.target.value)} placeholder="When you have done it: what did it take, what did you learn?" className="input min-h-16 py-2" />
                <Button variant="primary" onClick={() => void mo.updateBoss(boss.id, { done: true, reflection: reflection || null }).then((result) => (celebrate(result.celebration), query.refetch(), refresh()))}>
                  I did it
                </Button>
              </>
            )}
          </div>
        ))
      )}
      {(query.data ?? []).filter((boss) => boss.month !== month).length ? (
        <ul className="mt-4 space-y-1">
          {(query.data ?? [])
            .filter((boss) => boss.month !== month)
            .map((boss) => (
              <li key={boss.id} className="flex items-center gap-2 text-[12px] text-text-dim">
                <span className="tabular text-text-faint">{boss.month}</span> {boss.title} {boss.doneAt ? <Check size={12} className="text-state-completed" /> : null}
              </li>
            ))}
        </ul>
      ) : null}
    </section>
  );
}
