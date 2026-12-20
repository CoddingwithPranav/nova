'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, MonitorPlay, Plus, RefreshCw, UsersRound } from 'lucide-react';
import type { GatewayChannel } from '@homelab/shared';

type ChannelPlatform = GatewayChannel['platform'];
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';

/**
 * Settings → Gateway → Channels: every YouTube channel and Facebook Page the
 * gateway's signed-in profiles can post to, and a channel credential for each
 * one ticked (`youtube-studio` / `facebook-studio`). A channel is then picked
 * on a YouTube Studio or Business Suite node exactly as an API channel is,
 * and pacing, daily caps and the channel switches key on it.
 *
 * Listing runs each profile's browser, so it is asked for, never loaded with
 * the page.
 */
export function ChannelsCard({ credentialId }: { credentialId: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [category, setCategory] = useState('');
  const listing = useQuery({
    queryKey: ['gateway-channels', credentialId],
    queryFn: () => api.gateway.channels(credentialId),
    enabled: false,
    staleTime: Infinity,
  });
  const add = useMutation({
    mutationFn: (channels: GatewayChannel[]) =>
      api.gateway.addChannels(credentialId, {
        channels: channels.map((channel) => ({ platform: channel.platform, account: channel.account, id: channel.id, name: channel.name })),
        ...(category.trim() ? { category: category.trim() } : {}),
      }),
    onSuccess: (result) => {
      toast.success(
        `${result.created.length} channel${result.created.length === 1 ? '' : 's'} added` +
          (result.skipped.length ? `, ${result.skipped.length} already connected` : '') +
          '.',
      );
      setPicked(new Set());
      void queryClient.invalidateQueries({ queryKey: ['credentials'] });
      void listing.refetch();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const key = (channel: GatewayChannel) => `${channel.platform}:${channel.account}:${channel.id}`;
  const channels = listing.data?.channels ?? [];
  const chosen = channels.filter((channel) => picked.has(key(channel)));

  return (
    <section className="panel">
      <div className="flex items-center gap-2 border-b border-line-bright/30 px-4 py-3">
        <MonitorPlay className="size-4 text-text-dim" />
        <h3 className="font-display text-[15px] font-semibold text-text">Channels</h3>
        <span className="text-xs text-text-dim">YouTube channels and Facebook Pages these accounts can post to</span>
        <span className="flex-1" />
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw className={`size-3 ${listing.isFetching ? 'animate-spin' : ''}`} />}
          disabled={listing.isFetching}
          onClick={() => void listing.refetch()}
          title="Open each signed-in profile's YouTube Studio and Business Suite and list what it manages — a minute or two per profile"
        >
          {listing.data ? 'List again' : 'Find channels'}
        </Button>
      </div>
      {listing.isFetching && !listing.data ? (
        <p className="px-4 py-3 text-xs text-text-dim">Opening each profile's Studio and Business Suite…</p>
      ) : listing.error ? (
        <p className="px-4 py-3 text-xs text-state-failed">{(listing.error as Error).message}</p>
      ) : listing.data ? (
        <div className="space-y-2 px-4 py-3">
          {channels.length === 0 ? <p className="text-xs text-text-dim">No channel or Page found on the signed-in profiles.</p> : null}
          <ul className="divide-y divide-line-bright/25">
            {channels.map((channel) => {
              const id = key(channel);
              const connected = Boolean(channel.credentialId);
              return (
                <li key={id} className="flex items-center gap-3 py-2">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--color-signal)]"
                    disabled={connected}
                    checked={connected || picked.has(id)}
                    onChange={(event) =>
                      setPicked((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(id);
                        else next.delete(id);
                        return next;
                      })
                    }
                    aria-label={`Add ${channel.name ?? channel.id}`}
                  />
                  {channel.avatarUrl ? (
                    // A plain <img>: the picture is the platform's own CDN, not an artifact.
                    <img src={channel.avatarUrl} alt="" className="size-7 rounded-full" referrerPolicy="no-referrer" />
                  ) : channel.platform === 'YOUTUBE' ? (
                    <MonitorPlay className="size-5 text-text-dim" />
                  ) : (
                    <UsersRound className="size-5 text-text-dim" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-text">
                      {channel.name ?? channel.id}
                      {channel.handle ? <span className="ml-1 text-text-dim">{channel.handle}</span> : null}
                    </p>
                    <p className="truncate text-xs text-text-dim">
                      {channel.platform === 'YOUTUBE' ? 'YouTube' : 'Facebook Page'} · {channel.id} · profile {channel.account}
                    </p>
                  </div>
                  {connected ? (
                    <span className="flex items-center gap-1 text-xs text-state-completed">
                      <Check className="size-3" /> Connected
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <CreateChannelForm credentialId={credentialId} channels={channels} onCreated={() => void listing.refetch()} />
      {listing.data.problems.length ? (
            <ul className="space-y-1 text-xs text-state-running">
              {listing.data.problems.map((problem) => (
                <li key={`${problem.platform}:${problem.account}`}>
                  {problem.platform === 'YOUTUBE' ? 'YouTube' : 'Facebook'} · {problem.account}: {problem.detail}
                </li>
              ))}
            </ul>
          ) : null}
          {channels.some((channel) => !channel.credentialId) ? (
            <div className="flex items-center gap-2 pt-1">
              <input
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                placeholder="Category (optional)"
                className="w-48 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
                maxLength={40}
              />
              <span className="flex-1" />
              <Button size="sm" disabled={chosen.length === 0 || add.isPending} onClick={() => add.mutate(chosen)}>
                Add {chosen.length || ''} channel{chosen.length === 1 ? '' : 's'}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="px-4 py-3 text-xs text-text-dim">
          Find channels lists every YouTube channel and Facebook Page the signed-in profiles manage; tick the ones the lab should post to.
        </p>
      )}
    </section>
  );
}

/**
 * Creates a brand-new channel or Page inside an already-connected account,
 * rather than one the profile already has. The account list is drawn from
 * what "Find channels" just discovered, since that is the only place this
 * page learns which gateway accounts (Firefox profiles) exist at all.
 *
 * (`gateway/src/wrappers/{youtube,facebook}/client.py`'s `create_channel`/
 * `create_page`, driving YouTube's account page and Facebook's classic
 * page-creation form respectively).
 */
function CreateChannelForm({
  credentialId,
  channels,
  onCreated,
}: {
  credentialId: string;
  channels: GatewayChannel[];
  onCreated: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [platform, setPlatform] = useState<ChannelPlatform>('YOUTUBE');
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');

  const accounts = useMemo(
    () => [...new Set(channels.filter((channel) => channel.platform === platform).map((channel) => channel.account))],
    [channels, platform],
  );

  const create = useMutation({
    mutationFn: () => api.gateway.createChannel(credentialId, { platform, account, name: name.trim() }),
    onSuccess: () => {
      toast.success(`${platform === 'YOUTUBE' ? 'Channel' : 'Page'} created and connected.`);
      setName('');
      void queryClient.invalidateQueries({ queryKey: ['credentials'] });
      onCreated();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line-bright/30 pt-3">
      <Plus className="size-3.5 text-text-dim" />
      <span className="text-xs text-text-dim">Create a new</span>
      <select
        value={platform}
        onChange={(event) => {
          setPlatform(event.target.value as ChannelPlatform);
          setAccount('');
        }}
        className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
      >
        <option value="YOUTUBE">YouTube channel</option>
        <option value="FACEBOOK">Facebook Page</option>
      </select>
      <span className="text-xs text-text-dim">in</span>
      <select
        value={account}
        onChange={(event) => setAccount(event.target.value)}
        className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
      >
        <option value="">Choose a signed-in account…</option>
        {accounts.map((entry) => (
          <option key={entry} value={entry}>
            {entry}
          </option>
        ))}
      </select>
      <input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Name"
        maxLength={100}
        className="w-48 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text placeholder:text-text-faint focus:border-signal focus:outline-none"
      />
      <Button size="sm" disabled={!account || !name.trim() || create.isPending} onClick={() => create.mutate()}>
        {create.isPending ? 'Creating…' : 'Create'}
      </Button>
      {accounts.length === 0 ? (
        <span className="text-[11px] text-text-faint">Run "Find channels" first to see which signed-in accounts are available.</span>
      ) : null}
    </div>
  );
}
