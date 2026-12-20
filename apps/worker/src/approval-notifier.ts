import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createReadStream } from 'node:fs';
import { execa } from 'execa';
import type { PrismaClient } from '@homelab/db';
import type { CredentialVault } from '@homelab/credentials';
import type { HttpClient, StorageAdapter } from '@homelab/tool-sdk';
import { buildArgs } from '@homelab/tool-media';
import { ffmpegPath } from '@homelab/tool-media';
import {
  createDiscordProvider,
  parseIdList,
  type ApprovalFile,
  type HumanApprovalProvider,
} from '@homelab/approval-providers';
import { KIT_PLATFORM_LABELS, kitEntryText, normaliseUploadKit } from '@homelab/shared';
import { createLogger } from './logger.js';
import { mintShareLink } from './share-link.js';

/**
 * Putting an approval in front of a person.
 *
 * Separate from the orchestrator on purpose: the orchestrator parks the node
 * and writes the row, which is the part that must be correct and transactional.
 * *Delivering* the question is a side effect that can fail — a channel deleted,
 * a token rotated, Discord down — and it must never fail the run, because the
 * dashboard fallback still resolves the approval and everything upstream of
 * the gate has already been paid for.
 */

export interface ApprovalNotifier {
  notify(approvalId: string): Promise<void>;
  withdraw(approvalId: string): Promise<void>;
}

export interface NotifierDeps {
  prisma: PrismaClient;
  vault: CredentialVault | null;
  storage: StorageAdapter;
  http: HttpClient;
  provider?: HumanApprovalProvider;
}

/** How much of an oversized video a reviewer needs to judge it. */
const PREVIEW_SECONDS = 30;

export function createApprovalNotifier(deps: NotifierDeps): ApprovalNotifier {
  const logger = createLogger('approvals');
  const discord = deps.provider ?? createDiscordProvider();

  async function notify(approvalId: string): Promise<void> {
    const row = await deps.prisma.approvalRequest.findUnique({ where: { id: approvalId } });
    if (!row || row.decision !== 'PENDING') return;

    const nodeRun = await deps.prisma.nodeRun.findUnique({ where: { id: row.nodeRunId } });
    const config = (nodeRun?.resolvedInput ?? {}) as Record<string, unknown>;

    // The dashboard and the phone have nothing to send: the row *is* the
    // notification — the phone's Review tab polls it while the app is open —
    // which is what makes it the fallback that always works.
    if (config['provider'] !== 'discord') return;

    if (!deps.vault) {
      logger.warn('A Discord approval was requested but this worker has no credential vault', {
        approvalId,
      });
      return;
    }

    const credentialId = String(config['credentialId'] ?? '');
    if (!credentialId) {
      logger.warn('A Discord approval has no bot credential; it waits in the dashboard instead', {
        approvalId,
      });
      return;
    }

    const secrets = await deps.vault.resolve(credentialId, 'discord');
    // A kit's pictures are what will be posted, so they travel with the
    // message; its words replace the raw context, one block per platform.
    const kit = normaliseUploadKit(row.kit);
    const kitFiles = kit.flatMap((entry) => entry.files ?? []);
    const configured = Array.isArray(config['files']) ? (config['files'] as unknown[]) : [];
    const files = await openFiles([...configured, ...kitFiles].slice(0, 10), row.expiresAt);
    const context = kit.length > 0 ? kit.map((entry) => `**${KIT_PLATFORM_LABELS[entry.platform]}**\n${kitEntryText(entry)}`).join('\n\n') : row.context;

    try {
      const placement = await discord.createApproval(
        {
          approvalId: row.id,
          workflowRunId: row.workflowRunId,
          workflowId: '',
          nodeId: row.nodeId,
          title: row.title,
          instructions: row.instructions,
          context,
          files,
          expiresAt: row.expiresAt,
          allowedUserIds: parseIdList(config['allowedUserIds'] as string | undefined),
          allowedRoleIds: parseIdList(config['allowedRoleIds'] as string | undefined),
          ...(config['channelId'] ? { channelId: String(config['channelId']) } : {}),
        },
        { http: deps.http, credentials: { ...secrets } },
      );

      await deps.prisma.approvalRequest.update({
        where: { id: row.id },
        data: {
          provider: 'discord',
          channelId: placement.channelId,
          messageId: placement.messageId,
        },
      });
      logger.info('Posted an approval to Discord', { approvalId, channel: placement.channelId });
    } catch (error) {
      // Never rethrown. The gate is still open in the dashboard, and failing
      // the run here would discard everything generated upstream of it because
      // a chat message could not be sent.
      logger.error('Could not post the approval to Discord; it waits in the dashboard', {
        approvalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function withdraw(approvalId: string): Promise<void> {
    const row = await deps.prisma.approvalRequest.findUnique({ where: { id: approvalId } });
    if (!row || row.provider !== 'discord' || !deps.vault) return;

    const nodeRun = await deps.prisma.nodeRun.findUnique({ where: { id: row.nodeRunId } });
    const config = (nodeRun?.resolvedInput ?? {}) as Record<string, unknown>;
    const credentialId = String(config['credentialId'] ?? '');
    if (!credentialId) return;

    try {
      const secrets = await deps.vault.resolve(credentialId, 'discord');
      await discord.cancelApproval(
        { channelId: row.channelId, messageId: row.messageId },
        { http: deps.http, credentials: { ...secrets } },
      );
    } catch {
      // Best effort by contract: the row is already terminal.
    }
  }

  /**
   * Turns the node's bound file references into things a provider can send.
   *
   * Streams, never buffers — a review often attaches a video, and holding tens
   * of megabytes in memory for a message that may not be sent is the mistake
   * the artifact pipeline avoids everywhere else.
   */
  async function openFiles(raw: unknown, expiresAt: Date | null): Promise<ApprovalFile[]> {
    if (!Array.isArray(raw)) return [];

    const files: ApprovalFile[] = [];
    for (const entry of raw) {
      const artifactId = artifactIdOf(entry);
      if (!artifactId) continue;

      const artifact = await deps.prisma.artifact.findUnique({ where: { id: artifactId } });
      if (!artifact || artifact.status !== 'READY') continue;

      const bytes = Number(artifact.bytes);
      // Valid until the approval itself expires — not the fifteen minutes a
      // tool's share gets — because a reviewer opens the card whenever they
      // are next at their phone, and a link that died before then is a card
      // that cannot be reviewed from it. An approval with no deadline gets a
      // day, which is the longest anything else here lives without one.
      const signed = mintShareLink(artifact.id, expiresAt ?? Date.now() + 24 * 60 * 60_000);
      // `view=1` asks the route to serve inline, so the phone plays it.
      const url = signed ? `${signed}&view=1` : null;
      files.push({
        artifactId: artifact.id,
        filename: artifact.filename,
        mimeType: artifact.mimeType,
        bytes,
        ...(url ? { url } : {}),
        open: () => deps.storage.read(artifact.storageKey),
        ...(artifact.mimeType.startsWith('video/') || artifact.mimeType.startsWith('audio/')
          ? { preview: () => buildPreview(artifact.storageKey, artifact.filename) }
          : {}),
      });
    }
    return files;
  }

  /**
   * A short, downscaled stand-in for a file Discord will not carry.
   *
   * This is the *normal* path for the pipeline this was built for: a
   * 20-minute lofi MP4 is 60–100 MB against a 10 MB limit. A reviewer judging
   * a loop and its audio levels needs thirty seconds of it, not all of it —
   * and a preview that arrives beats a workflow that fails.
   *
   * `-ss` before `-i` so the seek is a jump rather than a decode of everything
   * it is about to discard, which is the same rule `args.ts` documents.
   */
  async function buildPreview(
    storageKey: string,
    filename: string,
  ): Promise<{ filename: string; stream: NodeJS.ReadableStream } | null> {
    const workspace = await mkdtemp(join(tmpdir(), 'homelab-approval-'));
    try {
      const source = join(workspace, 'source');
      await pipeline(await deps.storage.read(storageKey), createWriteStream(source));

      const output = join(workspace, `preview-${filename.replace(/[^\w.-]/g, '_')}`);
      const args = buildArgs({
        operation: 'trim',
        inputs: [source],
        output,
        options: { startSeconds: 0, endSeconds: PREVIEW_SECONDS, crf: 32 },
      });

      await execa(await ffmpegPath(), args, { timeout: 120_000 });
      const produced = await stat(output).catch(() => null);
      if (!produced || produced.size === 0) return null;

      // The temp directory outlives this function by design: the stream is
      // read after it returns. It is removed when the stream closes.
      const stream = createReadStream(output);
      stream.once('close', () => void rm(workspace, { recursive: true, force: true }));
      return { filename: `preview-${filename}`, stream };
    } catch (error) {
      await rm(workspace, { recursive: true, force: true });
      logger.warn('Could not build a preview for an oversized attachment', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  return { notify, withdraw };
}

/** A bare id, `{ id }`, or `{ artifactId }` — the repo's loose file reference. */
function artifactIdOf(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (typeof value !== 'object' || value === null) return null;

  const record = value as Record<string, unknown>;
  for (const key of ['artifactId', 'id']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}
