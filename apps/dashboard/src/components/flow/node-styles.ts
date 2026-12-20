import { categoryToken, type CategoryToken, type NodeRunStatus } from '@homelab/shared';

/**
 * Node appearance derived from state, using the same tokens the rest of the
 * console uses. A running node on the canvas is the same cyan as a running job
 * in the jobs table on purpose — the state vocabulary is the structure of this
 * product and is never restyled per context.
 */
export const NODE_STATE_STYLES: Record<
  NodeRunStatus,
  { border: string; text: string; dot: string; rail: string; label: string }
> = {
  PENDING: {
    border: 'border-line',
    text: 'text-text-faint',
    dot: 'bg-text-faint',
    rail: 'bg-line-bright',
    label: 'Pending',
  },
  QUEUED: {
    border: 'border-state-queued',
    text: 'text-state-queued',
    dot: 'bg-state-queued',
    rail: 'bg-state-queued',
    label: 'Queued',
  },
  WAITING: {
    border: 'border-state-waiting',
    text: 'text-state-waiting',
    dot: 'bg-state-waiting',
    rail: 'bg-state-waiting',
    label: 'Waiting for approval',
  },
  RESERVED: {
    border: 'border-state-queued',
    text: 'text-state-queued',
    dot: 'bg-state-queued',
    rail: 'bg-state-queued',
    label: 'Reserved',
  },
  RUNNING: {
    border: 'border-state-running',
    text: 'text-state-running',
    dot: 'bg-state-running',
    rail: 'bg-state-running',
    label: 'Running',
  },
  COMPLETED: {
    border: 'border-state-completed',
    text: 'text-state-completed',
    dot: 'bg-state-completed',
    rail: 'bg-state-completed',
    label: 'Completed',
  },
  FAILED: {
    border: 'border-state-failed',
    text: 'text-state-failed',
    dot: 'bg-state-failed',
    rail: 'bg-state-failed',
    label: 'Failed',
  },
  CANCELLED: {
    border: 'border-state-cancelled',
    text: 'text-state-cancelled',
    dot: 'bg-state-cancelled',
    rail: 'bg-state-cancelled',
    label: 'Cancelled',
  },
  SKIPPED: {
    border: 'border-line',
    text: 'text-text-faint',
    dot: 'bg-text-faint',
    rail: 'bg-line-bright',
    label: 'Skipped',
  },
};

/**
 * Category accents, for a node whose tool fronts no vendor and therefore shows
 * a glyph rather than a mark.
 *
 * Deliberately muted, and the reason has not changed: the saturated colours
 * belong to execution state, and a node's category must never compete with
 * whether it is running.
 *
 * The values are tokens, not literals: an arbitrary `text-[#…]` value is a
 * colour baked into the class name, which opts the canvas out of every theme.
 * That is what these were, and on a light theme they were near-invisible.
 *
 * The keys are the categories `tools/*` actually declare. They drifted once —
 * the map was written against `image`/`video`/`text`, which no tool uses, so
 * `generation`, `network`, `ai`, `media`, `trigger`, `publishing`, `document`,
 * `communication` and `browser` all fell through to the fallback and roughly
 * fifty of fifty-six nodes rendered the same grey. If a new category appears,
 * it belongs here.
 */
/**
 * A category's accent, from the one shared map (`categoryToken`, also the
 * phone's) — the classes are written out so Tailwind sees them.
 */
const TOKEN_ACCENTS: Record<CategoryToken, string> = {
  ai: 'text-category-ai',
  generation: 'text-category-generation',
  media: 'text-category-media',
  network: 'text-category-network',
  document: 'text-category-document',
  publishing: 'text-category-publishing',
  browser: 'text-category-browser',
  utility: 'text-category-utility',
};

export function accentFor(category: string): string {
  return TOKEN_ACCENTS[categoryToken(category)];
}

