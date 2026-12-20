import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import type { EmailAttachment, EmailProvider } from '@homelab/email-providers';

/**
 * Turning file references into attachments.
 *
 * Shared by both email nodes, because "fetch these artifacts and decide whether
 * to stream or buffer them" is the same problem whichever transport sends them.
 */

/** What an upstream node puts in its output for a file it produced. */
export interface FileReference {
  artifactId: string;
  filename?: string;
  mimeType?: string;
}

/**
 * Accepts the several shapes an operator might wire in.
 *
 * A binding can point at a whole file reference object, at a bare id string, or
 * at an array of either — and refusing the ones that are obviously meant would
 * make the node feel broken rather than strict.
 */
export function parseFileReferences(value: unknown): FileReference[] {
  if (!value) return [];
  const entries = Array.isArray(value) ? value : [value];

  return entries.flatMap((entry): FileReference[] => {
    if (typeof entry === 'string') {
      return entry.trim() ? [{ artifactId: entry.trim() }] : [];
    }
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const id = record['artifactId'] ?? record['id'];
      if (typeof id === 'string' && id) {
        return [
          {
            artifactId: id,
            ...(typeof record['filename'] === 'string' ? { filename: record['filename'] } : {}),
            ...(typeof record['mimeType'] === 'string' ? { mimeType: record['mimeType'] } : {}),
          },
        ];
      }
    }
    return [];
  });
}

/**
 * Opens each referenced artifact as an attachment.
 *
 * A provider that streams gets the stream — the bytes go from the bucket to the
 * socket and are never held. One that must base64-encode into a JSON body gets
 * a Buffer, and is held to a much lower size ceiling because that content is
 * resident in memory, inflated by a third, for the length of the request.
 */
export async function resolveAttachments(
  references: FileReference[],
  provider: EmailProvider,
  ctx: ToolContext,
): Promise<EmailAttachment[]> {
  const attachments: EmailAttachment[] = [];
  let total = 0;

  for (const reference of references) {
    const artifact = await ctx.readArtifact(reference.artifactId);
    total += artifact.bytes;

    if (artifact.bytes > provider.maxAttachmentBytes) {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `"${artifact.filename}" is ${formatBytes(artifact.bytes)}, over the ${formatBytes(provider.maxAttachmentBytes)} limit for ${provider.label}`,
        undefined,
        {
          remediation: provider.buffersAttachments
            ? 'Send it through the SMTP node, which streams and allows larger files, or link to it instead.'
            : 'Attach a smaller file, or link to it instead.',
        },
      );
    }

    if (total > provider.maxAttachmentBytes) {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `The attachments total ${formatBytes(total)}, over the ${formatBytes(provider.maxAttachmentBytes)} limit for ${provider.label}`,
        undefined,
        { remediation: 'Attach fewer files, or link to them instead.' },
      );
    }

    attachments.push({
      filename: reference.filename ?? artifact.filename,
      contentType: reference.mimeType ?? artifact.mimeType,
      content: provider.buffersAttachments ? await collect(artifact.stream) : artifact.stream,
      size: artifact.bytes,
    });
  }

  return attachments;
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
