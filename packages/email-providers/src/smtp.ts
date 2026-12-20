import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import {
  formatAddress,
  type EmailMessage,
  type EmailProvider,
  type SendResult,
} from './provider.js';

/**
 * SMTP, through nodemailer.
 *
 * Any mailbox that speaks SMTP works: Gmail with an app password, Fastmail,
 * Proton Bridge, a company relay. That breadth is why it is the default — it
 * needs no OAuth consent screen, no redirect URI reachable by a browser, and
 * no token refresh, none of which a single-operator lab should have to run.
 *
 * nodemailer is imported lazily, inside `send`. It pulls in a sizeable
 * dependency tree, and a lab that never sends an email should not pay for it
 * at worker startup (spec §17).
 */

const SMTP_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const smtpProvider: EmailProvider = {
  id: 'smtp',
  label: 'Email (SMTP)',
  // SMTP streams attachments straight through, so a large file never has to be
  // held whole.
  buffersAttachments: false,
  maxAttachmentBytes: SMTP_MAX_ATTACHMENT_BYTES,

  async send(message: EmailMessage, { credentials }): Promise<SendResult> {
    const { createTransport } = await import('nodemailer');

    const port = Number(credentials['port'] ?? 465);
    const security = credentials['security'] ?? 'tls';

    const transport = createTransport({
      host: credentials['host'] ?? '',
      port,
      // Implicit TLS on 465; STARTTLS upgrades a plaintext connection on 587.
      // Getting this backwards produces a hang rather than an error, which is
      // why it is a stored setting rather than something inferred from the port.
      secure: security === 'tls',
      requireTLS: security === 'starttls',
      auth: { user: credentials['user'] ?? '', pass: credentials['password'] ?? '' },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 120_000,
    });

    const from = message.from ?? { address: credentials['from'] ?? '' };

    try {
      const sent = await transport.sendMail({
        from: formatAddress(from),
        to: message.to.map(formatAddress),
        ...(message.cc?.length ? { cc: message.cc.map(formatAddress) } : {}),
        ...(message.bcc?.length ? { bcc: message.bcc.map(formatAddress) } : {}),
        ...(message.replyTo ? { replyTo: formatAddress(message.replyTo) } : {}),
        subject: message.subject,
        ...(message.text ? { text: message.text } : {}),
        ...(message.html ? { html: message.html } : {}),
        ...(message.headers ? { headers: message.headers } : {}),
        ...(message.attachments?.length
          ? {
              // The stream goes to the socket. Nothing is collected here, which
              // is what lets an attachment be larger than the worker's heap.
              attachments: message.attachments.map((attachment) => ({
                filename: attachment.filename,
                contentType: attachment.contentType,
                content: attachment.content,
              })),
            }
          : {}),
      });

      return {
        messageId: sent.messageId,
        provider: 'smtp',
        accepted: (sent.accepted ?? []).map(String),
        rejected: (sent.rejected ?? []).map(String),
        detail: { response: sent.response, host: credentials['host'] ?? '' },
      };
    } catch (cause) {
      throw classify(cause);
    } finally {
      // The transport holds a pooled socket. Closing it keeps a worker that
      // sends once an hour from holding an idle connection all day.
      //
      // Nothing is thrown from here: a throw in `finally` replaces whatever
      // error was already propagating, so a cancellation check placed here
      // would mask the real reason a send failed.
      transport.close();
    }
  },
};

/**
 * SMTP's own error codes, mapped onto retryability.
 *
 * The 4xx/5xx split is the protocol's whole answer to "should I try again":
 * 4xx means the server is asking for a retry, 5xx means it is refusing
 * permanently. Getting this wrong means either a mailbox hammered by retries
 * of a message it will never accept, or a transient blip that loses a message.
 */
function classify(cause: unknown): Error {
  const error = cause as Error & { code?: string; responseCode?: number; response?: string };
  const message = error.response ?? error.message;

  if (error.code === 'EAUTH' || error.responseCode === 535) {
    return new ToolPermanentError(`The mail server rejected the credentials: ${message}`, cause, {
      remediation:
        'Check the SMTP credential in Settings → Integrations. Gmail needs an App Password, not the account password.',
    });
  }
  if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
    return new ToolPermanentError(`Could not reach the mail server: ${message}`, cause, {
      remediation: 'Check the host and port on the SMTP credential.',
    });
  }
  if (error.code === 'ETIMEDOUT' || error.code === 'ESOCKET') {
    return new ToolTransientError(`The mail server did not respond: ${message}`, cause);
  }
  if (error.responseCode && error.responseCode >= 500) {
    return new ToolPermanentError(`The mail server refused the message: ${message}`, cause);
  }
  if (error.responseCode && error.responseCode >= 400) {
    return new ToolTransientError(`The mail server asked to try again later: ${message}`, cause);
  }
  return new ToolTransientError(`Sending failed: ${message}`, cause);
}
