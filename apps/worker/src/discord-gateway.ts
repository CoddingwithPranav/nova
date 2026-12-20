import {
  ActionRowBuilder,
  Client,
  Events,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import type { PrismaClient } from '@homelab/db';
import {
  decodeCustomId,
  encodeCustomId,
  isAuthorised,
  parseIdList,
  REQUIRED_INTENTS,
  reviewerRoleIds,
} from '@homelab/approval-providers';
import { DECISION_PRESENTATION, decisionNeedsFeedback } from '@homelab/shared';
import type { CredentialVault } from '@homelab/credentials';
import { applyDiscordDecision, type DecisionInput, type DecisionSurface } from './discord-decision.js';
import { createLogger } from './logger.js';

/**
 * The socket that carries button clicks back.
 *
 * Discord's other option — an Interactions webhook — needs a public HTTPS URL
 * with signature verification, and this lab has none. The Gateway connects
 * outward, works behind NAT, and needs nothing exposed.
 *
 * **One connection per bot token, so it lives under the leader lock.** Discord
 * closes the older session when a second one opens on the same token, which
 * across several workers would be an endless reconnect loop with clicks landing
 * on whichever process won last. The schedule dispatcher is single for the same
 * reason.
 *
 * The decision itself is applied by the API's own service through an HTTP call,
 * not written here: the compare-and-swap, the resume and the event publishing
 * all already exist there, and a second implementation would be a second thing
 * that can disagree about what a decision does.
 */

export interface DiscordGatewayDeps {
  prisma: PrismaClient;
  vault: CredentialVault | null;
  /** Applies a decision. The API's `ApprovalsService.decide`, over HTTP. */
  decide(input: {
    approvalId: string;
    decision: string;
    comment: string;
    reviewer: { id: string; name: string };
  }): Promise<void>;
}

export interface DiscordGateway {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** The modal's single field. */
const FEEDBACK_FIELD = 'feedback';

export function createDiscordGateway(deps: DiscordGatewayDeps): DiscordGateway {
  const logger = createLogger('discord');
  /** One Gateway session per distinct bot token, keyed by the token. */
  const clients = new Map<string, Client>();

  /**
   * The tokens to listen with — every Discord credential's.
   *
   * Read from the vault rather than the environment, so a bot rotated in
   * Settings takes effect without a redeploy. Every bot, not the first: a
   * review is posted with whichever credential its node names, and only that
   * bot receives the click. Listening with the first one alone meant a review
   * sent by any other bot answered "This interaction failed".
   */
  async function currentTokens(): Promise<Set<string>> {
    const tokens = new Set<string>();
    if (!deps.vault) return tokens;
    for (const row of await deps.vault.list('discord')) {
      try {
        const token = (await deps.vault.resolve(row.id, 'discord'))['botToken'];
        if (token) tokens.add(token);
      } catch (error) {
        logger.warn('Could not open a Discord credential', {
          credentialId: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return tokens;
  }

  async function start(): Promise<void> {
    // No Discord configured is the normal state of a fresh lab, not an error.
    // The dashboard provider still resolves every approval.
    const tokens = await currentTokens();

    for (const [token, open] of clients) {
      if (tokens.has(token)) continue;
      clients.delete(token);
      await open.destroy().catch(() => undefined);
    }

    for (const token of tokens) {
      if (clients.has(token)) continue;
      try {
        clients.set(token, await connect(token));
      } catch (error) {
        // One bad token must not keep the others offline; the next pass retries.
        logger.warn('Discord gateway login failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async function connect(token: string): Promise<Client> {
    // One intent, and deliberately. `GuildMembers` is privileged just as
    // `MessageContent` is, and login fails outright unless it is enabled in the
    // Developer Portal — which would stop every click reaching this handler,
    // with nothing in Discord to say why. The roles a click needs arrive in the
    // interaction payload. See `REQUIRED_INTENTS`.
    const next = new Client({ intents: REQUIRED_INTENTS });

    next.on(Events.InteractionCreate, (interaction) => {
      void route(interaction).catch((error: unknown) => {
        logger.error('Failed to handle a Discord interaction', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    next.on(Events.Error, (error) => {
      // Logged, never rethrown: a Gateway hiccup must not take the worker down
      // with it, and discord.js reconnects on its own.
      logger.warn('Discord gateway error', { error: error.message });
    });

    try {
      await next.login(token);
    } catch (error) {
      await next.destroy().catch(() => undefined);
      throw error;
    }
    logger.info('Discord gateway connected', { user: next.user?.tag ?? 'unknown' });
    return next;
  }

  /** Applies a decision and says how it went, in Discord and in the log. */
  async function settle(
    target: DecisionSurface,
    input: DecisionInput,
    what: string,
  ): Promise<void> {
    const recorded = await applyDiscordDecision(target, deps.decide, input, (reason) => {
      logger.error('Discord decision was not recorded', {
        approvalId: input.approvalId,
        decision: input.decision,
        error: reason,
      });
    });
    if (recorded) {
      logger.info(what, {
        approvalId: input.approvalId,
        decision: input.decision,
        by: input.reviewer.name,
      });
    }
  }

  /**
   * A click, or the note that follows one.
   *
   * "Regenerate" and "Request changes" exist to send words back to the node
   * that made the thing, and a button carries none — so those two open a modal
   * and the decision is applied when it is submitted. Approve and Reject
   * resolve on the click itself, because neither needs a reason to be useful.
   */
  async function route(interaction: unknown): Promise<void> {
    const candidate = interaction as { isModalSubmit?: () => boolean };
    if (typeof candidate.isModalSubmit === 'function' && candidate.isModalSubmit()) {
      await handleModal(interaction);
      return;
    }
    await handleInteraction(interaction);
  }

  /** The note a reviewer typed, applied as the decision it belongs to. */
  async function handleModal(interaction: unknown): Promise<void> {
    const modal = interaction as {
      customId?: string;
      user?: { id: string; username: string };
      fields: { getTextInputValue: (id: string) => string };
      reply: (payload: unknown) => Promise<unknown>;
    } & DecisionSurface;

    const decoded = decodeCustomId(modal.customId ?? '');
    if (!decoded) return;

    const feedback = modal.fields.getTextInputValue(FEEDBACK_FIELD).trim();

    await settle(
      modal,
      {
        approvalId: decoded.approvalId,
        decision: decoded.decision,
        comment: feedback,
        reviewer: {
          id: modal.user?.id ?? 'unknown',
          name: modal.user?.username ?? 'unknown',
        },
      },
      'Discord approval decided with feedback',
    );
  }

  async function handleInteraction(interaction: unknown): Promise<void> {
    const button = interaction as {
      isButton?: () => boolean;
      showModal?: (modal: unknown) => Promise<unknown>;
      customId?: string;
      user?: { id: string; username: string };
      // Deliberately `unknown`: discord.js gives a `GuildMember` for a cached
      // guild and the raw interaction payload otherwise, and the two spell
      // roles differently. `reviewerRoleIds` reads both.
      member?: unknown;
      reply: (payload: unknown) => Promise<unknown>;
    } & DecisionSurface;
    if (typeof button.isButton !== 'function' || !button.isButton()) return;

    const decoded = decodeCustomId(button.customId ?? '');
    // Not one of ours — another bot's button in the same channel.
    if (!decoded) return;

    const row = await deps.prisma.approvalRequest.findUnique({
      where: { id: decoded.approvalId },
    });
    if (!row) {
      await button.reply({
        content: 'That review no longer exists.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // Checked before the compare-and-swap so an unauthorised click is told why
    // rather than silently doing nothing.
    if (row.decision !== 'PENDING') {
      await button.reply({
        content: `Already ${row.decision.toLowerCase().replace('_', ' ')}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const nodeRun = await deps.prisma.nodeRun.findUnique({ where: { id: row.nodeRunId } });
    const config = (nodeRun?.resolvedInput ?? {}) as Record<string, unknown>;

    const roleIds = reviewerRoleIds(button.member);
    const permitted = isAuthorised(
      { userId: button.user?.id ?? '', roleIds },
      {
        userIds: parseIdList(config['allowedUserIds'] as string | undefined),
        roleIds: parseIdList(config['allowedRoleIds'] as string | undefined),
      },
    );

    if (!permitted) {
      await button.reply({
        content: 'You are not on the list of reviewers for this approval.',
        flags: MessageFlags.Ephemeral,
      });
      logger.warn('Refused an unauthorised Discord approval', {
        approvalId: decoded.approvalId,
        userId: button.user?.id,
      });
      return;
    }

    // The two decisions that exist to carry an instruction ask for one. A
    // regeneration with no note is a rejection that spends GPU quota, and a
    // downstream node bound to `feedback` would receive an empty string.
    if (decisionNeedsFeedback(decoded.decision) && button.showModal) {
      const { label } = DECISION_PRESENTATION[decoded.decision];
      await button.showModal(
        new ModalBuilder()
          .setCustomId(encodeCustomId(decoded.approvalId, decoded.decision))
          .setTitle(label)
          .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(
              new TextInputBuilder()
                .setCustomId(FEEDBACK_FIELD)
                .setLabel('What should change?')
                .setPlaceholder('Slow the camera and warm the lighting.')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true)
                .setMaxLength(2000),
            ),
          ),
      );
      return;
    }

    await settle(
      button,
      {
        approvalId: decoded.approvalId,
        decision: decoded.decision,
        comment: '',
        reviewer: {
          id: button.user?.id ?? 'unknown',
          name: button.user?.username ?? 'unknown',
        },
      },
      'Discord approval decided',
    );
  }

  async function stop(): Promise<void> {
    const open = [...clients.values()];
    clients.clear();
    await Promise.all(open.map((client) => client.destroy().catch(() => undefined)));
  }

  return { start, stop };
}

export { DECISION_PRESENTATION };
