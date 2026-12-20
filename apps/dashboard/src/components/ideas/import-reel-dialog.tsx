'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { isTerminalRunStatus, type ContentIdea } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { IdeaCompareCard } from './idea-compare-card';

/**
 * "Make something inspired by this Reel" (docs/ideas-studio.md addendum).
 *
 * Submits the download → frame → inspire graph as one run
 * (`api.ideas.importReel`), polls it the same way "Research now" polls its
 * Jobs, and once it settles shows the new idea beside the topic's own
 * current idea — side by side, so the operator picks rather than the lab
 * silently adding a fourteenth idea nobody compares.
 */
export function ImportReelDialog({
  open,
  onClose,
  nicheKey,
  nicheLabel,
  current,
  replace = false,
}: {
  /** Change the topic's idea rather than add one: approving the review re-points the topic and its automation. */
  replace?: boolean;
  open: boolean;
  onClose: () => void;
  /** Unset when the operator has no topic yet — approving later creates one. */
  nicheKey?: string;
  nicheLabel?: string;
  /** The topic's own most recent idea, for the side-by-side — null when it has none yet. */
  current: ContentIdea | null;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<ContentIdea | null>(null);

  useEffect(() => {
    if (open) {
      setUrl('');
      setRunId(null);
      setResult(null);
    }
  }, [open]);

  const submit = useMutation({
    mutationFn: () => (replace && nicheKey ? api.ideas.reimagine(nicheKey, url.trim()) : api.ideas.importReel(url.trim(), nicheKey)),
    onSuccess: (r) => setRunId(r.runId),
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not start the import.'),
  });

  const run = useQuery({
    queryKey: ['runs', runId],
    queryFn: () => api.runs.get(runId!),
    enabled: Boolean(runId) && !result && !replace,
    refetchInterval: 3000,
  });

  useEffect(() => {
    if (!run.data || !isTerminalRunStatus(run.data.status)) return;
    if (run.data.status !== 'COMPLETED') {
      toast.error(`The import did not finish (${run.data.status.toLowerCase()}).`);
      setRunId(null);
      return;
    }
    // The worker writes the ContentIdea row after the inspire Job completes
    // (`ingestReelInspireOutput`) — a short race with this read, so the list
    // is asked for fresh rather than trusted from before the run finished.
    void queryClient
      .fetchQuery({
        queryKey: ['ideas', 'reel-import-result', nicheKey],
        queryFn: () => api.ideas.list({ ...(nicheKey ? { niche: nicheKey } : {}), status: ['NEW', 'SAVED', 'DISMISSED'], limit: 10 }),
      })
      .then((list) => {
        // Newest first (the list's own ordering): the row the completed run
        // just wrote is the first `reel-inspired` one seen.
        const found = list.ideas.find((idea) => idea.origin === 'reel-inspired');
        if (found) setResult(found);
        else toast.error('The run finished, but no idea was recorded — it may have been screened out.');
      })
      .finally(() => void queryClient.invalidateQueries({ queryKey: ['ideas'] }));
    // Only the run's own settlement should re-trigger this.
  }, [run.data?.status]);

  const working = submit.isPending || (Boolean(runId) && !result && !replace);

  if (replace) {
    return (
      <Modal open={open} onClose={onClose} title={`New idea for ${nicheLabel ?? 'this channel'}`} size="lg">
        <div className="space-y-3">
          {!runId ? (
            <>
              <p className="text-xs text-text-dim">
                Paste a reel whose idea {nicheLabel} should make instead. The lab makes one original video from it first; approve that video on
                Approvals and every video after it follows the new idea — same channel, automation and schedule. The old idea is kept under its
                earlier ideas. Nothing changes until you approve.
              </p>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://www.instagram.com/reel/..."
                disabled={working}
                className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none disabled:opacity-60"
              />
            </>
          ) : (
            <p className="text-xs text-text">The video is being made. Its review lands on Approvals under {nicheLabel}; approve it to switch the idea, reject it to keep the current one.</p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={onClose} disabled={submit.isPending}>
              {runId ? 'Done' : 'Cancel'}
            </Button>
            {!runId ? (
              <Button variant="primary" disabled={!url.trim() || submit.isPending} onClick={() => submit.mutate()}>
                Make a video of the new idea
              </Button>
            ) : null}
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open={open} onClose={onClose} title={nicheLabel ? `Inspired by a Reel — ${nicheLabel}` : 'Inspired by a Reel'} size="lg">
      {!result ? (
        <div className="space-y-3">
          <p className="text-xs text-text-dim">
            Paste an Instagram Reel's link. The lab reads its pacing, visual tone and music style — never its words, footage or music —
            and writes an original idea in that spirit{nicheLabel ? ` for ${nicheLabel}` : ' — approving the review later creates a topic for it'}.
          </p>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.instagram.com/reel/..."
            disabled={working}
            className="w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none disabled:opacity-60"
          />
          {working ? (
            <p className="flex items-center gap-2 text-xs text-text-dim">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> {submit.isPending ? 'Starting…' : `Reading the Reel — ${run.data?.status.toLowerCase() ?? 'queued'}…`}
            </p>
          ) : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={onClose} disabled={working}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!url.trim() || working} onClick={() => submit.mutate()}>
              Make an idea from it
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-text-dim">Compare the new idea against {current ? 'the topic\'s current one' : 'nothing yet — this topic has no other idea'}:</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <IdeaCompareCard label="Inspired by the Reel" idea={result} highlight />
            {current ? <IdeaCompareCard label="Current" idea={current} /> : null}
          </div>
          <div className="flex justify-end pt-2">
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
