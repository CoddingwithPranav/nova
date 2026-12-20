import { z } from 'zod';
import {
  credential,
  defineTool,
  ToolPermanentError,
  ui,
  type ToolContext,
  type ToolDefinition,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  emailProvider,
  looksLikeAddress,
  parseAddressList,
  type EmailProvider,
} from '@homelab/email-providers';
import { parseFileReferences, resolveAttachments } from './attachments.js';
import { renderEmailHtml } from './html-body.js';

/**
 * Both email nodes, from one definition.
 *
 * SMTP and Maileroo are separate nodes on the canvas — an operator picks one
 * deliberately, and they are different things to configure and to debug — but
 * everything about *composing and sending* a message is identical. Building
 * both from one factory is what keeps them from drifting: a fix to recipient
 * parsing or attachment handling lands in both at once.
 */

export function defineEmailNode(options: {
  id: string;
  name: string;
  description: string;
  providerId: string;
  credentialType: string;
  icon: string;
  /** Brand mark id, or omitted where the transport has no vendor. */
  brand?: string;
}): ToolDefinition {
  const inputSchema = z.object({
    apiKey: credential(options.credentialType, { label: options.name }),

    to: ui(
      z.string().min(1).max(2000).describe('Recipients, comma separated'),
      { control: 'text', placeholder: 'someone@example.com, Another <b@example.com>' },
    ),
    cc: z.string().max(2000).default('').describe('Copy, comma separated'),
    bcc: z.string().max(2000).default('').describe('Blind copy, comma separated'),
    replyTo: z.string().max(200).default('').describe('Reply-To address'),
    from: z
      .string()
      .max(200)
      .default('')
      .describe('From address. Defaults to the one on the credential.'),

    subject: z.string().min(1).max(500).describe('Subject line'),

    bodyType: ui(
      z
        .enum(['text', 'html'])
        .default('text')
        .describe('How the body is written. Text may be markdown; it is sent as formatted HTML with a plain-text copy.'),
      { control: 'select' },
    ),
    body: ui(z.string().max(500_000).default('').describe('The message body'), {
      control: 'textarea',
    }),

    /**
     * Bound *or* chosen. Usually this is wired to an upstream node's `file`
     * output — a rendered PDF, a screenshot, a generated clip — but attaching
     * something already in the library, or uploading one, is an ordinary thing
     * to want and used to mean typing JSON into a code box.
     *
     * The schema stays `unknown` even though the control writes an array.
     * `parseFileReferences` accepts a bare id, one reference object, or an
     * array of either, and every graph saved before this control existed binds
     * a single `file` output straight in. Narrowing the schema to an array
     * would refuse all of those at submit for no gain — the control produces
     * the right shape either way.
     */
    attachments: ui(
      z
        .unknown()
        .optional()
        .describe('Files to attach — chosen here, uploaded, or bound from an upstream node'),
      { control: 'file-list' },
    ),
  });

  const outputSchema = z.object({
    messageId: z.string(),
    accepted: z.array(z.string()),
    rejected: z.array(z.string()),
    provider: z.string(),
  });

  return defineTool({
    id: options.id,
    name: options.name,
    version: '1.0.0',
    description: options.description,
    category: 'communication',
    inputSchema,
    outputSchema,

    timeoutMs: 180_000,
    // Retried, but only for failures the provider called transient — and never
    // once `execute` has begun, because `idempotent: false` stops the worker
    // re-running something that may already have sent.
    retry: { attempts: 3, backoffMs: 5000 },
    idempotent: false,
    node: { icon: options.icon, brand: options.brand },

    async healthCheck() {
      return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
    },

    async execute(input, ctx: ToolContext) {
      const provider = emailProvider(options.providerId);
      if (!provider) {
        throw new ToolPermanentError(`No email provider "${options.providerId}" is registered`);
      }

      const credentials = await ctx.credentials.get(input.apiKey, options.credentialType);

      const to = parseAddressList(input.to);
      const cc = parseAddressList(input.cc);
      const bcc = parseAddressList(input.bcc);
      assertAddressesValid([...to, ...cc, ...bcc]);
      if (to.length === 0) {
        throw new ToolPermanentError('There are no recipients', undefined, {
          remediation: 'Set at least one address in "To".',
        });
      }

      if (!input.body.trim()) {
        throw new ToolPermanentError('The message body is empty', undefined, {
          remediation: 'Type a body, or bind it to an upstream node that produces text.',
        });
      }

      const references = parseFileReferences(input.attachments);
      const attachments = await resolveAttachments(references, provider, ctx);

      ctx.logger.info('Sending email', {
        provider: provider.id,
        recipients: to.length + cc.length + bcc.length,
        attachments: attachments.length,
        // The subject is the operator's own text and is what makes a log line
        // useful. The body is not logged: it is frequently the whole point of
        // the message and frequently personal.
        subject: input.subject,
      });

      const result = await provider.send(
        {
          ...(input.from.trim() ? { from: parseAddressList(input.from)[0] } : {}),
          to,
          ...(cc.length ? { cc } : {}),
          ...(bcc.length ? { bcc } : {}),
          ...(input.replyTo.trim() ? { replyTo: parseAddressList(input.replyTo)[0] } : {}),
          subject: input.subject,
          // Always HTML. A text body is markdown more often than not — Nova
          // writes it — and a text/plain part showed the asterisks.
          ...(input.bodyType === 'html'
            ? { html: input.body }
            : { html: renderEmailHtml(input.body, input.subject), text: input.body }),
          ...(attachments.length ? { attachments } : {}),
        },
        { http: ctx.http, credentials, signal: ctx.signal },
      );

      if (result.rejected.length > 0) {
        ctx.logger.warn('Some recipients were rejected', { rejected: result.rejected });
      }

      return toolResult(
        {
          messageId: result.messageId,
          accepted: result.accepted,
          rejected: result.rejected,
          provider: result.provider,
        },
        {
          metadata: { provider: provider.label, ...result.detail },
          metrics: {
            recipients: to.length + cc.length + bcc.length,
            attachments: attachments.length,
            attachmentBytes: attachments.reduce((total, one) => total + (one.size ?? 0), 0),
          },
        },
      );
    },
  }) as ToolDefinition;
}

/**
 * Rejects addresses before anything is sent.
 *
 * Catching a typo here means the whole message fails cleanly, rather than
 * partially sending and leaving the operator to work out which recipients got
 * it — which the providers report inconsistently.
 */
function assertAddressesValid(addresses: Array<{ address: string }>): void {
  const bad = addresses.map((entry) => entry.address).filter((entry) => !looksLikeAddress(entry));
  if (bad.length > 0) {
    throw new ToolPermanentError(`Not a valid email address: ${bad.join(', ')}`, undefined, {
      remediation: 'Addresses are comma separated, as "a@b.com" or "Name <a@b.com>".',
    });
  }
}

export type { EmailProvider };
