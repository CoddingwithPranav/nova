'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { isTerminalStatus } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';

interface Scene { heading: string; body: string; accent: string; durationSeconds: number }

const FORMATS = [
  { value: '1280x720', label: 'Landscape · 1280×720' },
  { value: '720x1280', label: 'Portrait · 720×1280' },
  { value: '1080x1080', label: 'Square · 1080×1080' },
] as const;

const blank = (): Scene => ({ heading: 'A new idea', body: 'Shape this scene with a concise message.', accent: '#dff463', durationSeconds: 3 });

/**
 * The scene-video studio, as a `video.scene` Job.
 *
 * Submitting is `POST /jobs`; progress, cancel and the result come from the
 * Job itself. The standalone app's own render queue, progress file and
 * restart sweep are all things a Job already is — which is why this panel
 * has no state of its own beyond the form and the id it was given.
 */
export function VideoStudio({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [title, setTitle] = useState('');
  const [format, setFormat] = useState<(typeof FORMATS)[number]['value']>('1280x720');
  const [scenes, setScenes] = useState<Scene[]>([blank()]);
  const [jobId, setJobId] = useState<string | null>(null);

  const job = useQuery({
    queryKey: ['jobs', jobId],
    queryFn: () => api.jobs.get(jobId!),
    enabled: jobId !== null,
    refetchInterval: (query) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 1000),
  });

  useEffect(() => { if (!open) setJobId(null); }, [open]);

  const total = scenes.reduce((sum, s) => sum + (Number(s.durationSeconds) || 0), 0);
  const valid = title.trim() && scenes.every((s) => s.heading.trim() && s.body.trim() && /^#[0-9a-f]{6}$/i.test(s.accent) && s.durationSeconds >= 1 && s.durationSeconds <= 10) && total <= 60;

  const render = useMutation({
    mutationFn: () => api.jobs.create('video.scene', { title: title.trim(), format, scenes }),
    onSuccess: (created) => setJobId(created.id),
  });
  const cancel = useMutation({ mutationFn: () => api.jobs.cancel(jobId!), onSuccess: () => job.refetch() });

  const busy = jobId !== null && job.data !== undefined && !isTerminalStatus(job.data.status);
  const output = job.data?.output as { artifactId?: string } | null | undefined;
  const done = job.data?.status === 'COMPLETED' && output?.artifactId;

  const update = (index: number, patch: Partial<Scene>) => setScenes((c) => c.map((s, i) => (i === index ? { ...s, ...patch } : s)));

  return (
    <Modal open={open} onClose={onClose} title="Scene video" subtitle="Up to eight title-and-body scenes, rendered by Remotion from one trusted composition. No code is accepted." size="lg"
      footer={done ? <Button variant="primary" onClick={() => { setJobId(null); setScenes([blank()]); setTitle(''); }}>New render</Button>
        : <Button variant="primary" disabled={!valid || busy || render.isPending} onClick={() => render.mutate()}>Render video</Button>}>
      <div className="grid grid-cols-[minmax(0,1fr)_10rem] gap-3 max-sm:grid-cols-1">
        <Field label="Title"><input value={title} maxLength={100} disabled={busy} onChange={(e) => setTitle(e.target.value)} className={input} /></Field>
        <Field label="Format"><select value={format} disabled={busy} onChange={(e) => setFormat(e.target.value as typeof format)} className={input}>{FORMATS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}</select></Field>
      </div>

      <div className="mt-3 max-h-72 space-y-3 overflow-y-auto pr-1">
        {scenes.map((scene, index) => (
          <fieldset key={index} className="relative grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2 rounded-2xl border border-line-bright/50 p-3">
            <legend className="px-1.5 text-[10px] uppercase tracking-wide text-text-dim">Scene {index + 1}</legend>
            {scenes.length > 1 && !busy && <button type="button" aria-label="Remove scene" onClick={() => setScenes((c) => c.filter((_, i) => i !== index))} className="absolute -top-2.5 right-2 grid size-6 place-items-center rounded-full bg-panel text-state-failed"><X className="size-3" /></button>}
            <input className={`${input} col-span-2`} value={scene.heading} maxLength={100} disabled={busy} placeholder="Heading" onChange={(e) => update(index, { heading: e.target.value })} />
            <textarea className={`${input} col-span-2`} value={scene.body} maxLength={400} rows={2} disabled={busy} placeholder="Body" onChange={(e) => update(index, { body: e.target.value })} />
            <Field label="Accent"><input type="color" value={scene.accent} disabled={busy} onChange={(e) => update(index, { accent: e.target.value })} className={`${input} h-9 p-1`} /></Field>
            <Field label="Seconds"><input type="number" min={1} max={10} value={scene.durationSeconds} disabled={busy} onChange={(e) => update(index, { durationSeconds: Number(e.target.value) })} className={input} /></Field>
          </fieldset>
        ))}
      </div>
      {!busy && !done && <Button size="sm" className="mt-3" icon={<Plus className="size-3" />} disabled={scenes.length >= 8} onClick={() => setScenes((c) => [...c, blank()])}>Add scene</Button>}
      <p className="mt-2 text-[11px] text-text-faint">{total}s of 60s.</p>

      {jobId && job.data && (
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)_7rem_auto] items-center gap-3 rounded-2xl bg-panel-raised px-3 py-2 max-sm:grid-cols-1">
          <span>
            <strong className="block text-xs text-text">{labelFor(job.data.status)}</strong>
            <small className="block text-[11px] text-text-dim">{job.data.error ?? `${job.data.progress}%`}</small>
          </span>
          <progress value={job.data.progress} max={100} className="h-1.5 w-28 accent-signal" />
          {busy && <Button variant="danger" size="sm" onClick={() => cancel.mutate()}>Cancel</Button>}
        </div>
      )}
      {done && <video src={api.artifacts.contentUrl(output.artifactId!)} controls className="mt-4 max-h-80 w-full bg-ink" />}
    </Modal>
  );
}

const input = 'w-full rounded-xl border border-line-bright/50 bg-ink px-2.5 py-1.5 text-xs text-text focus:border-signal focus:outline-none disabled:opacity-60';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="flex flex-col gap-1"><span className="text-[9px] font-semibold uppercase tracking-wide text-text-dim">{label}</span>{children}</label>;
}

function labelFor(status: string): string {
  switch (status) {
    case 'QUEUED': case 'RESERVED': return 'Queued';
    case 'RUNNING': return 'Rendering';
    case 'COMPLETED': return 'Render complete';
    case 'FAILED': return 'Render failed';
    case 'CANCELLED': return 'Render cancelled';
    default: return status;
  }
}
