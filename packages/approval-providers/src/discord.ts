import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  type TextBasedChannel,
} from 'discord.js';
import { DEFAULT_UPLOAD_LIMIT, dispositionFor, type Disposition } from './attachments.js';
import { buildReviewMessage, describeOutcome } from './message.js';
import type {
  ApprovalPlacement,
  ApprovalRequestInput,
  HumanApprovalProvider,
  ProviderContext,
} from './provider.js';

/**
 * Discord, over the Gateway.
 *
 * **Outbound WebSocket, not an inbound webhook.** Discord's Interactions
 * endpoint would need a public HTTPS URL, and this lab has none — `API_URL` is
 * localhost — so it would need a tunnel whose address changes every restart.
 * The Gateway connects *out*, works behind NAT, and carries button clicks back
 * on the same socket. It is the same reasoning that ruled a tunnel out for
 * Kaggle.
 *
 * The connection is opened by the worker under its leader lock: Discord allows
 * one Gateway session per token, and the lock is already how the schedule
 * dispatcher stays single across several workers.
 */

const STYLES = {
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
  secondary: ButtonStyle.Secondary,
} as const;

/**
 * Only what a review needs, which is one intent.
 *
 * `Guilds` resolves the channel and populates the guild's role list. Nothing
 * else is required, and asking for more than this is not free: **`GuildMembers`
 * is privileged**, exactly as `MessageContent` is, and `login()` fails outright
 * with a disallowed-intents error unless someone has ticked "Server Members
 * Intent" in the Developer Portal. That failure takes down both this client and
 * the Gateway that listens for clicks — so the symptom is a Discord approval
 * that does nothing at all, with the cause in a portal setting nobody was told
 * to change.
 *
 * It was here for the role check that authorises a click, and it was never
 * needed for that: Discord includes the clicker's `member.roles` **in the
 * interaction payload itself**. Its own documentation says so, on a page called
 * "you might not need a privileged intent". The intent buys `GUILD_MEMBER_ADD`
 * and a member cache, neither of which a review uses.
 */
export const REQUIRED_INTENTS = [GatewayIntentBits.Guilds];

export interface DiscordOptions {
  /** Overrides the per-message limit for a boosted server. */
  uploadLimitBytes?: number;
}

export function createDiscordProvider(options: DiscordOptions = {}): HumanApprovalProvider {
  const limit = options.uploadLimitBytes ?? DEFAULT_UPLOAD_LIMIT;

  return {
    id: 'discord',
    label: 'Discord',

    async createApproval(
      request: ApprovalRequestInput,
      ctx: ProviderContext,
    ): Promise<ApprovalPlacement> {
      const client = await login(ctx.credentials['botToken'] ?? '');
      try {
        const channelId = request.channelId || (ctx.credentials['channelId'] ?? '');
        const channel = await resolveChannel(client, channelId);

        // Decide what can be sent *before* opening anything, so an oversized
        // file is never read into memory just to be discarded.
        const dispositions = new Map<string, Disposition>();
        for (const file of request.files) {
          dispositions.set(file.artifactId, dispositionFor(file, limit));
        }

        const attachments: AttachmentBuilder[] = [];
        for (const file of request.files) {
          const disposition = dispositions.get(file.artifactId);
          if (disposition?.kind === 'attach') {
            attachments.push(
              new AttachmentBuilder(await file.open(), { name: file.filename }),
            );
          } else if (disposition?.kind === 'preview' && file.preview) {
            const preview = await file.preview();
            if (preview) {
              attachments.push(
                new AttachmentBuilder(preview.stream, { name: preview.filename }),
              );
            }
          }
        }

        const message = buildReviewMessage(request, dispositions);
        const embed = new EmbedBuilder()
          .setTitle(message.title)
          .addFields(message.fields.map((field) => ({ ...field, inline: field.inline ?? false })));
        if (message.description) embed.setDescription(message.description);
        if (message.footnote) embed.setFooter({ text: message.footnote });

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          message.buttons.map((button) =>
            new ButtonBuilder()
              .setCustomId(button.customId)
              .setLabel(button.label)
              .setEmoji(button.emoji)
              .setStyle(STYLES[button.style]),
          ),
        );

        const sent = await channel.send({
          embeds: [embed],
          components: [row],
          files: attachments,
        });

        return { channelId: sent.channelId, messageId: sent.id };
      } finally {
        // A short-lived client per send. The long-lived connection that
        // *receives* clicks is the worker's, and opening a second one here
        // would be a second Gateway session on the same token.
        await client.destroy();
      }
    },

    async cancelApproval(placement, ctx): Promise<void> {
      await editMessage(placement, ctx, '🚫 **Withdrawn** — the run was cancelled.');
    },

    async announceDecision(placement, outcome, ctx): Promise<void> {
      await editMessage(placement, ctx, describeOutcome(outcome));
    },
  };
}

/**
 * Rewrites the message to show the outcome and drops the buttons.
 *
 * Best effort by contract. The row is already terminal by the time this runs,
 * so a deleted message or a revoked token must not turn a settled approval
 * into a failure — the decision is recorded either way.
 */
async function editMessage(
  placement: ApprovalPlacement,
  ctx: ProviderContext,
  line: string,
): Promise<void> {
  if (!placement.channelId || !placement.messageId) return;

  let client: Client | null = null;
  try {
    client = await login(ctx.credentials['botToken'] ?? '');
    const channel = await resolveChannel(client, placement.channelId);
    const message = await channel.messages.fetch(placement.messageId);

    const embed = EmbedBuilder.from(message.embeds[0] ?? new EmbedBuilder().toJSON());
    embed.addFields({ name: 'Outcome', value: line });

    // No components: a decided approval whose buttons still work is how the
    // same gate gets clicked a second time.
    await message.edit({ embeds: [embed], components: [] });
  } catch {
    // Swallowed deliberately — see above.
  } finally {
    await client?.destroy();
  }
}

async function login(token: string): Promise<Client> {
  if (!token) throw new Error('This Discord credential has no bot token');
  const client = new Client({ intents: REQUIRED_INTENTS });
  await client.login(token);
  return client;
}

type SendableChannel = TextBasedChannel & {
  send: (payload: unknown) => Promise<{ id: string; channelId: string }>;
  messages: { fetch: (id: string) => Promise<{ embeds: unknown[]; edit: (p: unknown) => unknown }> };
};

async function resolveChannel(client: Client, channelId: string): Promise<SendableChannel> {
  if (!channelId) throw new Error('No Discord channel configured for this review');

  const channel = await client.channels.fetch(channelId);
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    throw new Error(`Discord channel ${channelId} is not one this bot can post in`);
  }
  return channel as unknown as SendableChannel;
}
