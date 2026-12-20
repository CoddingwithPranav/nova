'use client';

import { useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { Bookmark, ExternalLink, Eye, Heart, MessageCircle, Share2, TriangleAlert } from 'lucide-react';
import { POST_STATUS_LABELS, type PostDto } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/format';
import { BRAND_VAR, compact, percent, PlatformMark } from './platform';

/**
 * One published post: its picture, where it went, and its numbers.
 *
 * The thumbnail comes from the lab first — the poster frame of the video it
 * published, which is always there — and falls back to the platform's own
 * thumbnail URL when the post was not made here. A brand-coloured rail down
 * the left says which platform without a word.
 */
export function PostCard({ post, onOpen }: { post: PostDto; onOpen?: (post: PostDto) => void }) {
  const [source, setSource] = useState<'lab' | 'platform' | 'none'>(
    post.thumbnailArtifactId || post.videoArtifactId ? 'lab' : post.thumbnailUrl ? 'platform' : 'none',
  );
  const src =
    source === 'lab'
      ? post.thumbnailArtifactId
        ? api.artifacts.contentUrl(post.thumbnailArtifactId)
        : api.artifacts.posterUrl(post.videoArtifactId!)
      : source === 'platform'
        ? post.thumbnailUrl
        : null;

  return (
    <article
      className="panel group relative flex cursor-pointer gap-3 overflow-hidden p-2.5 transition-colors hover:border-line-bright"
      onClick={() => onOpen?.(post)}
    >
      <span aria-hidden className="absolute inset-y-0 left-0 w-0.5" style={{ background: BRAND_VAR[post.platform] }} />

      <div className="relative h-24 w-14 shrink-0 overflow-hidden rounded-2xl bg-ink">
        {src ? (
          // Browser-native <img>: the source is either this lab's artifact route
          // (authenticated, same origin) or a platform CDN that next/image would
          // need allowlisting per host.
          <img
            src={src}
            alt=""
            className="size-full object-cover"
            onError={() => setSource(source === 'lab' && post.thumbnailUrl ? 'platform' : 'none')}
          />
        ) : (
          <div className="flex size-full items-center justify-center text-text-faint">
            <PlatformMark platform={post.platform} className="size-5 opacity-60" />
          </div>
        )}
        <span className="absolute bottom-1 left-1 rounded-lg bg-ink/80 p-0.5">
          <PlatformMark platform={post.platform} className="size-3" />
        </span>
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <h3 className="line-clamp-2 text-sm leading-snug text-text">{post.title || post.externalId}</h3>
          {post.url ? (
            <a
              href={post.url}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => event.stopPropagation()}
              className="shrink-0 text-text-faint hover:text-signal"
              aria-label="Open on the platform"
            >
              <ExternalLink className="size-3.5" />
            </a>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-[11px] text-text-faint">
          {post.accountLabel || '—'} · {formatRelativeTime(post.publishedAt)}
        </p>
        <PostStanding post={post} />

        <dl className="mt-2 grid grid-cols-4 gap-1">
          <Stat icon={Eye} label="Views" value={compact(post.numbers['views'])} />
          <Stat icon={Heart} label="Likes" value={compact(post.numbers['likes'])} />
          <Stat icon={MessageCircle} label="Comments" value={compact(post.numbers['comments'])} />
          {post.numbers['saves'] !== null && post.numbers['saves'] !== undefined ? (
            <Stat icon={Bookmark} label="Saves" value={compact(post.numbers['saves'])} />
          ) : (
            <Stat icon={Share2} label="Shares" value={compact(post.numbers['shares'])} />
          )}
        </dl>
        <p className="mt-1.5 text-[11px] text-text-faint">
          Engagement <span className={clsx('tabular', post.engagementRate ? 'text-text-dim' : '')}>{percent(post.engagementRate)}</span>
        </p>
      </div>
    </article>
  );
}

/**
 * What the platform did to the post, when it did something. A Reel that
 * vanished an hour after publishing and a video YouTube locked private are
 * the facts an operator most needs from this page, and a card that quietly
 * stopped updating would hide both.
 */
export function PostStanding({ post, long = false }: { post: PostDto; long?: boolean }) {
  if (post.status === 'LIVE') return null;
  const standing = POST_STATUS_LABELS[post.status];
  return (
    <p
      className={clsx('mt-1 inline-flex items-center gap-1 rounded-lg border border-state-cancelled/40 bg-state-cancelled/10 px-1.5 py-0.5 text-[10px] text-state-cancelled', long && 'max-w-full whitespace-normal')}
      title={long ? undefined : post.statusNote || standing.hint}
    >
      <TriangleAlert className="size-3 shrink-0" aria-hidden />
      <span>{standing.label}</span>
      {long ? <span className="text-text-dim">— {post.statusNote || standing.hint}</span> : null}
    </p>
  );
}

function Stat({ icon: Icon, label, value }: { icon: typeof Eye; label: string; value: string }) {
  return (
    <div className="min-w-0" title={label}>
      <dt className="flex items-center gap-1 text-[10px] text-text-faint">
        <Icon className="size-3" aria-hidden />
        <span className="sr-only">{label}</span>
      </dt>
      <dd className="tabular truncate text-xs text-text">{value}</dd>
    </div>
  );
}

/** The run that made it, when there was one. */
export function PostOrigin({ post }: { post: PostDto }) {
  if (!post.workflowRunId) return <span className="text-text-faint">Published outside a run</span>;
  return (
    <Link href={`/runs/${post.workflowRunId}`} className="text-signal hover:underline">
      Open the run that made it
    </Link>
  );
}
