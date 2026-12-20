'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ImageIcon, Loader2, Sparkles } from 'lucide-react';
import {
  FACEBOOK_BIO_MAX,
  isTerminalStatus,
  parseSuggestedChannelText,
  type ChannelPerformance,
  type ChannelProfile,
  type ChannelProfileSuggestion,
} from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';

/**
 * A channel's picture and details, changed on YouTube or Facebook itself
 * (docs/channels.md, Editing a channel) — the phone's `channel/edit.tsx` on
 * the web. "Suggest from the idea" drafts a name, handle, description and
 * picture from what the channel now makes; every field can be edited and the
 * picture replaced by an upload. Apply is one Job of the platform's own tool,
 * which reads the change back. A Facebook Page's name is Meta's review, so a
 * Page offers its bio and picture only.
 */
export function ChannelProfileDialog({ open, onClose, channel }: { open: boolean; onClose: () => void; channel: ChannelPerformance }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const youtube = channel.platform === 'YOUTUBE';
  const where = youtube ? 'YouTube' : 'Facebook';
  const fileInput = useRef<HTMLInputElement>(null);

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [description, setDescription] = useState('');
  const [pictureId, setPictureId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<ChannelProfileSuggestion | null>(null);
  const [applyJobId, setApplyJobId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setHandle('');
    setDescription('');
    setPictureId(null);
    setError(null);
    setSuggestion(null);
    setApplyJobId(null);
    setConfirming(false);
  }, [open]);

  const textJob = useWatchedJob(suggestion?.textJobId ?? null);
  const pictureJob = useWatchedJob(suggestion?.pictureJobId ?? null);
  const applyJob = useWatchedJob(applyJobId);

  const suggest = useMutation({
    mutationFn: () => api.social.suggestProfile(channel.credentialId),
    onSuccess: setSuggestion,
    onError: (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The suggestion did not start.'),
  });
  const upload = useMutation({
    mutationFn: (file: File) => api.artifacts.upload(file),
    onSuccess: (artifact) => setPictureId(artifact.id),
    onError: (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The picture did not upload.'),
  });
  const apply = useMutation({
    mutationFn: (profile: ChannelProfile) => api.social.applyProfile(channel.credentialId, profile),
    onSuccess: (result) => setApplyJobId(result.jobId),
    onError: (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The change did not start.'),
  });
  const settled = useMutation({
    mutationFn: (jobId: string) => api.social.profileSettled(channel.credentialId, jobId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['social'] }),
  });

  useEffect(() => {
    const job = textJob.data;
    if (!job || job.status !== 'COMPLETED') return;
    const text = (job.output as { text?: unknown } | null)?.text;
    const parsed = typeof text === 'string' ? parseSuggestedChannelText(text, youtube ? 'YOUTUBE' : 'FACEBOOK') : null;
    if (!parsed) {
      setError('The suggestion came back without a name. Write one, or ask again.');
      return;
    }
    if (youtube) {
      setName(parsed.name);
      setHandle(parsed.handle ?? '');
    }
    setDescription(parsed.description);
  }, [textJob.data?.status]);

  useEffect(() => {
    const job = pictureJob.data;
    const artifactId = job?.status === 'COMPLETED' ? (job.output as { artifactId?: unknown } | null)?.artifactId : null;
    if (typeof artifactId === 'string') setPictureId(artifactId);
  }, [pictureJob.data?.status]);

  useEffect(() => {
    const job = applyJob.data;
    if (!job || !isTerminalStatus(job.status)) return;
    if (job.status === 'COMPLETED') {
      settled.mutate(job.id);
      toast.success(`${channel.label} changed on ${where}.`);
    }
  }, [applyJob.data?.status]);

  const profile: ChannelProfile = {
    ...(youtube && name.trim() && name.trim() !== channel.label ? { name: name.trim() } : {}),
    ...(youtube && handle.trim() ? { handle: handle.trim().replace(/^@/, '') } : {}),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(pictureId ? { pictureArtifactId: pictureId } : {}),
  };
  const changed = Object.keys(profile).length > 0;
  const drafting =
    suggest.isPending ||
    (Boolean(suggestion) &&
      (!textJob.data || !isTerminalStatus(textJob.data.status) || (suggestion?.pictureJobId ? !pictureJob.data || !isTerminalStatus(pictureJob.data.status) : false)));
  const applying = apply.isPending || (Boolean(applyJobId) && (!applyJob.data || !isTerminalStatus(applyJob.data.status)));
  const done = applyJob.data?.status === 'COMPLETED';
  const tooLong = !youtube && description.trim().length > FACEBOOK_BIO_MAX;
  const busy = drafting || applying || upload.isPending;
  const picture = pictureId ? api.artifacts.contentUrl(pictureId) : channel.avatarUrl;

  return (
    <Modal open={open} onClose={onClose} title="Edit channel" subtitle={`${channel.label} on ${where}`} size="md">
      <div className="space-y-4">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            disabled={busy}
            className="group relative size-20 shrink-0 overflow-hidden rounded-full border border-line-bright/50 bg-ink focus-visible:outline-2 focus-visible:outline-signal disabled:opacity-60"
            aria-label="Choose a new picture"
          >
            {picture ? (
              <img src={picture} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
            ) : (
              <ImageIcon className="m-auto size-7 text-text-faint" />
            )}
            <span className="absolute inset-0 flex items-center justify-center bg-ink/70 text-[11px] text-text opacity-0 transition-opacity group-hover:opacity-100">
              {upload.isPending ? 'Uploading…' : 'Change'}
            </span>
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) {
                setError(null);
                upload.mutate(file);
              }
            }}
          />
          <div className="min-w-0 flex-1 space-y-2">
            <p className="text-xs text-text-dim">{pictureId ? 'The new picture, applied with the rest.' : 'Click the picture to upload a new one, or let the idea suggest everything.'}</p>
            <Button onClick={() => { setError(null); suggest.mutate(); }} disabled={busy}>
              {drafting ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              {drafting ? 'Drafting from the idea…' : 'Suggest from the idea'}
            </Button>
          </div>
        </div>

        {youtube ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" hint="Two changes in 14 days">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder={channel.label} disabled={applying} className={INPUT} />
            </Field>
            <Field label="Handle" hint="Without the @">
              <input
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder={channel.handle?.replace(/^@/, '') ?? 'handle'}
                autoCapitalize="none"
                spellCheck={false}
                disabled={applying}
                className={INPUT}
              />
            </Field>
          </div>
        ) : (
          <p className="text-xs text-text-faint">A Page's name is changed in Facebook itself, under Settings, Page setup, Name, where Meta reviews it.</p>
        )}

        <Field label={youtube ? 'Description' : 'Bio'} hint={youtube ? undefined : `${description.trim().length} / ${FACEBOOK_BIO_MAX}`}>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={youtube ? 5 : 3}
            placeholder={youtube ? 'What a viewer gets, and how often' : 'One or two sentences'}
            disabled={applying}
            className={`${INPUT} resize-y`}
          />
        </Field>
        {tooLong ? <p className="text-xs text-state-failed">A bio is at most {FACEBOOK_BIO_MAX} characters.</p> : null}

        {error ? <p className="text-xs text-state-failed">{error}</p> : null}
        {applying ? (
          <p className="flex items-center gap-2 text-xs text-text-dim">
            <Loader2 className="size-3.5 animate-spin" /> Changing it on {where}: {applyJob.data?.status.toLowerCase() ?? 'queued'}…
          </p>
        ) : null}
        {applyJob.data && isTerminalStatus(applyJob.data.status) && !done ? (
          <p className="text-xs text-state-failed">{applyJob.data.error ?? `The change ${applyJob.data.status.toLowerCase()}.`}</p>
        ) : null}
        {done ? <p className="text-xs text-state-completed">Done. {youtube ? 'YouTube Studio' : 'Facebook'} shows the change.</p> : null}

        {confirming ? (
          <div className="space-y-2 rounded-2xl border border-signal/40 bg-signal/5 p-3 text-xs">
            <p className="text-text">Change {channel.label} on {where}?</p>
            <ul className="space-y-0.5 text-text-dim">
              {profile.name ? <li>Name: {profile.name}</li> : null}
              {profile.handle ? <li>Handle: @{profile.handle}</li> : null}
              {profile.description ? <li className="line-clamp-2">{youtube ? 'Description' : 'Bio'}: {profile.description}</li> : null}
              {profile.pictureArtifactId ? <li>A new picture</li> : null}
            </ul>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirming(false)}>Keep editing</Button>
              <Button variant="primary" onClick={() => { setConfirming(false); setError(null); apply.mutate(profile); }}>
                Apply on {where}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</Button>
            <Button variant="primary" disabled={!changed || tooLong || busy || done} onClick={() => setConfirming(true)}>
              Apply on {where}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}

const INPUT =
  'w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none disabled:opacity-60';

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="flex items-baseline justify-between text-xs text-text-dim">
        {label}
        {hint ? <span className="text-[11px] text-text-faint">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

/** One job, polled until it settles. */
function useWatchedJob(id: string | null) {
  return useQuery({
    queryKey: ['jobs', 'detail', id],
    enabled: Boolean(id),
    queryFn: () => api.jobs.get(id!),
    refetchInterval: (query) => (query.state.data && isTerminalStatus(query.state.data.status) ? false : 4_000),
  });
}
