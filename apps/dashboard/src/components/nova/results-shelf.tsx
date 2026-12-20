'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { FileText, Loader2, Square, TriangleAlert, Workflow } from 'lucide-react';
import { previewKindFor, type ArtifactDto, type JobDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { AudioPlayer } from '../ui/audio-player';
import { Markdown } from '../ui/markdown';
import { SaveAppPrompt } from '@/components/apps/save-app-prompt';
import { HtmlPreview, isHtml } from '../ui/html-preview';
import { Modal } from '../ui/modal';
import type { StartedRef } from './use-turn-jobs';

/**
 * What Nova made, at a size worth looking at, without leaving her.
 *
 * The lane used to end in a row reading "Completed — image: 2026…_image.jpg ·
 * artifactId: 6c2w…" and an Open button, which is a receipt, not a result. The
 * viewer is the thing itself: the picture, a video that plays in place, a track
 * with a transport, a visual Nova designed, the text an answer tool wrote.
 *
 * **One at a time.** It was a grid of every result in the conversation, so the
 * newest picture was a 240-pixel card among twenty. The steps list beside it
 * chooses what shows here, and the newest result is chosen for you.
 *
 * Every viewer is the browser's own, as on the Files page.
 */
export function ResultsShelf({
  refs,
  selected,
  jobs,
  onOpen,
}: {
  refs: StartedRef[];
  /** The key of the result to show; the newest when nothing is chosen. */
  selected: string | null;
  jobs: Map<string, JobDto>;
  onOpen: (job: JobDto) => void;
}) {
  const ref = refs.find((one) => one.key === selected) ?? refs[0];

  if (!ref) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-sm text-text-faint">
        Pictures, clips, tracks, visuals and answers Nova makes show up here.
      </div>
    );
  }

  return (
    <div role="region" aria-label="Result" className="h-full p-3">
      {ref.runId ? (
        <RunCard key={ref.key} runId={ref.runId} />
      ) : (
        <JobCard key={ref.key} job={ref.jobId ? jobs.get(ref.jobId) : undefined} onOpen={onOpen} />
      )}
    </div>
  );
}

/** One card's frame. Its height follows the panel; its width follows the content. */
function Card({
  children,
  caption,
  status,
}: {
  children: React.ReactNode;
  caption: React.ReactNode;
  status: 'running' | 'done' | 'failed';
}) {
  return (
    <div
      className={clsx(
        'chat-in flex h-full w-full flex-col overflow-hidden rounded-2xl border bg-panel-raised/50',
        status === 'failed' ? 'border-state-failed/40' : status === 'running' ? 'border-state-running/30' : 'border-line-bright/40',
      )}
    >
      <div className="relative min-h-0 flex-1 bg-ink/40">{children}</div>
      <div className="flex min-w-0 items-center gap-2 border-t border-line-bright/25 px-3.5 py-2.5 text-xs">{caption}</div>
    </div>
  );
}

function JobCard({ job, onOpen }: { job: JobDto | undefined; onOpen: (job: JobDto) => void }) {
  const [reading, setReading] = useState(false);

  if (!job) {
    return (
      <Card status="running" caption={<span className="text-text-faint">Loading…</span>}>
        <Centered>
          <Loader2 size={16} className="animate-spin text-text-faint" aria-hidden />
        </Centered>
      </Card>
    );
  }

  const name = job.toolId;

  if (job.status === 'FAILED' || job.status === 'CANCELLED') {
    return (
      <Card
        status="failed"
        caption={
          <>
            <span className="truncate text-text-dim">{name}</span>
            <span className="ml-auto shrink-0 text-state-failed">
              {job.status === 'FAILED' ? 'Failed' : 'Stopped'}
            </span>
          </>
        }
      >
        <div className="flex h-full items-start gap-2 overflow-y-auto p-3 text-xs text-text-dim">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-state-failed" aria-hidden />
          <p className="line-clamp-6">{job.error ?? 'Stopped before it finished.'}</p>
        </div>
      </Card>
    );
  }

  if (job.status !== 'COMPLETED') {
    return (
      <Card
        status="running"
        caption={
          <>
            <span className="truncate text-text-dim">{name}</span>
            <StopJob jobId={job.id} />
          </>
        }
      >
        <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
          <Loader2 size={18} className="animate-spin text-signal" aria-hidden />
          <p className="line-clamp-2 text-xs text-text-dim">
            {job.progressMessage ?? (job.status === 'QUEUED' ? 'Waiting its turn' : 'Working')}
          </p>
          {job.progress ? (
            <div className="h-1 w-full overflow-hidden rounded-full bg-panel">
              <div className="h-full bg-signal" style={{ width: `${job.progress}%` }} />
            </div>
          ) : null}
        </div>
      </Card>
    );
  }

  const artifacts = job.artifacts ?? [];
  const first = artifacts[0];
  const text = textOf(job.output);

  if (!first && text) {
    return (
      <>
        <Card
          status="done"
          caption={
            <>
              <span className="truncate text-text-dim">{name}</span>
              <button
                type="button"
                onClick={() => setReading(true)}
                className="ml-auto shrink-0 text-text-dim hover:text-signal"
              >
                Read all
              </button>
            </>
          }
        >
          {/* Scrolls in place: a clamp cut answers off mid-sentence, and the
              overflow ran into the caption below it. */}
          <div className="h-full overflow-y-auto px-3 py-2 text-sm leading-relaxed text-text">
            <Markdown>{text}</Markdown>
          </div>
        </Card>
        {reading ? (
          <Modal open onClose={() => setReading(false)} title={name} size="lg">
            <div className="max-h-[70vh] overflow-y-auto px-5 py-4">
              <Markdown>{text}</Markdown>
            </div>
          </Modal>
        ) : null}
      </>
    );
  }

  if (!first) {
    const links = linksOf(job.output);
    return (
      <Card status="done" caption={<span className="truncate text-text-dim">{name}</span>}>
        {links.length > 0 ? (
          <ol className="h-full space-y-2 overflow-y-auto px-3 py-2">
            {links.map((link, index) => (
              <li key={index} className="min-w-0">
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-sm text-text hover:text-signal"
                  title={link.url}
                >
                  {link.title}
                </a>
                {link.snippet ? <p className="line-clamp-2 text-xs text-text-dim">{link.snippet}</p> : null}
              </li>
            ))}
          </ol>
        ) : job.output && typeof job.output === 'object' && Object.keys(job.output).length > 0 ? (
          <pre className="h-full overflow-auto px-3 py-2 font-code text-xs text-text-dim">
            {JSON.stringify(job.output, null, 2)}
          </pre>
        ) : (
          <Centered>
            <span className="text-xs text-text-faint">Finished. It produced no file or text.</span>
          </Centered>
        )}
      </Card>
    );
  }

  const kind = previewKindFor(first.mimeType, first.filename);
  const more = artifacts.length - 1;

  return (
    <Card
      status="done"
      caption={
        <>
          <span className="truncate text-text-dim" title={first.filename}>
            {name}
          </span>
          <button
            type="button"
            onClick={() => onOpen(job)}
            className="ml-auto shrink-0 text-text-dim hover:text-signal"
          >
            {more > 0 ? `All ${artifacts.length}` : 'Open'}
          </button>
        </>
      }
    >
      <Preview artifact={first} kind={kind} onOpen={() => onOpen(job)} />
    </Card>
  );
}

function Preview({
  artifact,
  kind,
  onOpen,
}: {
  artifact: ArtifactDto;
  kind: ReturnType<typeof previewKindFor>;
  onOpen: () => void;
}) {
  const src = api.artifacts.contentUrl(artifact.id);

  // A visual a tool designed: the page itself, not a File button.
  if (isHtml(artifact.mimeType, artifact.filename)) {
    return (
      <div className="flex h-full w-full flex-col">
        <div className="min-h-0 flex-1">
          <HtmlPreview artifactId={artifact.id} title={artifact.filename} />
        </div>
        <SaveAppPrompt artifact={artifact} />
      </div>
    );
  }

  switch (kind) {
    case 'image':
      return (
        <button type="button" onClick={onOpen} className="block h-full w-full" title="Open at full size">
          <img src={src} alt={artifact.filename} className="h-full w-full object-contain" />
        </button>
      );
    case 'video':
      return (
        <video
          src={src}
          poster={api.artifacts.posterUrl(artifact.id)}
          controls
          playsInline
          preload="metadata"
          className="h-full w-full object-contain"
        />
      );
    case 'audio':
      return (
        <div className="flex h-full flex-col justify-center gap-3 p-3">
          <p className="truncate text-xs text-text-dim" title={artifact.filename}>
            {artifact.filename}
          </p>
          <AudioPlayer src={src} />
        </div>
      );
    default:
      return (
        <button
          type="button"
          onClick={onOpen}
          className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-text-dim hover:text-text"
        >
          <FileText size={22} aria-hidden />
          <span className="max-w-full truncate text-xs">{artifact.filename}</span>
          <span className="text-xs text-text-faint">{kind === 'pdf' ? 'PDF' : 'File'}</span>
        </button>
      );
  }
}

/** A whole automation: its status and a way to it, since its files are many jobs'. */
function RunCard({ runId }: { runId: string }) {
  const run = useQuery({
    queryKey: ['nova', 'run', runId],
    queryFn: () => api.runs.get(runId),
    refetchInterval: (query) =>
      query.state.data && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(query.state.data.status) ? false : 10_000,
  });
  const status = run.data?.status;
  const nodes = run.data?.nodeRuns ?? [];
  const done = nodes.filter((node) => node.status === 'COMPLETED' || node.status === 'SKIPPED').length;

  return (
    <Card
      status={status === 'FAILED' ? 'failed' : status === 'COMPLETED' ? 'done' : 'running'}
      caption={
        <>
          <span className="truncate text-text-dim">Automation run</span>
          <Link href={`/runs/${runId}`} className="ml-auto shrink-0 text-text-dim hover:text-signal">
            Open run
          </Link>
        </>
      }
    >
      <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
        <Workflow size={20} className="text-text-dim" aria-hidden />
        <p className="text-sm text-text">{status ? statusWord(status) : 'Loading…'}</p>
        {nodes.length > 0 ? (
          <p className="tabular text-xs text-text-faint">
            {done} of {nodes.length} steps done
          </p>
        ) : null}
      </div>
    </Card>
  );
}

function StopJob({ jobId }: { jobId: string }) {
  const queryClient = useQueryClient();
  return (
    <button
      type="button"
      title="Stop this job"
      className="ml-auto flex shrink-0 items-center gap-1 text-text-dim hover:text-state-failed"
      onClick={async () => {
        await api.jobs.cancel(jobId).catch(() => undefined);
        await queryClient.invalidateQueries({ queryKey: ['nova', 'job', jobId] });
      }}
    >
      <Square size={10} aria-hidden />
      Stop
    </button>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center">{children}</div>;
}

function statusWord(status: string): string {
  switch (status) {
    case 'COMPLETED':
      return 'Finished';
    case 'FAILED':
      return 'Failed';
    case 'CANCELLED':
      return 'Stopped';
    case 'WAITING':
      return 'Waiting for your review';
    case 'QUEUED':
    case 'PENDING':
      return 'Waiting to start';
    default:
      return 'Running';
  }
}

/** The written answer in a job's output, if it wrote one. */
function textOf(output: unknown): string | null {
  if (typeof output === 'string') return output.trim() || null;
  if (!output || typeof output !== 'object') return null;
  const record = output as Record<string, unknown>;
  for (const key of ['text', 'answer', 'content', 'report', 'summary', 'markdown', 'script', 'caption', 'message']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Search-shaped output — an array of results with a title and a link — as a
 * list, whichever key a search tool happens to put it under.
 */
function linksOf(output: unknown): { title: string; url: string; snippet?: string }[] {
  if (!output || typeof output !== 'object') return [];
  const record = output as Record<string, unknown>;
  const list = ['results', 'items', 'organic', 'articles', 'links', 'sources']
    .map((key) => record[key])
    .find(Array.isArray) as unknown[] | undefined;
  return (list ?? [])
    .map((entry) => (entry ?? {}) as Record<string, unknown>)
    .map((entry) => {
      const url = [entry.url, entry.link, entry.href].find((value) => typeof value === 'string') as string | undefined;
      const title = [entry.title, entry.name].find((value) => typeof value === 'string') as string | undefined;
      const snippet = [entry.snippet, entry.description, entry.content, entry.summary].find(
        (value) => typeof value === 'string',
      ) as string | undefined;
      return url ? { url, title: title ?? url, ...(snippet ? { snippet } : {}) } : null;
    })
    .filter((entry): entry is { title: string; url: string; snippet?: string } => entry !== null)
    .slice(0, 20);
}
