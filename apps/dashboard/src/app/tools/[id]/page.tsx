'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft, Download, Play, RotateCcw, Workflow } from 'lucide-react';
import { isMiniApp, isTerminalStatus, type JobDto } from '@homelab/shared';
import { ApiError, api } from '@/lib/api';
import { SchemaForm, type FieldValues } from '@/components/schema-form';
import { ProgressBar, StatusBadge } from '@/components/status';
import { JsonViewer } from '@/components/ui/json-viewer';
import { ToolTile } from '@/components/flow/icon';
import { accentFor } from '@/components/flow/node-styles';
import { HtmlPreview } from '@/components/ui/html-preview';
import { SaveAppPrompt } from '@/components/apps/save-app-prompt';
import { formatBytes, jobElapsed } from '@/lib/format';

/**
 * Running one tool by hand.
 *
 * The same Job pipeline the automation layer uses — the form is generated from
 * the tool's schema, the submission goes through the same validation, and the
 * scheduler admits it against the same resource budget. That is what makes
 * this page useful for debugging a tool *before* putting it in a workflow (§9).
 */
export default function ToolRunPage() {
  const { id } = useParams<{ id: string }>();
  const [jobId, setJobId] = useState<string | null>(null);
  const [lastInput, setLastInput] = useState<FieldValues | null>(null);
  const [error, setError] = useState<string | null>(null);

  const tool = useQuery({ queryKey: ['tool', id], queryFn: () => api.tools.get(id) });

  const job = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => api.jobs.get(jobId as string),
    enabled: jobId !== null,
    refetchInterval: (query) =>
      query.state.data && isTerminalStatus(query.state.data.status) ? false : 1000,
  });

  const run = useMutation({
    mutationFn: (values: FieldValues) => api.jobs.create(id, values),
    onSuccess: (created) => {
      setError(null);
      setJobId(created.id);
    },
    onError: (cause: unknown) => setError(describeError(cause)),
  });

  if (tool.isPending) return <p className="eyebrow pulse">Loading tool</p>;
  if (!tool.data) return <p className="text-sm text-state-failed">No such tool.</p>;

  const data = tool.data;

  return (
    <>
      <header className="mb-6 flex flex-wrap items-start gap-4">
        <Link
          href="/tools"
          aria-label="Back to tools"
          className="glass grid size-10 shrink-0 place-items-center rounded-full text-text-dim transition-colors hover:text-text"
        >
          <ArrowLeft size={18} strokeWidth={1.75} />
        </Link>
        <ToolTile brand={data.node.brand} icon={data.node.icon} accent={accentFor(data.category)} size={56} />
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="font-display text-[26px] leading-tight font-bold tracking-tight text-text">{data.node.label || data.name}</h1>
          <p className="mt-1 max-w-[65ch] text-sm leading-relaxed text-text-dim">{data.description}</p>
          <div className="mt-3 flex flex-wrap gap-1.5">
            <MetaChip>
              <span className="capitalize">{data.category}</span>
            </MetaChip>
            <MetaChip>v{data.version}</MetaChip>
            <MetaChip>{Math.round(data.timeoutMs / 1000)} s timeout</MetaChip>
            <MetaChip>
              {data.retry.attempts} {data.retry.attempts === 1 ? 'attempt' : 'attempts'}
            </MetaChip>
            {data.resources.vramMb > 0 ? <MetaChip>{(data.resources.vramMb / 1024).toFixed(1)} GB VRAM</MetaChip> : null}
          </div>
        </div>
        <Link
          href="/automation"
          className="glass flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold text-text-dim transition-colors hover:border-signal/60 hover:text-text"
        >
          <Workflow size={15} strokeWidth={1.75} />
          Use in a workflow
        </Link>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start">
        <section className="panel">
          <PanelTitle title="Input" hint={data.enabled ? 'Fields marked * are needed' : undefined} />
          <div className="px-5 py-5">
            {data.enabled ? (
              <SchemaForm
                schema={data.inputSchema}
                submitting={run.isPending}
                submitLabel={`Run ${data.node.label || data.name}`}
                onSubmit={(values) => {
                  setLastInput(values);
                  run.mutate(values);
                }}
              />
            ) : (
              <p className="py-6 text-center text-sm text-text-dim">
                This tool is switched off. Turn it on from the Tools page to run it.
              </p>
            )}

            {error ? (
              <p className="mt-4 rounded-2xl border border-state-failed/30 bg-state-failed/8 px-4 py-3 font-code text-xs whitespace-pre-wrap text-state-failed">
                {error}
              </p>
            ) : null}

            {lastInput && jobId ? (
              <button
                type="button"
                onClick={() => run.mutate(lastInput)}
                disabled={run.isPending}
                className="mx-auto mt-3 flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-signal disabled:opacity-40"
              >
                <RotateCcw size={13} strokeWidth={1.75} />
                Run again with the same input
              </button>
            ) : null}
          </div>
        </section>

        {/* Beside a long form on a wide screen, the result stays in view. */}
        <section className="panel lg:sticky lg:top-0">
          <PanelTitle title="Result" />
          {job.data ? (
            <JobResult job={job.data} />
          ) : (
            <div className="flex flex-col items-center px-6 py-14 text-center">
              <span className="grid size-12 place-items-center rounded-[16px] border border-line-bright/50 bg-panel-raised/70 text-text-dim">
                <Play className="size-5" strokeWidth={1.75} />
              </span>
              <p className="mt-3 max-w-xs text-[13px] text-text-dim">Run the tool and its progress, files, log and output appear here.</p>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function JobResult({ job }: { job: JobDto }) {
  return (
    <div className="space-y-5 px-5 py-5">
      <div className="flex items-center justify-between gap-3">
        <StatusBadge status={job.status} />
        <Link
          href={`/jobs/${job.id}`}
          className="rounded-full px-3 py-1.5 text-xs font-medium text-text-dim transition-colors hover:bg-panel-raised/70 hover:text-signal"
        >
          Full job detail
        </Link>
      </div>

      <ProgressBar job={job} />

      <dl className="flex flex-wrap gap-2">
        <Field label="Elapsed" value={jobElapsed(job.startedAt, job.finishedAt)} />
        <Field label="Attempt" value={String(job.attempts)} />
        {job.blockedReason ? <Field label="Waiting" value={job.blockedReason} /> : null}
      </dl>

      {job.error ? (
        <p className="rounded-2xl border border-state-failed/30 bg-state-failed/8 px-4 py-3 text-[13px] text-state-failed">
          {job.error}
        </p>
      ) : null}

      {job.output !== null && job.output !== undefined ? (
        <OutputPanel output={job.output} />
      ) : null}

      {job.artifacts && job.artifacts.length > 0 ? (
        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-text">Files</h3>
          <ul className="space-y-2">
            {job.artifacts.map((artifact) => (
              <li key={artifact.id}>
                <a
                  href={api.artifacts.contentUrl(artifact.id, true)}
                  className="flex items-center gap-3 rounded-2xl border border-line-bright/40 bg-panel-raised/40 px-3.5 py-2.5 transition-colors hover:border-signal/50"
                >
                  <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-signal/12 text-signal">
                    <Download size={15} strokeWidth={1.75} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-text">{artifact.filename}</span>
                  <span className="tabular shrink-0 text-xs text-text-faint">{formatBytes(artifact.bytes)}</span>
                </a>
                {/* A mini app is tried here, and saved from here. */}
                {isMiniApp(artifact) ? (
                  <div className="mt-2 overflow-hidden rounded-2xl border border-line-bright/50">
                    <HtmlPreview artifactId={artifact.id} title={artifact.filename} className="h-[60vh] w-full border-0 bg-ink" />
                    <SaveAppPrompt artifact={artifact} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {job.events && job.events.length > 0 ? (
        <section>
          <h3 className="mb-2 text-[13px] font-semibold text-text">Log</h3>
          <ul className="max-h-48 space-y-1 overflow-y-auto rounded-2xl border border-line-bright/40 bg-ink/60 p-3">
            {job.events.map((event) => (
              <li key={event.id} className="flex gap-2 text-[11px]">
                <span className="tabular shrink-0 text-text-faint">
                  {event.createdAt.slice(11, 19)}
                </span>
                <span
                  className={clsx(
                    'min-w-0 flex-1 break-words',
                    event.level === 'ERROR'
                      ? 'text-state-failed'
                      : event.level === 'WARN'
                        ? 'text-state-cancelled'
                        : 'text-text-dim',
                  )}
                >
                  {event.message}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function OutputPanel({ output }: { output: unknown }) {
  return (
    <section>
      <h3 className="mb-2 text-[13px] font-semibold text-text">Output</h3>
      <JsonViewer value={output} className="max-h-80" />
    </section>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1.5 rounded-full border border-line-bright/40 bg-panel-raised/50 px-3 py-1 text-xs">
      <dt className="text-text-faint">{label}</dt>
      <dd className="tabular font-medium text-text">{value}</dd>
    </div>
  );
}

function MetaChip({ children }: { children: React.ReactNode }) {
  return <span className="rounded-full border border-line-bright/40 bg-panel/60 px-2.5 py-1 text-xs text-text-dim">{children}</span>;
}

function PanelTitle({ title, hint }: { title: string; hint?: string | undefined }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line-bright/25 px-5 py-3.5">
      <h2 className="font-display text-[15px] font-semibold text-text">{title}</h2>
      {hint ? <span className="text-xs text-text-faint">{hint}</span> : null}
    </div>
  );
}

/** Turns the API's Zod issue tree into one readable line per bad field. */
function describeError(cause: unknown): string {
  if (!(cause instanceof ApiError)) return 'Could not start the job.';

  const issues = cause.issues as
    | { properties?: Record<string, { errors?: string[] }> }
    | undefined;
  if (!issues?.properties) return cause.message;

  const lines = Object.entries(issues.properties)
    .flatMap(([field, detail]) => (detail.errors ?? []).map((message) => `${field}: ${message}`))
    .slice(0, 5);

  return lines.length > 0 ? lines.join('\n') : cause.message;
}
