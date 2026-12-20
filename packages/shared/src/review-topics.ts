import { z } from 'zod';

/**
 * Which reviews ring a phone (docs/mobile.md, Push). An approval's `category`
 * is free text — an automated topic's label, usually — so a phone's choice is
 * stored as keys and matched loosely: "Kitchen Tips" and " kitchen  tips" are
 * the same topic. **Opt-in**: a topic not ticked is silent, so a new topic
 * never rings until the operator asks for it. Account alerts have their own
 * per-phone switch, `accountAlerts`, also opt-in.
 */

/** The comparable form of a topic label. */
export function topicKey(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The category of a story waiting for a go-ahead before anything renders —
 * a long story's script (`story-longform-to-phone`). Shown on its own tab, on
 * the dashboard and the phone (operator, 2026-10-03: "make the story approval
 * a new tab so it is easy to separate"): approving one spends a film's renders,
 * where every other review is a finished video to post.
 */
export const STORY_APPROVAL_CATEGORY = 'Story';

/** Whether an approval is a story's go-ahead rather than a video to review. */
export function isStoryApproval(approval: { category?: string | null }): boolean {
  return Boolean(approval.category) && topicKey(approval.category!) === topicKey(STORY_APPROVAL_CATEGORY);
}

/**
 * The `context` a reel-import review carries (reel-to-automation Task 5) —
 * a link and nothing else, since the lab never re-fetches the reel; only the
 * operator's own account ever saw it.
 */
export interface ReelApprovalContext {
  kind: 'reel-approval';
  sourceUrl: string;
  /**
   * Set when the reel changes an existing channel's idea: the topic key it
   * replaces. Approving re-points that topic and its automation — channels,
   * schedule and workflow id stay — instead of standing up a new one, so its
   * card offers no channel pick (`IdeasService.repointTopicFromReel`).
   */
  replaceTopic?: { key: string; label: string };
}

/** The topic a reel review replaces, when it is a change of idea. */
export function replacedTopicOf(context: unknown): { key: string; label: string } | null {
  if (!isReelApprovalContext(context)) return null;
  const replace = context.replaceTopic;
  return replace && typeof replace.key === 'string' && replace.key && typeof replace.label === 'string' ? replace : null;
}

/** Whether an approval's `context` is a reel review, so its card can offer a
 * channel pick on Approve rather than the generic free-text note. */
export function isReelApprovalContext(context: unknown): context is ReelApprovalContext {
  return (
    typeof context === 'object' &&
    context !== null &&
    (context as { kind?: unknown }).kind === 'reel-approval' &&
    typeof (context as { sourceUrl?: unknown }).sourceUrl === 'string'
  );
}

/** The channels a reel review's Approve may carry forward. */
export interface ReelApprovalChannels {
  youtubeChannel?: string;
  facebookPage?: string;
  /**
   * Checked on the review card instead of picking an existing Facebook Page:
   * the API drives the gateway to create this Page first (`GatewayService.createChannel`)
   * and uses the result as `facebookPage` for both the post and the automation.
   */
  createFacebookPage?: { gatewayCredentialId: string; account: string; name: string; category?: string };
  /** Same idea, for a brand-new YouTube channel instead of an existing one. */
  createYoutubeChannel?: { gatewayCredentialId: string; account: string; name: string };
  /** How often the automation Approve stands up posts. Unset is `thrice-weekly`, the schedule it always had. */
  frequency?: ReelFrequency;
}

/** The posting schedules a reel review's Approve offers. */
export const REEL_FREQUENCIES = [
  { id: 'daily', label: 'Every day' },
  { id: 'thrice-weekly', label: '3 a week' },
  { id: 'weekly', label: '1 a week' },
] as const;
export type ReelFrequency = (typeof REEL_FREQUENCIES)[number]['id'];

/** Weekdays (0 Sunday … 6 Saturday) a frequency posts on, at 08:00; `null` is every day. */
export function reelFrequencyDays(frequency: ReelFrequency | undefined): number[] | null {
  if (frequency === 'daily') return null;
  if (frequency === 'weekly') return [1];
  return [1, 3, 5];
}

/**
 * The decide endpoint's exact `comment` shape for approving a reel review
 * (`apps/api/src/approvals/approvals.service.ts`'s `channelsFromComment`,
 * which treats anything else as "no channels"). The dashboard's card builds
 * this and nothing else on Approve; the shared layer is where it is tested,
 * because the dashboard has nowhere to put a test.
 */
export function reelApprovalComment(channels: ReelApprovalChannels): string {
  return JSON.stringify({ channels });
}

export const reviewPrefsSchema = z.object({
  /** Master switch for review pushes on this phone. */
  reviewsEnabled: z.boolean(),
  /** Topic labels or keys; stored as keys. */
  reviewTopics: z.array(z.string().trim().min(1).max(120)).max(200),
  /** Reviews with no topic ("Other"). */
  reviewUncategorised: z.boolean(),
  /**
   * Account alerts — an account signed out, flagged, or needing a person — on
   * this phone. Opt-in per phone. Optional so an older app's save keeps it.
   */
  accountAlerts: z.boolean().optional(),
});
export type ReviewPrefs = z.infer<typeof reviewPrefsSchema>;

/** Normalises what a client sent into what the device row stores. */
export function normaliseReviewPrefs(prefs: ReviewPrefs): ReviewPrefs {
  return { ...prefs, reviewTopics: [...new Set(prefs.reviewTopics.map(topicKey).filter(Boolean))].sort() };
}

/** Whether a phone with these prefs wants a push for a review under `category`. */
export function wantsReview(prefs: ReviewPrefs, category: string | null | undefined): boolean {
  if (!prefs.reviewsEnabled) return false;
  const key = category ? topicKey(category) : '';
  if (!key) return prefs.reviewUncategorised;
  return prefs.reviewTopics.some((topic) => topicKey(topic) === key);
}

/** Whether a phone wants account alerts. Off unless this phone turned them on. */
export function wantsAccountAlerts(prefs: { accountAlerts?: boolean | null }): boolean {
  return prefs.accountAlerts === true;
}

/** One entry of the list a phone picks from (`GET /approvals/topics`). */
export interface ReviewTopic {
  key: string;
  label: string;
  /** An Ideas topic, or a category seen on a past review. */
  source: 'topic' | 'history';
  /** Reviews waiting under it now. */
  pending: number;
}
