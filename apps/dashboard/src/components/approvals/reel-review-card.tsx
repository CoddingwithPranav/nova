'use client';

import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  DECISION_PRESENTATION,
  REEL_FREQUENCIES,
  reelApprovalComment,
  type ReelApprovalChannels,
  type ReelFrequency,
  type ReviewerDecision,
} from '@homelab/shared';
import { api } from '@/lib/api';

/**
 * A reel review's extra step, beside the generic card's Approve/Reject.
 *
 * Approving a reel review stands up its automation (Task 7); which
 * channel(s) carry it there is picked here, from the same credentials the
 * topic editor's YouTube/Facebook dropdowns already read
 * (`apps/dashboard/src/components/ideas/topics-drawer.tsx`) — no second
 * channel-listing call. The pick becomes the decide endpoint's `comment`,
 * exactly as `channelsFromComment` on the API side reads it back
 * (`reelApprovalComment`, `@homelab/shared`); Reject needs none of this.
 */
export function ReelReviewCard({
  sourceUrl,
  onApprove,
  onReject,
  isPending,
  pendingDecision,
}: {
  sourceUrl: string;
  onApprove: (comment: string) => void;
  onReject: () => void;
  isPending: boolean;
  pendingDecision?: ReviewerDecision;
}) {
  const credentials = useQuery({ queryKey: ['credentials'], queryFn: () => api.credentials.list() });
  const youtubeChannels = (credentials.data ?? []).filter((row) => row.type === 'youtube-studio');
  const facebookPages = (credentials.data ?? []).filter((row) => row.type === 'facebook-studio');
  const [youtubeChannel, setYoutubeChannel] = useState<string | undefined>(undefined);
  const [facebookPage, setFacebookPage] = useState<string | undefined>(undefined);
  const noChannels = youtubeChannels.length === 0 && facebookPages.length === 0;

  // "Create a new Facebook Page" / "Create a new YouTube channel" —
  // one-checkbox alternatives to picking an existing channel above. The
  // gateway credential and signed-in account are resolved automatically from
  // the roster Settings → Gateway already reads, rather than adding more
  // dropdowns.
  const [createPage, setCreatePage] = useState(false);
  const [pageName, setPageName] = useState('');
  const [createChannel, setCreateChannel] = useState(false);
  const [channelName, setChannelName] = useState('');
  const gatewayCredential = useQuery({ queryKey: ['gateway', 'default'], queryFn: () => api.gateway.defaultCredential() });
  const gatewayCredentialId = gatewayCredential.data?.credentialId ?? null;
  const roster = useQuery({
    queryKey: ['gateway', gatewayCredentialId, 'accounts'],
    queryFn: () => api.gateway.accounts(gatewayCredentialId!),
    enabled: (createPage || createChannel) && Boolean(gatewayCredentialId),
  });
  const facebookAccount = roster.data?.providers['facebook']?.accounts.find((account) => account.ready && !account.signed_out && !account.suspended);
  const googleAccount = roster.data?.providers['flow']?.accounts.find((account) => account.ready && !account.signed_out && !account.suspended);
  const createPageError = !createPage
    ? null
    : !gatewayCredentialId
      ? 'No gateway connected — Settings → Gateway.'
      : roster.data && !facebookAccount
        ? 'No signed-in Facebook account on the gateway yet.'
        : null;
  const createChannelError = !createChannel
    ? null
    : !gatewayCredentialId
      ? 'No gateway connected — Settings → Gateway.'
      : roster.data && !googleAccount
        ? 'No signed-in Google account on the gateway yet.'
        : null;
  const createPageReady = !createPage || Boolean(gatewayCredentialId && facebookAccount && pageName.trim());
  const createChannelReady = !createChannel || Boolean(gatewayCredentialId && googleAccount && channelName.trim());
  const [frequency, setFrequency] = useState<ReelFrequency>('thrice-weekly');
  const frequencyGroup = useId();
  const posts = Boolean(youtubeChannel || facebookPage || createPage || createChannel);

  const approve = () => {
    const channels: ReelApprovalChannels = {
      youtubeChannel,
      facebookPage,
      ...(createPage && gatewayCredentialId && facebookAccount && pageName.trim()
        ? { createFacebookPage: { gatewayCredentialId, account: facebookAccount.id, name: pageName.trim() } }
        : {}),
      ...(createChannel && gatewayCredentialId && googleAccount && channelName.trim()
        ? { createYoutubeChannel: { gatewayCredentialId, account: googleAccount.id, name: channelName.trim() } }
        : {}),
      ...(posts ? { frequency } : {}),
    };
    onApprove(reelApprovalComment(channels));
  };

  return (
    <div className="space-y-2.5 px-4 py-3">
      <p className="truncate text-[11px] text-text-faint">
        From:{' '}
        <a href={sourceUrl} target="_blank" rel="noreferrer" className="text-signal hover:underline">
          {sourceUrl}
        </a>
      </p>

      <div>
        <p className="mb-1.5 text-[11px] text-text-faint">
          Post automatically (optional) — left unchecked, approving only saves this for the phone
        </p>
        {noChannels ? (
          <p className="text-[11px] text-text-faint">No channels connected yet — Settings → Gateway → Channels.</p>
        ) : (
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {youtubeChannels.map((row) => (
              <label key={row.id} className="flex items-center gap-1.5 text-xs text-text">
                <input
                  type="checkbox"
                  checked={youtubeChannel === row.id}
                  onChange={(event) => setYoutubeChannel(event.target.checked ? row.id : undefined)}
                />
                YouTube: {row.name}
              </label>
            ))}
            {facebookPages.map((row) => (
              <label key={row.id} className="flex items-center gap-1.5 text-xs text-text">
                <input
                  type="checkbox"
                  checked={facebookPage === row.id}
                  onChange={(event) => setFacebookPage(event.target.checked ? row.id : undefined)}
                />
                Facebook: {row.name}
              </label>
            ))}
          </div>
        )}
      </div>

      <div>
        <label className="flex items-center gap-1.5 text-xs text-text">
          <input type="checkbox" checked={createChannel} onChange={(event) => setCreateChannel(event.target.checked)} />
          Create a new YouTube channel for this
        </label>
        {createChannel ? (
          <div className="mt-1.5 flex items-center gap-2">
            <input
              value={channelName}
              onChange={(event) => setChannelName(event.target.value)}
              placeholder="Channel name"
              maxLength={100}
              className="w-56 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            />
            {createChannelError ? <span className="text-[11px] text-state-failed">{createChannelError}</span> : null}
          </div>
        ) : null}
      </div>

      <div>
        <label className="flex items-center gap-1.5 text-xs text-text">
          <input type="checkbox" checked={createPage} onChange={(event) => setCreatePage(event.target.checked)} />
          Create a new Facebook Page for this
        </label>
        {createPage ? (
          <div className="mt-1.5 flex items-center gap-2">
            <input
              value={pageName}
              onChange={(event) => setPageName(event.target.value)}
              placeholder="Page name"
              maxLength={100}
              className="w-56 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
            />
            {createPageError ? <span className="text-[11px] text-state-failed">{createPageError}</span> : null}
          </div>
        ) : null}
      </div>

      {posts ? (
        <div>
          <p className="mb-1.5 text-[11px] text-text-faint">How often new episodes post</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {REEL_FREQUENCIES.map((option) => (
              <label key={option.id} className="flex items-center gap-1.5 text-xs text-text">
                <input type="radio" name={frequencyGroup} checked={frequency === option.id} onChange={() => setFrequency(option.id)} />
                {option.label}
              </label>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={isPending || !createPageReady || !createChannelReady}
          onClick={approve}
          className="inline-flex items-center gap-1.5 rounded-full bg-state-completed/15 px-3 py-1.5 text-xs text-state-completed hover:bg-state-completed/25 disabled:opacity-50"
        >
          {isPending && pendingDecision === 'APPROVED' ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <span aria-hidden>{DECISION_PRESENTATION.APPROVED.emoji}</span>
          )}
          {DECISION_PRESENTATION.APPROVED.label}
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={onReject}
          className="inline-flex items-center gap-1.5 rounded-full bg-state-failed/15 px-3 py-1.5 text-xs text-state-failed hover:bg-state-failed/25 disabled:opacity-50"
        >
          {isPending && pendingDecision === 'REJECTED' ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <span aria-hidden>{DECISION_PRESENTATION.REJECTED.emoji}</span>
          )}
          {DECISION_PRESENTATION.REJECTED.label}
        </button>
      </div>
    </div>
  );
}
