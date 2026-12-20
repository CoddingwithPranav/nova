'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, EyeOff, Trash2 } from 'lucide-react';
import { PLATFORMS, POST_METRICS, type PostDto, type PostMetric } from '@homelab/shared';
import { api } from '@/lib/api';
import { useConfirm } from '@/components/ui/confirm';
import { Modal } from '@/components/ui/modal';
import { useToast } from '@/components/ui/toast';
import { BRAND_VAR, compact, percent, PlatformTag, seconds } from './platform';
import { PostOrigin, PostStanding } from './post-card';

/**
 * One post, opened: its curve, every metric it reports, and where it came from.
 *
 * Metrics the platform does not report are left out rather than shown as a
 * dash — a TikTok post has no reach, and a row of dashes reads as data that
 * failed to load.
 */

const LABELS: Record<PostMetric, string> = {
  views: 'Views',
  likes: 'Likes',
  comments: 'Comments',
  shares: 'Shares',
  saves: 'Saves',
  reach: 'Reach',
  impressions: 'Impressions',
  watchTimeSeconds: 'Watch time',
  avgViewSeconds: 'Average view',
  followersGained: 'Followers gained',
  ctr: 'Click-through rate',
  averageViewPercent: 'Average % watched',
  shortsViewedRate: 'Shorts viewed rate',
};

/** These three are fractions (0–1); every other metric is a count or seconds. */
const PERCENT_METRICS = new Set<PostMetric>(['ctr', 'averageViewPercent', 'shortsViewedRate']);

export function PostDetailDialog({ post, onClose }: { post: PostDto | null; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ['social', 'post', post?.id],
    queryFn: () => api.social.post(post!.id),
    enabled: Boolean(post),
  });

  if (!post) return null;
  const data = detail.data;
  const numbers = data?.numbers ?? post.numbers;
  const reported = POST_METRICS.filter((metric) => numbers[metric] !== null && numbers[metric] !== undefined);
  const series = (data?.snapshots ?? []).map((snapshot) => ({
    at: new Date(snapshot.capturedAt),
    views: snapshot.numbers['views'] ?? null,
  }));

  return (
    <Modal open onClose={onClose} title={post.title || post.externalId} size="lg" subtitle={<PlatformTag platform={post.platform} />}>
      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <section>
          <h3 className="eyebrow mb-2">Views over time</h3>
          {series.length >= 2 ? (
            <Curve series={series} color={BRAND_VAR[post.platform]} />
          ) : (
            <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-xs text-text-faint">
              {series.length === 1 ? 'One reading so far — the curve appears after the next refresh.' : 'No readings yet.'}
            </p>
          )}
          {data?.caption ? (
            <>
              <h3 className="eyebrow mt-4 mb-1">Caption</h3>
              <p className="whitespace-pre-wrap text-xs text-text-dim">{data.caption}</p>
            </>
          ) : null}
        </section>

        <section>
          <h3 className="eyebrow mb-2">Numbers</h3>
          <dl className="divide-y divide-line rounded-2xl border border-line-bright/50">
            {reported.map((metric) => (
              <div key={metric} className="flex items-center justify-between px-3 py-1.5 text-xs">
                <dt className="text-text-dim">{LABELS[metric]}</dt>
                <dd className="tabular text-text">
                  {metric === 'watchTimeSeconds' || metric === 'avgViewSeconds'
                    ? seconds(numbers[metric])
                    : PERCENT_METRICS.has(metric)
                      ? percent(numbers[metric])
                      : compact(numbers[metric])}
                </dd>
              </div>
            ))}
            <div className="flex items-center justify-between px-3 py-1.5 text-xs">
              <dt className="text-text-dim">Engagement rate</dt>
              <dd className="tabular text-text">{percent(post.engagementRate)}</dd>
            </div>
          </dl>

          <PostStanding post={post} long />
          {post.status === 'HIDDEN' ? null : <DeletePost post={post} onDeleted={onClose} />}

          <dl className="mt-3 space-y-1 text-[11px] text-text-faint">
            <div>
              Account <span className="text-text-dim">{post.accountLabel || '—'}</span>
            </div>
            <div>
              Published <span className="text-text-dim">{new Date(post.publishedAt).toLocaleString()}</span>
            </div>
            <div>
              Last read <span className="text-text-dim">{post.lastStatsAt ? new Date(post.lastStatsAt).toLocaleString() : 'never'}</span>
            </div>
            <div>
              <PostOrigin post={post} />
            </div>
            {post.url ? (
              <div>
                <a href={post.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-signal hover:underline">
                  Open on {post.platform === 'YOUTUBE' ? 'YouTube' : post.platform === 'TIKTOK' ? 'TikTok' : post.platform === 'FACEBOOK' ? 'Facebook' : 'Instagram'}
                  <ExternalLink className="size-3" />
                </a>
              </div>
            ) : null}
          </dl>
        </section>
      </div>
    </Modal>
  );
}

function Curve({ series, color }: { series: Array<{ at: Date; views: number | null }>; color: string }) {
  const points = series.filter((point) => point.views !== null) as Array<{ at: Date; views: number }>;
  if (points.length < 2) return null;
  const W = 520;
  const H = 140;
  const pad = { top: 8, right: 8, bottom: 18, left: 36 };
  const t0 = points[0]!.at.getTime();
  const t1 = points.at(-1)!.at.getTime() || t0 + 1;
  const max = Math.max(1, ...points.map((point) => point.views));
  const x = (at: Date) => pad.left + ((at.getTime() - t0) / Math.max(1, t1 - t0)) * (W - pad.left - pad.right);
  const y = (value: number) => pad.top + (1 - value / max) * (H - pad.top - pad.bottom);
  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.at).toFixed(1)},${y(point.views).toFixed(1)}`).join(' ');
  const area = `${path} L${x(points.at(-1)!.at).toFixed(1)},${y(0)} L${x(points[0]!.at).toFixed(1)},${y(0)} Z`;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Views over time">
      <line x1={pad.left} x2={W - pad.right} y1={y(0)} y2={y(0)} stroke="var(--color-line-bright)" />
      <text x={pad.left - 6} y={y(max) + 4} textAnchor="end" className="fill-text-faint text-[10px]">
        {compact(max)}
      </text>
      <path d={area} fill={color} opacity="0.12" />
      <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(points.at(-1)!.at)} cy={y(points.at(-1)!.views)} r="4" fill={color} stroke="var(--color-panel)" strokeWidth="2" />
      <text x={pad.left} y={H - 4} className="fill-text-faint text-[10px]">
        {points[0]!.at.toLocaleDateString('en', { day: 'numeric', month: 'short' })}
      </text>
      <text x={W - pad.right} y={H - 4} textAnchor="end" className="fill-text-faint text-[10px]">
        {points.at(-1)!.at.toLocaleDateString('en', { day: 'numeric', month: 'short' })}
      </text>
    </svg>
  );
}

/**
 * Two ways off the page, and they are not the same act.
 *
 * "Delete from <platform>" deletes it from the real account — YouTube and
 * Facebook, whose APIs let this lab. Instagram and TikTok have no delete this
 * lab's connection may call, so that button is there but disabled, saying
 * where to do it by hand. "Remove from lab history" forgets it here only; the
 * post stays up and keeps its views on the platform.
 */
function DeletePost({ post, onDeleted }: { post: PostDto; onDeleted: () => void }) {
  const confirm = useConfirm();
  const toast = useToast();
  const queryClient = useQueryClient();
  const platform = PLATFORMS[post.platform];
  const gone = post.status === 'REMOVED';
  const deletion = useMutation({
    mutationFn: (scope: 'platform' | 'lab') => api.social.deletePost(post.id, scope),
    onSuccess: (answer) => {
      toast.success(answer.message);
      void queryClient.invalidateQueries({ queryKey: ['social'] });
      onDeleted();
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not do that.'),
  });

  const fromPlatform = async () => {
    const confirmed = await confirm({
      title: `Delete this from ${platform.label}?`,
      danger: true,
      confirmLabel: `Delete from ${platform.label}`,
      body: (
        <>
          It is deleted from your {platform.label} account for good — views, likes and comments with it — and leaves this
          page and its totals. This cannot be undone.
        </>
      ),
    });
    if (confirmed) deletion.mutate('platform');
  };

  const fromLab = async () => {
    const confirmed = await confirm({
      title: "Remove this from the lab's history?",
      confirmLabel: 'Remove from history',
      body: (
        <>
          It leaves this page and its totals, and the lab stops reading its numbers. The post itself stays up on{' '}
          {platform.label}.
        </>
      ),
    });
    if (confirmed) deletion.mutate('lab');
  };

  const button =
    'inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div className="mt-3 space-y-1.5">
      <div className="flex flex-wrap gap-2">
        {gone ? null : (
          <button
            type="button"
            onClick={() => void fromPlatform()}
            disabled={deletion.isPending || !platform.deleteTool}
            title={platform.deleteTool ? undefined : `Delete it in ${platform.deleteByHand}`}
            className={`${button} border-state-failed/40 text-state-failed hover:border-state-failed`}
          >
            <Trash2 className="size-3" aria-hidden />
            Delete from {platform.label}
          </button>
        )}
        <button
          type="button"
          onClick={() => void fromLab()}
          disabled={deletion.isPending}
          className={`${button} border-line text-text-dim hover:border-signal hover:text-signal`}
        >
          <EyeOff className="size-3" aria-hidden />
          Remove from lab history
        </button>
      </div>
      {!gone && !platform.deleteTool ? (
        <p className="text-[11px] text-text-faint">
          {platform.label}&apos;s API cannot delete posts made through this lab. Delete it in {platform.deleteByHand}, then
          remove it from the lab&apos;s history.
        </p>
      ) : null}
    </div>
  );
}
