import type { Readable } from 'node:stream';
import type { HttpClient } from '@homelab/tool-sdk';

/**
 * The email contract every provider satisfies.
 *
 * Two very different transports sit behind it — SMTP over a socket, and an
 * HTTP API — which is the point: a workflow that sends through a personal
 * mailbox today and a transactional service tomorrow does not change.
 */

export interface EmailAddress {
  address: string;
  name?: string | undefined;
}

export interface EmailAttachment {
  filename: string;
  contentType: string;
  /**
   * A stream wherever the provider can take one.
   *
   * Attachments come out of object storage, and a 20 MB PDF read into a Buffer
   * to be base64-encoded costs roughly 27 MB of heap before it is sent. SMTP
   * can stream; an HTTP API that wants base64 in a JSON body cannot, which is
   * why `maxAttachmentBytes` exists below.
   */
  content: Readable | Buffer;
  /** Bytes, when known. Used to enforce a provider's own ceiling. */
  size?: number | undefined;
}

export interface EmailMessage {
  from?: EmailAddress | undefined;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  replyTo?: EmailAddress | undefined;
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  attachments?: EmailAttachment[];
  headers?: Record<string, string>;
}

export interface SendResult {
  messageId: string;
  provider: string;
  /** Recipients the provider confirmed it would attempt. */
  accepted: string[];
  rejected: string[];
  detail: Record<string, unknown>;
}

export interface EmailProvider {
  /** Matches the credential type a node asks for. */
  readonly id: string;
  readonly label: string;
  /**
   * Whether attachments must be buffered whole before sending.
   *
   * True for an HTTP API that base64-encodes into a JSON body. The node uses
   * this to decide whether to stream from storage or to refuse an attachment
   * that is too large to hold.
   */
  readonly buffersAttachments: boolean;
  /** Per-message attachment ceiling, in bytes. */
  readonly maxAttachmentBytes: number;

  send(
    message: EmailMessage,
    context: { http: HttpClient; credentials: Record<string, string>; signal?: AbortSignal },
  ): Promise<SendResult>;
}

/**
 * Parses `Name <a@b.test>` or a bare address, from a comma-separated list.
 *
 * Hand-rolled rather than pulling a parser: the node accepts a text field an
 * operator types, and the two forms above are what people actually write. A
 * full RFC 5322 parser would accept group syntax and quoted local parts that
 * no one enters into a workflow node by hand.
 */
export function parseAddressList(raw: string): EmailAddress[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const angled = /^(.*?)\s*<([^>]+)>$/.exec(entry);
      if (angled) {
        const name = angled[1]!.trim().replace(/^["']|["']$/g, '');
        return name ? { address: angled[2]!.trim(), name } : { address: angled[2]!.trim() };
      }
      return { address: entry };
    });
}

/**
 * Whether an address is plausibly deliverable.
 *
 * Deliberately loose. Strict validation of email addresses is famously wrong
 * more often than it is right, and the authority on deliverability is the
 * receiving server. This catches the mistakes worth catching — no `@`, spaces,
 * a missing domain — and leaves the rest to the provider, which will say.
 */
export function looksLikeAddress(address: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address);
}

export function formatAddress(address: EmailAddress): string {
  return address.name ? `${address.name} <${address.address}>` : address.address;
}
