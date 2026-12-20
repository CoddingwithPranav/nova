import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import type { EmailAddress, EmailMessage, EmailProvider, SendResult } from './provider.js';

/**
 * Maileroo, over its HTTP API.
 *
 * A separate node from SMTP rather than a mode of it: they are different
 * things to configure, different things to debug, and an operator picks one
 * deliberately. Both sit behind `EmailProvider`, so a workflow can be switched
 * from one to the other by changing which node it uses.
 */

const ENDPOINT = 'https://smtp.maileroo.com/api/v2/emails';

/**
 * Attachments are base64 inside a JSON body, so the whole message is held in
 * memory before it is sent — and base64 inflates by a third. This ceiling is
 * deliberately well under SMTP's: the node refuses a larger attachment rather
 * than trying and running the worker out of heap.
 */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

interface MailerooResponse {
  success?: boolean;
  message?: string;
  data?: { reference_id?: string };
}

export const mailerooProvider: EmailProvider = {
  id: 'maileroo',
  label: 'Maileroo',
  buffersAttachments: true,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,

  async send(message: EmailMessage, { http, credentials, signal }): Promise<SendResult> {
    const from = message.from ?? { address: credentials['from'] ?? '' };

    const attachments = (message.attachments ?? []).map((attachment) => {
      if (!Buffer.isBuffer(attachment.content)) {
        // The node buffers first for a provider that declares
        // `buffersAttachments`, so reaching here is a wiring mistake rather
        // than a runtime condition.
        throw new ToolPermanentError(
          `Attachment "${attachment.filename}" was not buffered for an API provider`,
        );
      }
      return {
        file_name: attachment.filename,
        content_type: attachment.contentType,
        content: attachment.content.toString('base64'),
      };
    });

    const response = await http.request(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': credentials['apiKey'] ?? '',
      },
      body: JSON.stringify({
        from: toAddress(from),
        to: message.to.map(toAddress),
        ...(message.cc?.length ? { cc: message.cc.map(toAddress) } : {}),
        ...(message.bcc?.length ? { bcc: message.bcc.map(toAddress) } : {}),
        ...(message.replyTo ? { reply_to: toAddress(message.replyTo) } : {}),
        subject: message.subject,
        ...(message.html ? { html: message.html } : {}),
        ...(message.text ? { plain: message.text } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(message.headers ? { headers: message.headers } : {}),
      }),
      ...(signal ? { signal } : {}),
      timeoutMs: 60_000,
    });

    const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');

    if (response.status === 401 || response.status === 403) {
      throw new ToolPermanentError('Maileroo rejected the API key', undefined, {
        remediation: 'Check the Maileroo credential in Settings → Integrations.',
      });
    }
    if (response.status === 429) {
      throw new ToolTransientError('Maileroo is rate limiting this key');
    }
    if (response.status >= 500) {
      throw new ToolTransientError(`Maileroo answered ${response.status}`);
    }

    let payload: MailerooResponse;
    try {
      payload = JSON.parse(raw) as MailerooResponse;
    } catch {
      throw new ToolTransientError('Maileroo returned a body that was not JSON');
    }

    if (response.status !== 200 || payload.success === false) {
      const detail = payload.message ?? `Maileroo answered ${response.status}`;
      throw new ToolPermanentError(detail, undefined, {
        remediation: /domain|sender|from/i.test(detail)
          ? 'The From address must be on a domain verified in your Maileroo dashboard.'
          : 'Check the message fields on this node.',
      });
    }

    const recipients = [
      ...message.to,
      ...(message.cc ?? []),
      ...(message.bcc ?? []),
    ].map((entry) => entry.address);

    return {
      messageId: payload.data?.reference_id ?? '',
      provider: 'maileroo',
      // The API accepts the whole message or none of it, so every recipient
      // is accepted together. Reporting per-recipient results would be
      // inventing detail the provider did not give.
      accepted: recipients,
      rejected: [],
      detail: { referenceId: payload.data?.reference_id, durationMs: response.durationMs },
    };
  },
};

function toAddress(address: EmailAddress): { address: string; display_name?: string } {
  return address.name ? { address: address.address, display_name: address.name } : { address: address.address };
}
