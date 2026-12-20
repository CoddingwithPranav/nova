'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft } from 'lucide-react';
import { api } from '@/lib/api';
import { FileGlyph } from '@/components/files/file-icon';
import { formatBytes, formatRelativeTime, jobElapsed } from '@/lib/format';
import { ProgressBar, StatusBadge } from '@/components/status';
import { JsonViewer } from '@/components/ui/json-viewer';

const LEVEL_COLOR: Record<string, string> = {
  DEBUG: 'text-text-faint',
  INFO: 'text-text-dim',
  WARN: 'text-state-cancelled',
  ERROR: 'text-state-failed',
};

export default function JobDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const queryClient = useQueryClient();
  const router = useRouter();

  const job = useQuery({ queryKey: ['job', id], queryFn: () => api.jobs.get(id), refetchOnMount: 'always' });

  const cancel = useMutation({
    mutationFn: () => api.jobs.cancel(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['job', id] }),
  });

  const retry = useMutation({ mutationFn: () => api.jobs.retry(id) });

  if (job.isPending) return <p className="eyebrow pulse">Loading job</p>;
  if (job.isError || !job.data) {
    return (
      <p className="text-sm text-state-failed">
        Job not found.{' '}
        <Link href="/jobs" className="text-signal hover:underline">
          Back to jobs
        </Link>
      </p>
    );
  }

  const data = job.data;
  const active = data.status === 'RUNNING' || data.status === 'QUEUED';

  return (
    <>
      <header className="mb-6 flex flex-wrap items-start gap-3">
        <button
          type="button"
          onClick={() => router.back()}
          aria-label="Back to jobs"
          className="mt-1 text-text-faint transition-colors hover:text-text"
        >
          <ArrowLeft size={16} strokeWidth={1.75} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="eyebrow">Job · {data.id}</div>
          <h1 className="font-display mt-0.5 text-2xl font-bold tracking-tight text-text">
            {data.toolId}
          </h1>
        </div>
        <div className="flex items-center gap-2">
        {active ? (
          <button
            type="button"
            onClick={() => cancel.mutate()}
            disabled={cancel.isPending}
            className="rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-state-failed hover:text-state-failed disabled:opacity-40"
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            onClick={() => retry.mutate()}
            disabled={retry.isPending}
            className="rounded-xl border border-line-bright/50 px-3 py-1.5 text-xs text-text-dim transition-colors hover:border-signal hover:text-signal disabled:opacity-40"
          >
            Run again
          </button>
        )}
        </div>
      </header>

      <div className="panel mb-6 px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <StatusBadge status={data.status} />
          <dl className="tabular flex flex-wrap gap-6 text-xs text-text-dim">
            <Fact label="Elapsed" value={jobElapsed(data.startedAt, data.finishedAt)} />
            <Fact label="Attempts" value={String(data.attempts)} />
            <Fact label="Artifacts" value={String(data.artifacts?.length ?? 0)} />
          </dl>
        </div>
        <div className="mt-3">
          <ProgressBar job={data} />
        </div>
        {data.error ? (
          // The system already knows why this failed and often what to do
          // about it; the page used to show the sentence and nothing else,
          // so "failed" was all an operator saw where the row said "signed
          // out, press Sign in".
          <div className="mt-3 rounded-2xl border border-state-failed/30 bg-state-failed/5 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              {data.errorCode ? (
                <span className="rounded-lg border border-state-failed/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-state-failed">
                  {data.errorCode}
                </span>
              ) : null}
              <p className="min-w-0 flex-1 text-xs text-state-failed">{data.error}</p>
            </div>
            {data.remediation ? (
              <p className="mt-1.5 text-[11px] text-text-dim">{data.remediation}</p>
            ) : null}
          </div>
        ) : null}
        {data.outageSince ? (
          <p className="mt-3 rounded-lg border border-state-queued/30 bg-state-queued/5 px-3 py-2 text-[11px] text-state-queued">
            Waiting for the upstream to come back — parked {formatRelativeTime(data.outageSince)}. This
            spends no attempts; it is released within a minute of the gateway answering.
            {data.blockedReason ? ` ${data.blockedReason}` : ''}
          </p>
        ) : data.blockedReason ? (
          <p className="mt-3 text-[11px] text-text-dim">{data.blockedReason}</p>
        ) : null}
        {data.resumesGatewayJob ? (
          <p className="mt-2 text-[11px] text-text-dim">
            A generation is still in flight on the gateway (job{' '}
            <span className="">{data.resumesGatewayJob}</span>): running this again collects
            it rather than paying for a second one.
          </p>
        ) : null}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title="Input">
          <Code value={data.input} />
        </Panel>
        <Panel title="Output">
          {data.output ? <Code value={data.output} /> : <Muted>No output recorded.</Muted>}
        </Panel>
      </div>

      <Panel title="Artifacts" className="mt-6">
        {data.artifacts?.length ? (
          <ul className="divide-y divide-line">
            {data.artifacts.map((artifact) => (
              <li key={artifact.id} className="flex items-center gap-3 px-4 py-2.5">
                <FileGlyph
                  filename={artifact.filename}
                  mimeType={artifact.mimeType}
                  kind={artifact.kind}
                  size={15}
                />
                <div className="min-w-0 flex-1">
                  <Link
                    href="/files"
                    className="block truncate text-sm text-text hover:text-signal"
                  >
                    {artifact.filename}
                  </Link>
                  <div className="eyebrow mt-0.5">
                    {artifact.kind} · {formatBytes(artifact.bytes)}
                  </div>
                </div>
                <a
                  href={api.artifacts.contentUrl(artifact.id, true)}
                  className="shrink-0 text-[11px] text-text-dim hover:text-signal"
                >
                  Download
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <Muted>No artifacts produced.</Muted>
        )}
      </Panel>

      <Panel title="Timeline" className="mt-6">
        {data.events?.length ? (
          <ol className="divide-y divide-line">
            {data.events.map((event) => (
              <li key={event.id} className="flex gap-4 px-4 py-2">
                <time className="tabular shrink-0 text-[11px] text-text-faint">
                  {new Date(event.createdAt).toLocaleTimeString()}
                </time>
                <span className={clsx('text-[11px]', LEVEL_COLOR[event.level])}>
                  {event.level}
                </span>
                <span className="min-w-0 flex-1 text-xs text-text-dim">{event.message}</span>
                {event.progress !== null ? (
                  <span className="tabular text-[11px] text-text-faint">{event.progress}%</span>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          <Muted>No events recorded.</Muted>
        )}
      </Panel>
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="eyebrow">{label}</dt>
      <dd className="mt-0.5 text-text">{value}</dd>
    </div>
  );
}

function Panel({
  title,
  children,
  className,
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={clsx('panel', className)}>
      <h2 className="font-display border-b border-line px-4 py-2.5 text-sm font-medium text-text">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Code({ value }: { value: unknown }) {
  return <JsonViewer value={value} className="max-h-96 px-4 py-3" />;
}

function Muted({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-center text-sm text-text-faint">{children}</p>;
}
