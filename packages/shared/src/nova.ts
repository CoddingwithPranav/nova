import { z } from 'zod';
import { antigravityToolCallSchema, REASONING_EFFORTS } from './antigravity.js';

/**
 * Nova's contracts.
 *
 * Nova is the lab's own agent: it reads the tool manifest, writes a workflow
 * graph, and hands it to the orchestrator that already exists. The API
 * validates with these and the dashboard compiles against them; the worker
 * never sees them, because a conversation is not a Job (ADR 0005) and because
 * what Nova starts *is* one (docs/adr/0037).
 *
 * The shapes deliberately echo `antigravity.ts` — same roles, same tool-call
 * shape — so the transcript can be handed to the transport unchanged. What
 * differs is that these tool calls are executed here.
 */

export const NOVA_ROLES = ['user', 'assistant', 'tool'] as const;
export type NovaRole = (typeof NOVA_ROLES)[number];

/**
 * How an assistant turn ended.
 *
 * `max_iterations` is not a success. The model was still working when the cap
 * stopped it, and showing that as a finished answer would hide a loop that
 * never converged.
 */
export const NOVA_MESSAGE_STATUSES = ['complete', 'stopped', 'max_iterations'] as const;
export type NovaMessageStatus = (typeof NOVA_MESSAGE_STATUSES)[number];

export const novaMessageSchema = z.object({
  id: z.string(),
  position: z.number().int().nonnegative(),
  role: z.enum(NOVA_ROLES),
  content: z.string().nullable(),
  status: z.enum(NOVA_MESSAGE_STATUSES),
  toolCalls: z.array(antigravityToolCallSchema).nullable(),
  toolCallId: z.string().nullable(),
  name: z.string().nullable(),
  /**
   * On an assistant message, the model and account that answered it. Null on
   * older rows. May differ from the conversation's pair: the operator can move
   * a conversation to another account, and the fallback ladder walks models.
   */
  model: z.string().nullable().default(null),
  credentialId: z.string().nullable().default(null),
  createdAt: z.iso.datetime(),
});
export type NovaMessageDto = z.infer<typeof novaMessageSchema>;

export const novaConversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The Antigravity account the next turn runs on. Movable at any time. */
  credentialId: z.string(),
  model: z.string(),
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  messages: z.array(novaMessageSchema),
});
export type NovaConversationDto = z.infer<typeof novaConversationSchema>;

/** The list view, which never carries transcripts. */
export const novaConversationSummarySchema = novaConversationSchema.omit({ messages: true }).extend({
  messageCount: z.number().int().nonnegative(),
  accountPresent: z.boolean(),
});
export type NovaConversationSummary = z.infer<typeof novaConversationSummarySchema>;

export const createNovaConversationSchema = z.object({
  credentialId: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
});

export const updateNovaConversationSchema = z.object({
  title: z.string().min(1).max(72).optional(),
  /**
   * Movable at any time; the next turn runs on the new pair. The transcript is
   * resent whole every turn, so a move costs only the upstream cache.
   */
  credentialId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
});

/**
 * One spoken or typed turn.
 *
 * There is no `tools` field, and that is the difference from
 * `antigravityTurnSchema`. Nova's tools are the lab's, fixed and server-side:
 * a caller that could name its own would be naming what the agent is allowed
 * to do, from the browser.
 */
export const novaTurnSchema = z.object({
  content: z.string().min(1).max(8_000),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  /** Spoken input. Nova answers a voice turn more briefly. */
  spoken: z.boolean().optional(),
  /**
   * Where the operator's device is, when they let the browser share it. The
   * lab runs on a server, so this is the only way "here" can mean them.
   */
  position: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracy: z.number().min(0).optional(),
    })
    .optional(),
});
export type NovaTurn = z.infer<typeof novaTurnSchema>;

/** The answer to a `confirm` event. The turn is blocked until it arrives. */
/**
 * The answer to whichever gate the turn is blocked on.
 *
 * One body for both kinds, on one route, because they are one mechanism: the
 * same key, the same ten-minute decline, the same release on teardown. A second
 * route would be a second place for that lifetime to be got wrong.
 */
export const novaConfirmSchema = z.union([
  z.object({ approved: z.boolean() }),
  /** Which tool was picked off a choose-a-tool card. `null` is none of them. */
  z.object({ toolId: z.string().nullable() }),
  /**
   * The operator's picks off a fields card, keyed by `NovaPendingField.key`.
   * `null` is Cancel.
   */
  z.object({ values: z.record(z.string(), z.string()).nullable() }),
  /** The save card: keep the draft under a name, optionally on a schedule. `null` discards it. */
  z.object({ save: z.lazy(() => novaSaveAnswerSchema).nullable() }),
]);
export type NovaConfirmBody = z.infer<typeof novaConfirmSchema>;

/**
 * What the SSE route emits.
 *
 * Extends the Antigravity turn's union rather than replacing it — `start`,
 * `delta`, `thought`, `error` and `done` mean exactly what they do there — with
 * the four events a loop that *executes* needs: a call starting, a call
 * ending, a call waiting on the operator, and one they refused.
 */
/**
 * One candidate on a choose-a-tool card.
 *
 * Enriched on the server rather than described by the model: the cost line and
 * the health come off the manifest, so a card cannot claim a tool is free or
 * healthy because the model believed it was.
 */
export interface ToolChoice {
  toolId: string;
  name: string;
  category: string;
  description: string;
  /** What one run of it spends, in the same words the confirm card uses. */
  cost: string;
  /** The tool's last health reading, when it publishes one. */
  health: string | null;
}

/**
 * When a saved automation should run on its own, as the save card offers it.
 * A deliberately small set — daily, weekly, every N minutes — of what
 * `createScheduleSchema` accepts; anything rarer is set on the Automation page.
 */
export const novaScheduleChoiceSchema = z.object({
  kind: z.enum(['DAILY', 'WEEKLY', 'INTERVAL']),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  intervalMinutes: z.number().int().min(5).max(10_080).optional(),
  timezone: z.string().min(1).max(64),
});
export type NovaScheduleChoice = z.infer<typeof novaScheduleChoiceSchema>;

export const novaSaveAnswerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  schedule: novaScheduleChoiceSchema.nullable(),
});
export type NovaSaveAnswer = z.infer<typeof novaSaveAnswerSchema>;

/** What the save card shows: the draft, a suggested name and, if Nova thinks it recurs, a schedule. */
export interface NovaSaveProposal {
  workflowId: string;
  name: string;
  /** One line on what it does, from Nova. */
  summary: string;
  nodeCount: number;
  schedule: NovaScheduleChoice | null;
}

/** One pickable value on a fields card. */
export interface NovaFieldOption {
  /** What is sent back. Always a string on the wire. */
  value: string;
  label: string;
  /** A faint second line — the account handle, a category. */
  detail?: string;
  /** The typed value, when the schema's is not a string (a numeric enum). */
  raw?: unknown;
}

/**
 * A value the lab could not decide on its own and the operator must pick.
 *
 * Built on the server from the vault and the tool's schema — never from what
 * the model wrote — so a card cannot offer an account that does not exist.
 */
export interface NovaPendingField {
  /** Unique within one card: `field`, or `node.field` for a workflow. */
  key: string;
  field: string;
  label: string;
  /** The tool the value is for, so two "Account" rows on one card read apart. */
  toolName: string;
  description?: string;
  options: NovaFieldOption[];
}

/**
 * One tool call from a conversation's history, for the Activity panel.
 *
 * Built on the server from the stored messages, so the summary is the
 * toolbox's own sentence rather than a second copy of it in the dashboard.
 * Timing comes from when the loop persisted each message — a call starts when
 * its assistant message (or the call before it) was written and ends when its
 * result was — which is exact to the write, and plenty for a duration bar.
 */
export interface NovaActivity {
  callId: string;
  name: string;
  summary: string;
  ok: boolean;
  declined: boolean;
  result: string;
  startedAt: string;
  endedAt: string;
  /** Which question it answered: the 0-based index of the user message before it. */
  turn: number;
  ref?: { jobId?: string; runId?: string };
}

export type NovaEvent =
  | { type: 'start'; model: string; accountId: string }
  | { type: 'delta'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_start'; callId: string; name: string; summary: string }
  | {
      type: 'tool_end';
      callId: string;
      name: string;
      ok: boolean;
      summary: string;
      /**
       * What the call started, when it started something.
       *
       * Carried as a field rather than left in `summary` for the Work column to
       * parse back out: a surface that reads ids out of a sentence breaks the
       * day the sentence is reworded.
       */
      ref?: { jobId?: string; runId?: string };
    }
  | { type: 'confirm'; callId: string; name: string; summary: string; cost: string }
  /**
   * A fork put to the operator: several tools would do, pick one.
   *
   * A sibling of `confirm` rather than a mechanism of its own — it opens the
   * same gate, blocks the same turn, declines itself after the same ten
   * minutes, and is released by the same teardown. The only difference is what
   * comes back: a tool id instead of a yes.
   */
  | { type: 'choose'; callId: string; purpose: string; options: ToolChoice[] }
  /** Which one was taken, or null when the operator picked nothing. */
  | { type: 'chosen'; callId: string; toolId: string | null }
  /**
   * Values the operator must pick before a call goes ahead — which of two
   * channels, which of three voices. The same gate as `confirm` and `choose`,
   * rendered as a selection rather than asked as a question.
   */
  | { type: 'fields'; callId: string; purpose: string; fields: NovaPendingField[] }
  /** Answered, or cancelled when `values` is null. */
  | { type: 'fields_answered'; callId: string; values: Record<string, string> | null }
  /** Keep this draft automation? Answered with a name (and a schedule), or discarded. */
  | { type: 'save'; callId: string; proposal: NovaSaveProposal }
  | { type: 'saved'; callId: string; kept: boolean; workflowId: string; name: string | null; scheduled: boolean }
  | { type: 'declined'; callId: string; name: string }
  /**
   * The memory rows recalled as context for this turn, so the brain can fire
   * the neurons Nova is actually using. Ids of `nova_memory` rows, or of the
   * brain's grouped neurons (`doc:<file>`, `tool:<id>`) — the view maps both.
   */
  | { type: 'recalled'; ids: string[] }
  | { type: 'error'; message: string; code: string | null }
  | { type: 'done'; status: NovaMessageStatus };

/**
 * Whether the stored conversation already holds a turn the page painted live.
 *
 * The live copy is retired on this, not on a refetch having happened: the
 * refetch can land a task after the live copy is cleared (React Query
 * notifies on a later tick), fail, or come back before the server has
 * written the reply — and each of those was a reply that blinked out or
 * vanished until the next question. A turn with a question is held once
 * that question and an answer after it are stored; a follow-up, once its
 * last answer is.
 */
export function storedHoldsTurn(
  messages: ReadonlyArray<{ role: string; content?: string | null }>,
  turn: { user: string; text: string; followUp?: boolean | undefined },
): boolean {
  const said = turn.text.trim();

  if (!turn.followUp && turn.user.trim()) {
    const question = turn.user.trim();
    let asked = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role === 'user' && (message.content ?? '').trim() === question) {
        asked = index;
        break;
      }
    }
    if (asked < 0) return false;
    if (!said) return true;
    return messages.slice(asked + 1).some((message) => message.role === 'assistant' && (message.content ?? '').trim() !== '');
  }

  if (!said) return true;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const content = (message.content ?? '').trim();
    if (message.role === 'assistant' && content) return said.endsWith(content) || content.endsWith(said);
  }
  return false;
}
