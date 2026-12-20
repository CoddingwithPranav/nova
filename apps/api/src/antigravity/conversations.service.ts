import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AntigravityMessage, Prisma } from '@homelab/db';
import type {
  AntigravityContentPart,
  AntigravityConversationDto,
  AntigravityConversationSummary,
  AntigravityMessageDto,
  AntigravityToolCall,
  ReasoningEffortName,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Persistent Antigravity chats.
 *
 * Every rule the standalone server enforced is kept, because each one is there
 * for a reason a transcript would otherwise lie about:
 *
 * - **The account and the model are fixed once a conversation starts.** An
 *   Antigravity session belongs to an account; moving a started conversation
 *   would begin a new session and present it as the same thread.
 * - **Editing a user turn truncates everything after it.** The replies that
 *   followed answered a question that no longer exists.
 * - **A stopped turn is recorded as stopped.** Reporting a partial answer as
 *   complete makes a truncated reply look like the whole one.
 * - **A tool result must match a call the model actually made**, by id *and*
 *   name, and only once.
 *
 * What changed is the mechanism, not the rules: the server held a promise
 * chain per conversation id to stop two turns clobbering each other, which is
 * a transaction with extra steps. These are transactions.
 */

const TITLE_LIMIT = 72;
const NEW_TITLE = 'New chat';

@Injectable()
export class AntigravityConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<AntigravityConversationSummary[]> {
    const [rows, accounts] = await Promise.all([
      this.prisma.client.antigravityConversation.findMany({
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
      // A conversation outlives its account. Saying so is what stops "why
      // does this one refuse to send" being a mystery.
      accountPresent: present.has(row.credentialId),
    }));
  }

  async get(id: string): Promise<AntigravityConversationDto> {
    const row = await this.prisma.client.antigravityConversation.findUnique({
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
  }): Promise<AntigravityConversationDto> {
    // The account must exist *before* the row, so a conversation can never be
    // pinned to nothing.
    const account = await this.prisma.client.credential.findFirst({
      where: { id: input.credentialId, type: 'antigravity' },
      select: { id: true },
    });
    if (!account) throw new BadRequestException('That Antigravity account does not exist');

    const row = await this.prisma.client.antigravityConversation.create({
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
  ): Promise<AntigravityConversationDto> {
    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.antigravityConversation.findUnique({
        where: { id },
        include: { _count: { select: { messages: true } } },
      });
      if (!row) throw new NotFoundException('Conversation not found');

      const movingSession = changes.credentialId !== undefined || changes.model !== undefined;
      if (movingSession && row._count.messages > 0) {
        throw new BadRequestException(
          'Account and model cannot change after a conversation starts. Start a new chat to use another account or model.',
        );
      }

      if (changes.title !== undefined && changes.title.trim() === '') {
        throw new BadRequestException('Title cannot be empty');
      }

      const updated = await tx.antigravityConversation.update({
        where: { id },
        data: {
          ...(changes.title !== undefined ? { title: title(changes.title) } : {}),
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

  /**
   * Every conversation pinned to one account, removed with it.
   *
   * `credentialId` is a plain column rather than a relation — a conversation
   * outlives the credential it names, so nothing cascades — which means
   * deleting an account would otherwise leave transcripts pointing at a
   * credential that is gone.
   */
  async removeForAccount(credentialId: string): Promise<number> {
    const { count } = await this.prisma.client.antigravityConversation.deleteMany({ where: { credentialId } });
    return count;
  }

  async remove(id: string): Promise<void> {
    try {
      // Messages cascade; the account does not, because it is not a relation.
      await this.prisma.client.antigravityConversation.delete({ where: { id } });
    } catch {
      throw new NotFoundException('Conversation not found');
    }
  }

  /**
   * Appends a user turn, and names the conversation if it is still unnamed.
   *
   * The title comes from the first thing asked, because a list of chats all
   * called "New chat" is a list nobody can navigate.
   */
  async appendUserMessage(
    id: string,
    content: string | AntigravityContentPart[],
  ): Promise<AntigravityMessageDto> {
    const normalised = normaliseContent(content);

    return this.prisma.client.$transaction(async (tx) => {
      const row = await tx.antigravityConversation.findUnique({ where: { id } });
      if (!row) throw new NotFoundException('Conversation not found');

      const position = await nextPosition(tx, id);
      const message = await tx.antigravityMessage.create({
        data: {
          conversationId: id,
          position,
          role: 'user',
          content: normalised as Prisma.InputJsonValue,
          status: 'complete',
        },
      });

      await tx.antigravityConversation.update({
        where: { id },
        data: row.title === NEW_TITLE ? { title: titleFrom(normalised) } : { updatedAt: new Date() },
      });

      return toMessage(message);
    });
  }

  async appendAssistantMessage(
    id: string,
    content: string,
    status: 'complete' | 'stopped',
    toolCalls: AntigravityToolCall[] | null,
  ): Promise<AntigravityMessageDto> {
    return this.prisma.client.$transaction(async (tx) => {
      const position = await nextPosition(tx, id);
      const message = await tx.antigravityMessage.create({
        data: {
          conversationId: id,
          position,
          role: 'assistant',
          content,
          status,
          toolCalls: (toolCalls ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
      await tx.antigravityConversation.update({ where: { id }, data: { updatedAt: new Date() } });
      return toMessage(message);
    });
  }

  /**
   * Records a human-supplied function result.
   *
   * Three guards, each of which the standalone server learned to need: the
   * call must exist, it must have the name being claimed, and it must not
   * already be answered. Without the second, a result could be attached to a
   * different call than the one it answers; without the third, a double-click
   * sends the model two answers to one question.
   */
  async appendToolMessage(
    id: string,
    toolCallId: string,
    name: string,
    result: string,
  ): Promise<AntigravityMessageDto> {
    return this.prisma.client.$transaction(async (tx) => {
      const messages = await tx.antigravityMessage.findMany({
        where: { conversationId: id },
        orderBy: { position: 'asc' },
      });
      if (messages.length === 0) throw new NotFoundException('Conversation not found');

      const matched = messages.some((message) =>
        (asToolCalls(message.toolCalls) ?? []).some(
          (call) => call.id === toolCallId && call.function.name === name,
        ),
      );
      if (!matched) throw new BadRequestException('Tool call not found');

      if (messages.some((message) => message.toolCallId === toolCallId)) {
        throw new BadRequestException('Tool result already submitted');
      }

      const message = await tx.antigravityMessage.create({
        data: {
          conversationId: id,
          position: messages[messages.length - 1]!.position + 1,
          role: 'tool',
          content: result,
          status: 'complete',
          toolCallId,
          name,
        },
      });
      await tx.antigravityConversation.update({ where: { id }, data: { updatedAt: new Date() } });
      return toMessage(message);
    });
  }

  /** Drops the last assistant turn so it can be asked again. */
  async prepareRegeneration(id: string): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const last = await tx.antigravityMessage.findFirst({
        where: { conversationId: id },
        orderBy: { position: 'desc' },
      });
      if (!last) throw new NotFoundException('Conversation not found');
      if (last.role !== 'assistant') {
        throw new BadRequestException('Conversation has no assistant response to regenerate');
      }
      await tx.antigravityMessage.delete({ where: { id: last.id } });
    });
  }

  /**
   * Rewrites a user turn and discards everything after it.
   *
   * Keeping the later replies would leave a transcript in which the model
   * answers a question that is no longer written down.
   */
  async editUserMessage(
    id: string,
    messageId: string,
    content: string | AntigravityContentPart[],
  ): Promise<void> {
    const normalised = normaliseContent(content);

    await this.prisma.client.$transaction(async (tx) => {
      const message = await tx.antigravityMessage.findFirst({
        where: { id: messageId, conversationId: id },
      });
      if (!message || message.role !== 'user') throw new NotFoundException('User message not found');

      await tx.antigravityMessage.deleteMany({
        where: { conversationId: id, position: { gt: message.position } },
      });
      await tx.antigravityMessage.update({
        where: { id: messageId },
        data: {
          content: normalised as Prisma.InputJsonValue,
          status: 'complete',
          createdAt: new Date(),
        },
      });

      if (message.position === 0) {
        await tx.antigravityConversation.update({
          where: { id },
          data: { title: titleFrom(normalised) },
        });
      }
    });
  }
}

type Tx = Parameters<Parameters<PrismaService['client']['$transaction']>[0]>[0];

async function nextPosition(tx: Tx, conversationId: string): Promise<number> {
  const last = await tx.antigravityMessage.findFirst({
    where: { conversationId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  return last ? last.position + 1 : 0;
}

/**
 * Drops the parts that carry nothing, and refuses a turn that is only those.
 *
 * An empty text part and an image with no URL both arrive from a composer
 * someone half-filled, and sending either asks Google to answer nothing.
 */
function normaliseContent(
  content: string | AntigravityContentPart[],
): string | AntigravityContentPart[] {
  if (typeof content === 'string') {
    if (content.trim() === '') throw new BadRequestException('Message cannot be empty');
    return content;
  }

  const parts = content.filter((part) =>
    part.type === 'text' ? part.text.trim() !== '' : part.image_url.url.trim() !== '',
  );
  if (parts.length === 0) throw new BadRequestException('Message cannot be empty');
  return parts;
}

function title(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > TITLE_LIMIT ? `${collapsed.slice(0, TITLE_LIMIT - 1)}…` : collapsed;
}

function titleFrom(content: string | AntigravityContentPart[]): string {
  if (typeof content === 'string') return title(content);
  const text = content.find((part) => part.type === 'text');
  // A turn that is only pictures still needs a name.
  return text && text.type === 'text' ? title(text.text) : 'Image';
}

function asToolCalls(value: unknown): AntigravityToolCall[] | null {
  return Array.isArray(value) ? (value as AntigravityToolCall[]) : null;
}

function toMessage(row: AntigravityMessage): AntigravityMessageDto {
  return {
    id: row.id,
    position: row.position,
    role: row.role as AntigravityMessageDto['role'],
    content: row.content as AntigravityMessageDto['content'],
    status: row.status as AntigravityMessageDto['status'],
    toolCalls: asToolCalls(row.toolCalls),
    toolCallId: row.toolCallId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  };
}

function toDto(
  row: {
    id: string;
    title: string;
    credentialId: string;
    model: string;
    reasoningEffort: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  messages: AntigravityMessage[],
): AntigravityConversationDto {
  return {
    id: row.id,
    title: row.title,
    credentialId: row.credentialId,
    model: row.model,
    reasoningEffort: (row.reasoningEffort as ReasoningEffortName | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    messages: messages.map(toMessage),
  };
}
