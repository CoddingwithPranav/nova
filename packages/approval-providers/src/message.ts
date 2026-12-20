import { DECISION_PRESENTATION, REVIEWER_DECISIONS, type ReviewerDecision } from '@homelab/shared';
import { encodeCustomId } from './interaction.js';
import { formatBytes, type Disposition } from './attachments.js';
import type { ApprovalFile, ApprovalRequestInput } from './provider.js';

/**
 * The review message, as data.
 *
 * Built as a plain object rather than through discord.js builders so it can be
 * asserted in a test without a bot, a token or a network — the same reason
 * `tools/media/src/args.ts` builds an argv array instead of driving ffmpeg.
 * The provider turns this into the library's shapes at the last moment.
 */

/** Discord's embed description limit. */
const DESCRIPTION_MAX = 4096;
/** Discord's limit on a field value. */
const FIELD_MAX = 1024;

export interface MessageField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface MessageButton {
  customId: string;
  label: string;
  emoji: string;
  style: 'success' | 'danger' | 'secondary';
}

export interface ReviewMessage {
  title: string;
  description: string;
  fields: MessageField[];
  buttons: MessageButton[];
  /** A line naming what could not be attached, or null. */
  footnote: string | null;
}

const BUTTON_STYLE: Record<ReviewerDecision, MessageButton['style']> = {
  APPROVED: 'success',
  REJECTED: 'danger',
  REGENERATE: 'secondary',
  CHANGES_REQUESTED: 'secondary',
};

export function buildReviewMessage(
  request: ApprovalRequestInput,
  dispositions: ReadonlyMap<string, Disposition>,
): ReviewMessage {
  const fields: MessageField[] = [];

  if (request.instructions.trim()) {
    fields.push({ name: 'What to check', value: truncate(request.instructions, FIELD_MAX) });
  }

  // The reviewed context, pretty-printed. A reviewer who has to open the
  // dashboard to find out what they are approving will approve without
  // looking, which defeats the gate.
  const context = renderContext(request.context);
  if (context) {
    fields.push({ name: 'Context', value: truncate(context, FIELD_MAX) });
  }

  // The full files, playable from a phone, when the lab could sign a link.
  // Placed before Expires so the thing to look at comes before the deadline.
  const linked = request.files.filter((file) => typeof file.url === 'string' && /^https?:\/\//.test(file.url));
  if (linked.length > 0) {
    fields.push({
      name: 'Watch',
      value: truncate(linked.map((file) => `[${file.filename}](${file.url})`).join('\n'), FIELD_MAX),
    });
  }

  if (request.expiresAt) {
    // Discord's relative timestamp, so it counts down in the reader's own
    // timezone rather than showing a UTC string they have to convert.
    const seconds = Math.floor(request.expiresAt.getTime() / 1000);
    fields.push({ name: 'Expires', value: `<t:${seconds}:R>`, inline: true });
  }

  fields.push({
    name: 'Who can decide',
    value:
      request.allowedUserIds.length === 0 && request.allowedRoleIds.length === 0
        ? 'Anyone in this channel'
        : [
            ...request.allowedUserIds.map((id) => `<@${id}>`),
            ...request.allowedRoleIds.map((id) => `<@&${id}>`),
          ].join(' '),
    inline: true,
  });

  const notes = [...dispositions.values()]
    .filter((disposition) => disposition.kind !== 'attach')
    .map((disposition) => disposition.reason);

  return {
    title: truncate(request.title, 256),
    description: truncate(
      request.instructions.trim() ? '' : 'Review the attached output and decide.',
      DESCRIPTION_MAX,
    ),
    fields,
    buttons: REVIEWER_DECISIONS.map((decision) => ({
      customId: encodeCustomId(request.approvalId, decision),
      label: DECISION_PRESENTATION[decision].label,
      emoji: DECISION_PRESENTATION[decision].emoji,
      style: BUTTON_STYLE[decision],
    })),
    footnote: notes.length > 0 ? notes.join(' · ') : null,
  };
}

/** The line that replaces the buttons once somebody has decided. */
export function describeOutcome(outcome: {
  decision: ReviewerDecision;
  reviewerName: string | null;
  feedback: string;
}): string {
  const { emoji, label } = DECISION_PRESENTATION[outcome.decision];
  const who = outcome.reviewerName ? ` by ${outcome.reviewerName}` : '';
  const why = outcome.feedback.trim() ? `\n> ${truncate(outcome.feedback, 500)}` : '';
  return `${emoji} **${label}**${who}${why}`;
}

/**
 * The reviewed value, as something readable in a chat message.
 *
 * A string passes through; anything else is pretty-printed JSON in a fence.
 * `String(value)` would render the common case — an object from an upstream
 * node — as `[object Object]`, which is the same trap the AI nodes hit.
 */
function renderContext(context: unknown): string | null {
  if (context === null || context === undefined) return null;
  if (typeof context === 'string') return context.trim() || null;

  try {
    const json = JSON.stringify(context, null, 2);
    return json ? `\`\`\`json\n${json}\n\`\`\`` : null;
  } catch {
    return null;
  }
}

/** Discord rejects an over-length field outright, so everything is cut to fit. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export { formatBytes };
export type { ApprovalFile };
