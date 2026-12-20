import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { StorageResolver } from '@homelab/storage';
import { PrismaService } from '../prisma/prisma.service.js';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';

/**
 * Settles rows the two-phase write could not finish.
 *
 * An object store write cannot join a database transaction. The write path
 * makes that survivable rather than atomic — row PENDING, upload, promote to
 * READY — which leaves exactly two states a crash can strand, and this resolves
 * both by asking the store what is actually there:
 *
 *   PENDING  + object present  → the promotion was lost; promote it now
 *   PENDING  + object absent   → the upload failed; drop the row
 *   DELETING + object absent   → the delete got through; drop the row
 *   DELETING + object present  → the delete did not; retry it
 *
 * It deliberately does not sweep the bucket for objects that have no row. The
 * row is always written first, so an object without one cannot arise from this
 * path, and a full LIST on every tick is a real cost to catch a case that the
 * ordering already prevents. Orphans from outside the application are an
 * operator concern — see docs/storage.md.
 */
const SWEEP_INTERVAL_MS = 60_000;

/**
 * How long a row may sit unfinished before it is treated as stranded.
 *
 * It has to outlast the slowest legitimate upload, or the reconciler would
 * delete rows for artifacts still being written.
 */
const GRACE_MS = 15 * 60_000;

/** A stranded sweep should not turn into a long transaction. */
const BATCH = 100;

@Injectable()
export class ArtifactReconciler {
  private readonly logger = new Logger(ArtifactReconciler.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_RESOLVER) private readonly resolver: StorageResolver,
  ) {
  }

  @Interval(SWEEP_INTERVAL_MS)
  async tick(): Promise<void> {
    // Ticks are not allowed to overlap: a slow store would otherwise stack
    // sweeps that all reach the same rows.
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (cause) {
      this.logger.warn(`Artifact reconciliation failed: ${String(cause)}`);
    } finally {
      this.running = false;
    }
  }

  /** Exposed for tests and for a future operator-triggered route. */
  async sweep(now = new Date()): Promise<{ promoted: number; dropped: number; retried: number }> {
    const stranded = await this.prisma.client.artifact.findMany({
      where: {
        status: { in: ['PENDING', 'DELETING'] },
        createdAt: { lt: new Date(now.getTime() - GRACE_MS) },
      },
      take: BATCH,
      orderBy: { createdAt: 'asc' },
    });

    let promoted = 0;
    let dropped = 0;
    let retried = 0;

    for (const artifact of stranded) {
      const storage = this.resolver.forRow(artifact);
      const stored = await storage.stat(artifact.storageKey);

      if (artifact.status === 'PENDING') {
        if (stored) {
          await this.prisma.client.artifact.update({
            where: { id: artifact.id },
            data: {
              status: 'READY',
              bytes: BigInt(stored.bytes),
              ...(stored.checksum ? { checksum: stored.checksum } : {}),
            },
          });
          promoted += 1;
          this.logger.log(`Artifact ${artifact.id} had its bytes after all; promoted to READY`);
        } else {
          // No object and no prospect of one: the tool that would have written
          // it is long gone. The row describes a file that does not exist.
          await this.prisma.client.artifact.delete({ where: { id: artifact.id } });
          dropped += 1;
          this.logger.warn(`Artifact ${artifact.id} never received its bytes; row dropped`);
        }
        continue;
      }

      if (stored) {
        await storage.delete(artifact.storageKey);
        retried += 1;
      }
      await this.prisma.client.artifact.delete({ where: { id: artifact.id } });
      dropped += 1;
    }

    if (promoted || dropped || retried) {
      this.logger.log(
        `Artifact reconciliation: ${promoted} promoted, ${dropped} dropped, ${retried} re-deleted`,
      );
    }
    return { promoted, dropped, retried };
  }
}
