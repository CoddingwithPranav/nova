'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Loader2 } from 'lucide-react';
import {
  isReelApprovalContext,
  isStoryApproval,
  previewKindFor,
  DECISION_PRESENTATION,
  REVIEWER_DECISIONS,
  type ApprovalDto,
  type ReviewerDecision,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { Segmented } from '@/components/ui/segmented';
import { AudioPlayer } from '@/components/ui/audio-player';
import { UploadKitCard } from '@/components/approvals/upload-kit';
import { ReelReviewCard } from '@/components/approvals/reel-review-card';
import { PageHeader } from '@/components/page-header';
import { useToast } from '@/components/ui/toast';
import { formatRelativeTime } from '@/lib/format';

/**
 * The review queue.
 *
 * A page of its own rather than a badge on the run view, because approvals are
 * pull work: somebody sits down to clear them, and the runs they belong to are
 * not what they are looking for. The run view links here for the other
 * direction.
 */
export default function ApprovalsPage() {
  const [showDecided, setShowDecided] = useState(false);
  // Stories waiting for a go-ahead are their own tab: approving one spends a
  // film's renders, where every other review is a finished video to post.
  const [tab, setTab] = useState<'reviews' | 'stories'>('reviews');

  const approvals = useQuery({
    queryKey: ['approvals', showDecided],
    queryFn: () => api.approvals.list(showDecided ? { all: true } : {}),
    // A run parks without anything pushing a notification, so the queue polls.
    refetchInterval: 10_000,
  });

  const all = approvals.data ?? [];
  const stories = all.filter((entry) => isStoryApproval(entry));
  const reviews = all.filter((entry) => !isStoryApproval(entry));
  const shown = tab === 'stories' ? stories : reviews;
  const pending = shown.filter((entry) => entry.decision === 'PENDING');
  const waiting = (list: ApprovalDto[]) => list.filter((entry) => entry.decision === 'PENDING').length;

  return (
    <>
      <PageHeader eyebrow="Review" title="Approvals">
        <span className="text-[11px] text-text-faint">
          {pending.length === 0
            ? 'Nothing is waiting on you.'
            : `${pending.length} run${pending.length === 1 ? '' : 's'} waiting on a decision.`}
        </span>
        <button
          type="button"
          onClick={() => setShowDecided((previous) => !previous)}
          className="rounded-xl border border-line-bright/50 px-2.5 py-1 text-[11px] text-text-dim hover:border-signal hover:text-text"
        >
          {showDecided ? 'Pending only' : 'Include decided'}
        </button>
      </PageHeader>

      <Segmented
        label="Approvals"
        value={tab}
        onChange={setTab}
        className="mb-4"
        segments={[
          { id: 'reviews', label: 'Reviews', count: waiting(reviews) },
          { id: 'stories', label: 'Stories', count: waiting(stories) },
        ]}
      />

      {approvals.isLoading ? (
        <p className="text-sm text-text-faint">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-line-bright/50 bg-panel px-4 py-6 text-sm text-text-faint">
          {tab === 'stories'
            ? 'No stories waiting. A long story lands here for your go-ahead before anything is rendered.'
            : 'No approvals. A workflow reaches this page by including a Human Approval node.'}
        </p>
      ) : (
        <ul className="space-y-3">
          {shown.map((approval) => (
            <ApprovalCard key={approval.id} approval={approval} />
          ))}
        </ul>
      )}
    </>
  );
}

function ApprovalCard({ approval }: { approval: ApprovalDto }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [comment, setComment] = useState('');
  const pending = approval.decision === 'PENDING';
  // A publisher below this gate whose account is already at its daily limit
  // will be skipped on approval (ADR 0026) — said here, above the button.
  const preview = useQuery({
    queryKey: ['run', approval.workflowRunId, 'publishing-preview'],
    queryFn: () => api.runs.publishingPreview(approval.workflowRunId),
    enabled: pending,
    refetchInterval: 60_000,
  });
  const skipWarnings = (preview.data ?? []).map((entry) => entry.warning).filter((warning): warning is string => Boolean(warning));

  // A reel review's comment is the channels it picked (reel-review-card.tsx),
  // never the free-text note below — so the decision carries its own comment
  // rather than the mutation closing over the textarea's state.
  const decide = useMutation({
    mutationFn: ({ decision, decisionComment }: { decision: ReviewerDecision; decisionComment?: string }) =>
      api.approvals.decide(approval.id, decision, decisionComment),
    onSuccess: (_result, { decision }) => {
      toast.success(OUTCOME_MESSAGE[decision]);
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const reelContext = isReelApprovalContext(approval.context) ? approval.context : null;

  return (
    <li className="rounded-2xl border border-line-bright/50 bg-panel">
      <div className="flex items-start gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1">
          {approval.category ? <span className="mb-1 inline-block rounded-full border border-signal-dim bg-signal/10 px-2 py-0.5 text-[10px] text-signal">{approval.category}</span> : null}
          <p className="font-display text-sm font-medium text-text">{approval.title}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-text-faint">
            <span>waiting {formatRelativeTime(approval.createdAt)}</span>
            <Link
              href={`/runs/${approval.workflowRunId}`}
              className="text-signal hover:underline"
            >
              open the run
            </Link>
            {approval.expiresAt ? (
              <span>
                {pending ? 'expires' : 'expired'} {formatRelativeTime(approval.expiresAt)}
              </span>
            ) : (
              <span>no expiry</span>
            )}
          </p>
        </div>
        {!pending ? (
          <span
            className={clsx('text-[11px]', DECIDED_TONE[approval.decision] ?? 'text-text-dim')}
          >
            {approval.decision.toLowerCase().replace('_', ' ')}
            {approval.reviewerName ? ` by ${approval.reviewerName}` : ''}
            {approval.decidedAt ? ` ${formatRelativeTime(approval.decidedAt)}` : ''}
          </span>
        ) : null}
      </div>

      {approval.instructions ? (
        <p className="whitespace-pre-wrap border-b border-line px-4 py-3 text-xs text-text-dim">
          {approval.instructions}
        </p>
      ) : null}

      {/* The files under review — the stitched video, the thumbnail — played
          here, so approving does not mean opening every upstream node first. */}
      {approval.attachments.length > 0 ? (
        <div className="grid gap-3 border-b border-line px-4 py-3 sm:grid-cols-2">
          {approval.attachments.map((id) => (
            <Attachment key={id} id={id} />
          ))}
        </div>
      ) : null}

      {/* What the reviewer is actually approving. Without it the screen says
          "approve?" and nothing else, and they have to open every upstream
          node to find out what. */}
      {approval.kit.length > 0 ? <UploadKitCard kit={approval.kit} /> : null}

      {approval.context !== null && approval.context !== undefined ? (
        approval.kit.length > 0 ? (
          <details className="border-b border-line px-4 py-2 text-[11px] text-text-faint">
            <summary className="cursor-pointer">What the node was given</summary>
            <pre className="mt-2 max-h-64 overflow-auto font-code text-text-dim">{JSON.stringify(approval.context, null, 2)}</pre>
          </details>
        ) : (
          <pre className="max-h-64 overflow-auto border-b border-line px-4 py-3 font-code text-[11px] text-text-dim">
            {JSON.stringify(approval.context, null, 2)}
          </pre>
        )
      ) : null}

      {pending && skipWarnings.length > 0 ? (
        <div className="border-b border-state-cancelled/30 bg-state-cancelled/5 px-4 py-2 text-[11px] text-state-cancelled">
          {skipWarnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
          <p className="mt-1 text-text-faint">The other platforms still post. Settings → Publishing raises an account&apos;s limit.</p>
        </div>
      ) : null}

      {pending && reelContext ? (
        // A reel review's one extra step: which channel(s), if any, Approve
        // carries into its automation (Task 7). Regenerate/Request changes
        // are not offered here — this gate has no downstream node to send an
        // instruction to; the API's own `applyReelDecision` only acts on
        // APPROVED or REJECTED.
        <ReelReviewCard
          sourceUrl={reelContext.sourceUrl}
          isPending={decide.isPending}
          pendingDecision={decide.variables?.decision}
          onApprove={(decisionComment) => decide.mutate({ decision: 'APPROVED', decisionComment })}
          onReject={() => decide.mutate({ decision: 'REJECTED' })}
        />
      ) : pending ? (
        <div className="space-y-2 px-4 py-3">
          <textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            rows={2}
            placeholder="A note for whoever reads this later (optional)"
            className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1.5 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
          />
          {/* The same four decisions Discord offers, from one table, so the
              two cannot drift. Regenerate and Request changes carry the note
              above to a downstream node, which is what makes them worth having
              over a plain rejection. */}
          <div className="flex flex-wrap gap-2">
            {REVIEWER_DECISIONS.map((value) => {
              const { label, emoji } = DECISION_PRESENTATION[value];
              return (
                <button
                  key={value}
                  type="button"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ decision: value, decisionComment: comment.trim() || undefined })}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs disabled:opacity-50',
                    BUTTON_TONE[value],
                  )}
                >
                  {decide.isPending && decide.variables?.decision === value ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <span aria-hidden>{emoji}</span>
                  )}
                  {label}
                </button>
              );
            })}
          </div>
          {comment.trim() === '' ? (
            <p className="text-[11px] text-state-cancelled">
              Say what to change — a regeneration with no instruction is a rejection that spends
              GPU quota.
            </p>
          ) : null}
        </div>
      ) : approval.comment ? (
        <p className="px-4 py-3 text-xs text-text-dim">{approval.comment}</p>
      ) : null}
    </li>
  );
}

/** One tone per decision, matching the state colours used everywhere else. */
const BUTTON_TONE: Record<ReviewerDecision, string> = {
  APPROVED: 'bg-state-completed/15 text-state-completed hover:bg-state-completed/25',
  REJECTED: 'bg-state-failed/15 text-state-failed hover:bg-state-failed/25',
  REGENERATE: 'bg-signal/15 text-signal hover:bg-signal/25',
  CHANGES_REQUESTED: 'bg-state-waiting/15 text-state-waiting hover:bg-state-waiting/25',
};

const DECIDED_TONE: Record<string, string> = {
  APPROVED: 'text-state-completed',
  REJECTED: 'text-state-failed',
  REGENERATE: 'text-signal',
  CHANGES_REQUESTED: 'text-state-waiting',
  EXPIRED: 'text-state-cancelled',
  CANCELLED: 'text-state-cancelled',
};

const OUTCOME_MESSAGE: Record<ReviewerDecision, string> = {
  APPROVED: 'Approved — the run continues.',
  REJECTED: 'Rejected.',
  REGENERATE: 'Sent back to be generated again.',
  CHANGES_REQUESTED: 'Changes requested.',
};

/**
 * A video to review, and what to do when this browser cannot play it.
 *
 * The lab's clips are H.264 + AAC, which every browser plays — except a
 * Firefox-based one on Linux (Zen, LibreWolf, Firefox itself) without a system
 * FFmpeg it recognises, which shows only "No video with supported format and
 * MIME type found" over the poster. A reviewer must still be able to see the
 * clip, so the failure says what it is and offers the file.
 */
function ReviewVideo({ id, url }: { id: string; url: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className="flex max-h-72 min-h-40 w-full flex-col items-center justify-center gap-2 rounded-2xl bg-ink p-4 text-center">
        <p className="text-xs text-text-dim">This browser could not play the video (H.264). The file is fine — open it another way:</p>
        <div className="flex gap-2 text-[11px]">
          <a href={api.artifacts.contentUrl(id, true)} className="rounded-full bg-signal px-2 py-1 text-ink hover:opacity-90">
            Download
          </a>
          <a href={url} target="_blank" rel="noreferrer" className="rounded-lg border border-line-bright/50 px-2 py-1 text-text-dim hover:border-signal hover:text-signal">
            Open in new tab
          </a>
        </div>
        <p className="text-[11px] text-text-faint">Chromium, or the phone app, plays it here.</p>
      </div>
    );
  }
  return (
    <video
      src={url}
      controls
      preload="metadata"
      poster={api.artifacts.posterUrl(id)}
      onError={() => setFailed(true)}
      className="max-h-72 w-full rounded-2xl bg-ink"
    />
  );
}

/** One attachment, rendered by what it is: a video plays, an image shows, anything else links. */
function Attachment({ id }: { id: string }) {
  const artifact = useQuery({ queryKey: ['artifact', id], queryFn: () => api.artifacts.get(id) });
  if (!artifact.data) return <div className="h-40 animate-pulse rounded-2xl bg-ink" />;
  const kind = previewKindFor(artifact.data.mimeType, artifact.data.filename);
  const url = api.artifacts.contentUrl(id);
  return (
    <figure className="min-w-0">
      {kind === 'video' ? (
        <ReviewVideo id={id} url={url} />
      ) : kind === 'image' ? (
        <img src={url} alt="" className="max-h-72 w-full rounded-2xl bg-ink object-contain" />
      ) : kind === 'audio' ? (
        <AudioPlayer src={url} preload="metadata" className="w-full" />
      ) : null}
      <figcaption className="mt-1 truncate text-[11px] text-text-dim">
        <Link href={`/files?q=${encodeURIComponent(artifact.data.filename)}`} className="hover:text-signal">
          {artifact.data.filename}
        </Link>
      </figcaption>
    </figure>
  );
}
