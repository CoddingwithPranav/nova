import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  AntigravityGateway,
  antigravityErrorResponse,
  frameFinished,
  frameText,
  frameThought,
  frameToolCalls,
  readFrames,
  selectAccount,
  type ChatCompletionRequest,
  type ChatMessage,
} from '@homelab/antigravity';
import type {
  AntigravityContentPart,
  AntigravityConversationDto,
  AntigravityToolCall,
  AntigravityTurn,
  ReasoningEffortName,
} from '@homelab/shared';
import { AntigravityAccountStore } from './account-store.js';
import { AntigravityConversationsService } from './conversations.service.js';
import { AntigravityImagesService } from './images.service.js';

/**
 * One turn of a conversation, streamed.
 *
 * **Why this is not a Job.** Every other execution in this lab goes through
 * the job pipeline, and that is the rule (ADR 0005). A chat turn cannot: a Job
 * returns a result, and what a person watching a chat needs is the tokens as
 * they arrive. So this answers inside the API process and streams — which is
 * also why `AntigravityGateway` keeps its own per-account queue. The
 * scheduler's pool rations *node* work; nothing in the ledger knows about a
 * browser tab, and two tabs on one Google account is exactly what Google
 * treats as an unofficial client misbehaving.
 *
 * The turn is persisted around the stream, not inside it: the user message
 * before, the assistant message after. A stream the client abandons still
 * lands as `stopped`, because a partial answer that was never written down is
 * a conversation that silently forgot a turn.
 */
@Injectable()
export class AntigravityChatService {
  private readonly logger = new Logger(AntigravityChatService.name);
  private readonly gateway: AntigravityGateway;

  constructor(
    private readonly accounts: AntigravityAccountStore,
    private readonly conversations: AntigravityConversationsService,
    private readonly images: AntigravityImagesService,
  ) {
    this.gateway = new AntigravityGateway(accounts, undefined, {
      // A conversation turn can legitimately take minutes; the transport's
      // budget has to outlive the model rather than the other way round.
      requestTimeoutMs: 15 * 60_000,
    });
  }

  /** Every eligible account and whether it could take a turn right now. */
  async readiness() {
    const { data, recommendedAccountId } = await this.gateway.readiness();
    return {
      data: data.map((entry) => ({
        id: entry.id,
        email: entry.email,
        ready: entry.ready,
        cooldownUntil: entry.cooldownUntil,
        buckets: buckets(entry.quota),
        ...(entry.error ? { error: entry.error } : {}),
      })),
      recommendedAccountId,
    };
  }

  /** The quota of one account, for the gauge. */
  async quota(accountId: string) {
    return buckets(await this.gateway.quota(accountId));
  }

  /**
   * Sends a new user turn.
   *
   * The availability preflight runs **before** the message is written down.
   * That ordering is the whole lesson of this integration: OAuth success is
   * not model access, so an account can be connected, refresh a token, resolve
   * a project, and still be refused at generation — and a conversation whose
   * transcript holds a question Google never saw is worse than one that
   * refused to accept it.
   */
  async *send(
    conversationId: string,
    turn: AntigravityTurn,
  ): AsyncGenerator<StreamEvent> {
    const conversation = await this.conversations.get(conversationId);
    await this.ensureAccountUsable(conversation);
    await this.conversations.appendUserMessage(conversationId, turn.content);
    yield* this.generate(conversationId, turn);
  }

  /** Asks the same question again, having dropped the previous answer. */
  async *regenerate(
    conversationId: string,
    turn: Omit<AntigravityTurn, 'content'>,
  ): AsyncGenerator<StreamEvent> {
    const conversation = await this.conversations.get(conversationId);
    await this.ensureAccountUsable(conversation);
    await this.conversations.prepareRegeneration(conversationId);
    yield* this.generate(conversationId, turn);
  }

  /** Rewrites a user turn, discards what followed, and asks again. */
  async *resend(
    conversationId: string,
    messageId: string,
    turn: AntigravityTurn,
  ): AsyncGenerator<StreamEvent> {
    const conversation = await this.conversations.get(conversationId);
    await this.ensureAccountUsable(conversation);
    await this.conversations.editUserMessage(conversationId, messageId, turn.content);
    yield* this.generate(conversationId, turn);
  }

  /** Hands back a function result a person produced, and continues. */
  async *submitToolResult(
    conversationId: string,
    toolCallId: string,
    name: string,
    result: string,
    turn: Omit<AntigravityTurn, 'content'>,
  ): AsyncGenerator<StreamEvent> {
    const conversation = await this.conversations.get(conversationId);
    await this.ensureAccountUsable(conversation);
    await this.conversations.appendToolMessage(conversationId, toolCallId, name, result);
    yield* this.generate(conversationId, turn);
  }

  private async ensureAccountUsable(conversation: AntigravityConversationDto): Promise<void> {
    const accounts = await this.accounts.list();
    // Names the real problem rather than "account not found": a conversation
    // pinned to a removed account is a readable transcript that cannot
    // generate, which is deliberate.
    if (!accounts.some((account) => account.id === conversation.credentialId)) {
      throw new BadRequestException(
        'The Google account this conversation was pinned to has been removed. Start a new chat to use another one.',
      );
    }
    selectAccount(accounts, conversation.credentialId);
    await this.gateway.ensureAvailable(conversation.credentialId);
  }

  /**
   * Streams one generation and records whatever arrived.
   *
   * The `finally` is the important part. Whether the model finished, the client
   * navigated away, or the transport threw, the assistant turn is written —
   * `complete` if a terminal frame arrived, `stopped` otherwise. The
   * standalone server learned this the same way: a stream abandoned mid-answer
   * used to leave the conversation one turn short with no sign of why.
   */
  private async *generate(
    conversationId: string,
    turn: Omit<AntigravityTurn, 'content'>,
  ): AsyncGenerator<StreamEvent> {
    const conversation = await this.conversations.get(conversationId);
    const messages = await this.toProviderMessages(conversation);

    const request: ChatCompletionRequest = {
      model: conversation.model,
      messages,
      stream: true,
      // The conversation's own id, so every turn shares one Antigravity
      // session rather than starting a fresh one each time.
      user: conversation.id,
      web_search: turn.webSearch ?? false,
      ...(effort(turn.reasoningEffort ?? conversation.reasoningEffort)
        ? { reasoning_effort: effort(turn.reasoningEffort ?? conversation.reasoningEffort)! }
        : {}),
      // The declarations are the operator's, held in their browser and passed
      // through unread: the lab neither stores them nor executes one. So they
      // are cast rather than validated into `OpenAITool` — a shape this side
      // does not get to have an opinion about, and Google reports what it
      // will not accept.
      ...(turn.tools && turn.tools.length
        ? {
            tools: turn.tools as unknown as ChatCompletionRequest['tools'],
            tool_choice: 'auto' as const,
          }
        : {}),
    };

    let text = '';
    let toolCalls: AntigravityToolCall[] | null = null;
    let terminal = false;

    try {
      const result = await this.gateway.chat(request, conversation.credentialId);
      yield { type: 'start', model: result.effectiveModel, accountId: result.accountId };

      if (!result.response.ok) {
        const body = await result.response.text();
        throw new BadRequestException(
          `Antigravity answered ${result.response.status}: ${body.slice(0, 300)}`,
        );
      }

      for await (const frame of readFrames(result.response)) {
        const chunk = frameText(frame);
        if (chunk) {
          text += chunk;
          yield { type: 'delta', text: chunk };
        }
        const calls = frameToolCalls(frame);
        if (calls) {
          toolCalls = calls;
          yield { type: 'tool_calls', toolCalls: calls };
        }
        const thought = frameThought(frame);
        if (thought) yield { type: 'thought', text: thought };
        if (frameFinished(frame)) terminal = true;
      }
    } catch (error) {
      const shaped = antigravityErrorResponse(error);
      this.logger.warn(
        `Antigravity turn on ${conversationId} failed: ${shaped.body.error.message}`,
      );
      yield { type: 'error', message: shaped.body.error.message, code: shaped.body.error.code };
    } finally {
      // Written even when nothing arrived: an empty `stopped` turn is how the
      // page shows that the question was asked and the answer was not.
      await this.conversations
        .appendAssistantMessage(conversationId, text, terminal ? 'complete' : 'stopped', toolCalls)
        .catch((cause: unknown) => {
          this.logger.error(`Could not record the assistant turn on ${conversationId}`, cause);
        });
    }

    yield { type: 'done', status: terminal ? 'complete' : 'stopped' };
  }

  /**
   * The transcript as the provider wants it.
   *
   * Stored images are expanded to base64 **here and nowhere else** — the
   * provider boundary. They live as artifacts the rest of the time, because a
   * transcript carrying megabytes of base64 is a transcript that cannot be
   * listed.
   */
  private async toProviderMessages(
    conversation: AntigravityConversationDto,
  ): Promise<ChatMessage[]> {
    const messages: ChatMessage[] = [];

    for (const message of conversation.messages) {
      if (message.role === 'tool') {
        messages.push({
          role: 'tool',
          content: message.content as string,
          ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
          ...(message.name ? { name: message.name } : {}),
        });
        continue;
      }

      if (message.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: typeof message.content === 'string' ? message.content : null,
          ...(message.toolCalls ? { tool_calls: message.toolCalls } : {}),
        });
        continue;
      }

      messages.push({
        role: 'user',
        content:
          typeof message.content === 'string'
            ? message.content
            : await this.images.expand(message.content as AntigravityContentPart[]),
      });
    }

    return messages;
  }
}

export type StreamEvent =
  | { type: 'start'; model: string; accountId: string }
  | { type: 'delta'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_calls'; toolCalls: AntigravityToolCall[] }
  | { type: 'error'; message: string; code: string | null }
  | { type: 'done'; status: 'complete' | 'stopped' };

function effort(value: ReasoningEffortName | null | undefined): ReasoningEffortName | undefined {
  return value ?? undefined;
}

interface QuotaSummary {
  summary?: {
    groups?: {
      displayName?: string;
      buckets?: { displayName?: string; remainingFraction?: number; resetTime?: string }[];
    }[];
  };
}

function buckets(quota: unknown) {
  const summary = (quota ?? {}) as QuotaSummary;
  return (summary.summary?.groups ?? []).flatMap((group) =>
    (group.buckets ?? []).map((bucket) => ({
      group: group.displayName ?? 'Unknown',
      bucket: bucket.displayName ?? 'Unknown',
      remainingPercent:
        typeof bucket.remainingFraction === 'number'
          ? Math.round(bucket.remainingFraction * 100)
          : null,
      resetsAt: bucket.resetTime ?? null,
    })),
  );
}
