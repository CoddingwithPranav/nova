'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { previewKindFor, type ArtifactListItem } from '@homelab/shared';
import { api, API_URL } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { expiryLabel } from './file-views';

/**
 * Everything known about one file.
 *
 * The size and modified time are read from the detail endpoint rather than the
 * list row, because the list carries the recorded size and the file on disk is
 * the authority — `Refresh` is what reconciles the two.
 */
export function FileDetails({ artifact }: { artifact: ArtifactListItem }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);

  const detail = useQuery({
    queryKey: ['artifact', artifact.id],
    queryFn: () => api.artifacts.get(artifact.id),
  });

  const keep = useMutation({
    mutationFn: (kept: boolean) => api.artifacts.keep([artifact.id], kept),
    onSuccess: (_result, kept) => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });
      void queryClient.invalidateQueries({ queryKey: ['artifact', artifact.id] });
      toast.success(kept ? 'Kept. Retention will leave this file alone.' : 'Back on the Bin\'s clock.');
    },
    onError: () => toast.error('Could not change the file\'s retention.'),
  });

  const refresh = useMutation({
    mutationFn: () => api.artifacts.refresh(artifact.id),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['artifact', artifact.id] });
      void queryClient.invalidateQueries({ queryKey: ['artifacts'] });

      if (result.missing) toast.error('The file is recorded but missing from storage.');
      else if (result.reconciled) toast.success(`Size corrected to ${formatBytes(result.bytes)}.`);
      else toast.info('Metadata is up to date.');
    },
    onError: () => toast.error('Could not refresh the metadata.'),
  });

  const copyLink = async () => {
    const url = `${API_URL}/artifacts/${artifact.id}/content`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access is refused outside a secure context (plain http on a
      // LAN address is exactly that case), so say so rather than failing mute.
      toast.error('The browser refused clipboard access. Copy the link from the address bar.');
    }
  };

  const owner = artifact.job?.owner ?? null;

  return (
    <dl className="divide-y divide-line text-sm">
      <Row label="Filename">
        <span className="break-all font-code text-xs text-text">{artifact.filename}</span>
      </Row>
      <Row label="Type">
        <span className="text-xs text-text-dim">{artifact.mimeType}</span>
        <span className="eyebrow ml-2">
          {artifact.kind} · {previewKindFor(artifact.mimeType, artifact.filename)}
        </span>
      </Row>
      <Row label="Size">
        <span className="tabular text-xs text-text">
          {formatBytes(detail.data?.bytes ?? artifact.bytes)}
        </span>
        {detail.data && detail.data.bytes !== artifact.bytes ? (
          <span className="ml-2 text-[11px] text-state-cancelled">
            recorded as {formatBytes(artifact.bytes)}
          </span>
        ) : null}
      </Row>
      <Row label="Created">
        <span className="tabular text-xs text-text-dim">
          {new Date(artifact.createdAt).toLocaleString()}
        </span>
      </Row>
      <Row label="Modified">
        <span className="tabular text-xs text-text-dim">
          {detail.isPending
            ? '—'
            : detail.data?.modifiedAt
              ? new Date(detail.data.modifiedAt).toLocaleString()
              : 'file missing'}
        </span>
      </Row>
      <Row label="Owner">
        <span className="text-xs text-text-dim">
          {owner ? `${owner.name} · ${owner.email}` : '—'}
        </span>
      </Row>
      <Row label="Produced by">
        {artifact.job ? (
          <>
            <Link
              href={`/jobs/${artifact.jobId}`}
              className="text-xs text-signal hover:underline"
            >
              {artifact.job.toolId}
            </Link>
            <span className="eyebrow ml-2">{artifact.job.status}</span>
          </>
        ) : (
          // An uploaded file has no job and never acquires one (ADR 0020).
          <span className="text-xs text-text-dim">Uploaded</span>
        )}
      </Row>
      {artifact.run ? (
        <Row label="Run">
          <Link href={`/runs/${artifact.run.id}`} className="text-xs text-signal hover:underline">
            {artifact.run.name}
          </Link>
          <span className="eyebrow ml-2">{artifact.run.status}</span>
        </Row>
      ) : null}
      {artifact.kept || artifact.expiresAt ? (
        <Row label="Retention">
          <span className="text-xs text-text-dim">
            {artifact.kept ? 'Kept — retention leaves this file alone.' : `In the Bin: ${expiryLabel(artifact.expiresAt) ?? 'expiring'}.`}
          </span>
          <button
            type="button"
            onClick={() => keep.mutate(!artifact.kept)}
            disabled={keep.isPending}
            className="ml-2 text-xs text-signal hover:underline disabled:opacity-50"
          >
            {artifact.kept ? 'Unkeep' : 'Keep'}
          </button>
        </Row>
      ) : null}
      <Row label="Location">
        <span className="break-all font-code text-xs text-text-faint">
          {detail.data?.location ?? '—'}
        </span>
      </Row>

      <div className="flex flex-wrap gap-2 px-4 py-3">
        <Button
          size="sm"
          onClick={() => void copyLink()}
          icon={
            copied ? (
              <Check size={13} strokeWidth={1.75} className="text-state-completed" />
            ) : (
              <Copy size={13} strokeWidth={1.75} />
            )
          }
        >
          {copied ? 'Copied' : 'Copy link'}
        </Button>
        <Button
          size="sm"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
          icon={<RefreshCw size={13} strokeWidth={1.75} />}
        >
          {refresh.isPending ? 'Refreshing' : 'Refresh metadata'}
        </Button>
      </div>
    </dl>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
      <dt className="eyebrow w-24 shrink-0">{label}</dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  );
}
