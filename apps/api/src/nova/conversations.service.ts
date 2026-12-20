import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  AntigravityToolCall,
  NovaConversationDto,
  NovaConversationSummary,
  NovaMessageDto,
  NovaMessageStatus,
  NovaRole,
  ReasoningEffortName,
} from '@homelab/shared';
import { antigravityModels } from '@homelab/antigravity';
import { PrismaService } from '../prisma/prisma.service.js';

const NEW_TITLE = 'New conversation';

/**
 * Nova's transcripts.
 *
 * Shaped after `AntigravityConversationsService`, and separate for the reason
 * the schema records: these tool calls are executed. Append-only, ordered by an
 * explicit `position` rather than a timestamp — a call and its result land in
 * the same millisecond often enough that a transcript sorted by `createdAt`
 * cannot be replayed to a model.
 */
@Injectable()
export class NovaConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<NovaConversationSummary[]> {
    const [rows, accounts] = await Promise.all([
      this.prisma.client.novaConversation.findMany({
        orderBy: { updatedAt: 'desc' },
        include: { _count: { select: { messages: true } } },
      }),
      this.prisma.client.credential.findMany({
        where: { type: 'antigravity' },
        select: { id: true },
      }),
    ]);

    const present = new Set(accounts.map((account) => account.id));
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      credentialId: row.credentialId,
      model: row.model,
      reasoningEffort: (row.reasoningEffort as ReasoningEffortName | null) ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      messageCount: row._count.messages,
      accountPresent: present.has(row.credentialId),
    }));
  }

  async get(id: string): Promise<NovaConversationDto> {
    const row = await this.prisma.client.novaConversation.findUnique({
      where: { id },
      include: { messages: { orderBy: { position: 'asc' } } },
    });
    if (!row) throw new NotFoundException('Conversation not found');
    return toDto(row, row.messages);
  }

  async create(input: {
    credentialId: string;
    model: string;
    reasoningEffort?: ReasoningEffortName;
  }): Promise<NovaConversationDto> {
    await this.assertSession(input);

    const row = await this.prisma.client.novaConversation.create({
      data: {
        title: NEW_TITLE,
        credentialId: input.credentialId,
        model: input.model,
        reasoningEffort: input.reasoningEffort ?? null,
      },
    });
    return toDto(row, []);
  }

  async update(
    id: string,
    changes: {
      title?: string;
      credentialId?: string;
      model?: string;
      reasoningEffort?: ReasoningEffortName | null;
    },
  ): Promise<NovaConversationDto> {
    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.novaConversation.findUnique({
        where: { id },
        include: { _count: { select: { messages: true } } },
      });
      if (!row) throw new NotFoundException('Conversation not found');

      // Movable at any time. The transcript is resent whole every turn, so
      // the next one simply runs on the new pair; what is lost is the
      // upstream session's cache, and thought signatures written by another
      // model, which `toAgentMessages` drops. An account that ran dry
      // mid-conversation is exactly when someone reaches for this.
      await this.assertSession(changes);
      if (changes.title !== undefined && changes.title.trim() === '') {
        throw new BadRequestException('Title cannot be empty');
      }

      const updated = await tx.novaConversation.update({
        where: { id },
        data: {
          ...(changes.title !== undefined ? { title: changes.title.trim().slice(0, 72) } : {}),
          ...(changes.credentialId !== undefined ? { credentialId: changes.credentialId } : {}),
          ...(changes.model !== undefined ? { model: changes.model } : {}),
          ...(changes.reasoningEffort !== undefined
            ? { reasoningEffort: changes.reasoningEffort }
            : {}),
        },
        include: { messages: { orderBy: { position: 'asc' } } },
      });
      return toDto(updated, updated.messages);
    });
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    await this.prisma.client.novaConversation.delete({ where: { id } }).catch(() => {
      throw new NotFoundException('Conversation not found');
    });
    return { deleted: true };
  }

  /**
   * Clears Nova's history: every conversation but the ones named, which have a
   * turn in flight — deleting those would pull the rows out from under a
   * stream still writing to them. Her memory (`nova_memory`) is not a
   * conversation and is kept.
   */
  async removeAll(except: readonly string[]): Promise<{ deleted: number; skipped: number }> {
    const { count } = await this.prisma.client.novaConversation.deleteMany({
      where: except.length > 0 ? { id: { notIn: [...except] } } : {},
    });
    const skipped = except.length > 0 ? await this.prisma.client.novaConversation.count({ where: { id: { in: [...except] } } }) : 0;
    return { deleted: count, skipped };
  }

  /** Every conversation pinned to an account being disconnected. */
  async removeForAccount(credentialId: string): Promise<{ deleted: number }> {
    const { count } = await this.prisma.client.novaConversation.deleteMany({
      where: { credentialId },
    });
    return { deleted: count };
  }

  /**
   * An account that is an Antigravity credential, and a model that can drive
   * the loop. A non-agentic model (an image model) would answer every turn
   * without calling a tool — the first-key bug `ensureConversation` had.
   */
  private async assertSession(input: { credentialId?: string; model?: string }): Promise<void> {
    if (input.credentialId !== undefined) {
      const account = await this.prisma.client.credential.findFirst({
        where: { id: input.credentialId, type: 'antigravity' },
        select: { id: true },
      });
      if (!account) throw new BadRequestException('That Antigravity account does not exist');
    }
    if (input.model !== undefined) {
      const known = antigravityModels().find((model) => model.id === input.model);
      if (!known) throw new BadRequestException(`Antigravity has no model "${input.model}"`);
      if (!known.agentic) {
        throw new BadRequestException(`${known.label} cannot call tools, so it cannot run Nova`);
      }
    }
  }

  async appendUser(conversationId: string, content: string): Promise<void> {
    await this.append(conversationId, { role: 'user', content, status: 'complete' });
  }

  /**
   * One message from the loop, written exactly as the loop reported it.
   *
   * The loop emits the rows to persist rather than leaving them to be rebuilt
   * from deltas, because a rebuild is where a turn the operator interrupted
   * stops being distinguishable from one that finished.
   */
  async appendFromAgent(
    conversationId: string,
    message: {
      role: NovaRole;
      content?: string | null;
      toolCalls?: AntigravityToolCall[] | null;
      toolCallId?: string | null;
      name?: string | null;
      model?: string | null;
      credentialId?: string | null;
    },
    status: NovaMessageStatus = 'complete',
  ): Promise<void> {
    await this.append(conversationId, { ...message, status });
  }

  /**
   * Settles the last assistant turn of a conversation.
   *
   * Messages are written as the loop reports them, which is before the turn's
   * own outcome is known — so a turn the operator stopped, or one the cap cut
   * short, is corrected here rather than being left reading as complete.
   */
  async markLastStatus(conversationId: string, status: NovaMessageStatus): Promise<void> {
    const last = await this.prisma.client.novaMessage.findFirst({
      where: { conversationId, role: 'assistant' },
      orderBy: { position: 'desc' },
      select: { id: true },
    });
    if (!last) return;
    await this.prisma.client.novaMessage.update({ where: { id: last.id }, data: { status } });
  }

  /** The first user turn names the conversation, so a rail is readable. */
  async titleFrom(conversationId: string, text: string): Promise<boolean> {
    const row = await this.prisma.client.novaConversation.findUnique({
      where: { id: conversationId },
      select: { title: true },
    });
    if (!row || row.title !== NEW_TITLE) return false;

    const title = text.trim().replace(/\s+/g, ' ').slice(0, 72);
    if (!title) return false;
    await this.prisma.client.novaConversation.update({
      where: { id: conversationId },
      data: { title },
    });
    return true;
  }

  /** The generated name, replacing the placeholder. */
  async rename(conversationId: string, title: string): Promise<void> {
    await this.prisma.client.novaConversation.update({
      where: { id: conversationId },
      data: { title },
    });
  }

  private async append(
    conversationId: string,
    message: {
      role: NovaRole;
      content?: string | null;
      status: NovaMessageStatus;
      toolCalls?: AntigravityToolCall[] | null;
      toolCallId?: string | null;
      name?: string | null;
      model?: string | null;
      credentialId?: string | null;
    },
  ): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const last = await tx.novaMessage.findFirst({
        where: { conversationId },
        orderBy: { position: 'desc' },
        select: { position: true },
      });

      await tx.novaMessage.create({
        data: {
          conversationId,
          position: (last?.position ?? -1) + 1,
          role: message.role,
          content: message.content ?? null,
          status: message.status,
          toolCalls: (message.toolCalls ?? null) as never,
          toolCallId: message.toolCallId ?? null,
          name: message.name ?? null,
          model: message.model ?? null,
          credentialId: message.credentialId ?? null,
        },
      });

      // Touched so the rail orders by real activity rather than by creation.
      await tx.novaConversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      });
    });
  }
}

interface ConversationRow {
  id: string;
  title: string;
  credentialId: string;
  model: string;
  reasoningEffort: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MessageRow {
  id: string;
  position: number;
  role: string;
  content: string | null;
  status: string;
  toolCalls: unknown;
  toolCallId: string | null;
  name: string | null;
  model: string | null;
  credentialId: string | null;
  createdAt: Date;
}

function toDto(row: ConversationRow, messages: MessageRow[]): NovaConversationDto {
  return {
    id: row.id,
    title: row.title,
    credentialId: row.credentialId,
    model: row.model,
    reasoningEffort: (row.reasoningEffort as ReasoningEffortName | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    messages: messages.map(toMessageDto),
  };
}

function toMessageDto(row: MessageRow): NovaMessageDto {
  return {
    id: row.id,
    position: row.position,
    role: row.role as NovaRole,
    content: row.content,
    status: row.status as NovaMessageStatus,
    toolCalls: (row.toolCalls as AntigravityToolCall[] | null) ?? null,
    toolCallId: row.toolCallId,
    name: row.name,
    model: row.model,
    credentialId: row.credentialId,
    createdAt: row.createdAt.toISOString(),
  };
}
