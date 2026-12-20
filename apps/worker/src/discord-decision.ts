import { EmbedBuilder, MessageFlags } from 'discord.js';
import { describeOutcome } from '@homelab/approval-providers';
import type { ReviewerDecision } from '@homelab/shared';

/** The part of a button click or modal submit a decision needs. */
export interface DecisionSurface {
  /** The review message the button sat on. */
  message?: { embeds: unknown[] } | null;
  deferUpdate(): Promise<unknown>;
  editReply(payload: unknown): Promise<unknown>;
  followUp(payload: unknown): Promise<unknown>;
}

export interface DecisionInput {
  approvalId: string;
  decision: ReviewerDecision;
  comment: string;
  reviewer: { id: string; name: string };
}

/**
 * Acknowledges a click, applies the decision, and shows the reviewer what
 * happened — in that order.
 *
 * The acknowledgement comes first because Discord gives three seconds and the
 * API call can take longer. What used to be missing was everything after it:
 * once `deferUpdate` had answered Discord, a refused decision was a line in the
 * worker log and nothing else, so an approval that never resumed its run looked
 * in Discord exactly like one that had. Now a failure is said to the reviewer,
 * privately, and the buttons stay so they can try again; a success rewrites the
 * message with the outcome and removes the buttons.
 *
 * The rewrite goes through the interaction itself (`editReply` edits the
 * message a deferred component interaction came from), not through a second
 * client logging in: that would be a second Gateway session on the same token.
 *
 * Returns whether the decision was recorded.
 */
export async function applyDiscordDecision(
  target: DecisionSurface,
  decide: (input: DecisionInput) => Promise<void>,
  input: DecisionInput,
  onRefused?: (reason: string) => void,
): Promise<boolean> {
  await target.deferUpdate();

  try {
    await decide(input);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await target
      .followUp({
        content: `⚠️ That decision was not recorded — the run is still waiting.\n${reason.slice(0, 1500)}`,
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => undefined);
    onRefused?.(reason);
    return false;
  }

  const outcome = describeOutcome({
    decision: input.decision,
    reviewerName: input.reviewer.name,
    feedback: input.comment,
  });
  const original = target.message?.embeds[0];
  const embed = original
    ? EmbedBuilder.from(original as Parameters<typeof EmbedBuilder.from>[0])
    : new EmbedBuilder();
  embed.addFields({ name: 'Outcome', value: outcome });

  // Cosmetic, so best effort: the decision is already recorded and the run
  // already resuming, and a deleted message must not report otherwise.
  await target.editReply({ embeds: [embed], components: [] }).catch(() => undefined);
  return true;
}
