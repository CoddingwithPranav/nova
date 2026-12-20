import type { StorageAdapter } from '@homelab/tool-sdk';

/**
 * Which store holds a given artifact's bytes.
 *
 * Until there was an archive tier the answer was "the one store", and six
 * services each built their own adapter from the one config and addressed it
 * by `storageKey` alone. A second backend breaks that silently: an archived
 * row's bytes are looked up in the hot store and the Files page 404s with
 * nothing to say why. So the row's `backend` and `bucket` — columns that have
 * existed all along for exactly this — now pick the adapter, and this is the
 * one place that mapping lives.
 *
 * New writes always go to the hot tier. Only the archive sweeper ever writes
 * anywhere else, and it does so by copying, verifying, then re-pointing the
 * row — never by writing there first.
 */

export interface StorageTier {
  backend: string;
  bucket: string;
  adapter: StorageAdapter;
}

/** The row fields that name a tier. */
export interface TierRef {
  backend: string;
  bucket: string;
}

/** `/` can appear in neither a provider name nor an S3 bucket name, so it cannot collide. */
export function tierKeyOf(backend: string, bucket: string): string {
  return `${backend}/${bucket}`;
}

export class StorageResolver {
  private readonly tiers = new Map<string, StorageTier>();

  constructor(private readonly hotTierDef: StorageTier) {
    this.tiers.set(tierKeyOf(hotTierDef.backend, hotTierDef.bucket), hotTierDef);
  }

  /** Adds an archive tier. Registering the hot tier's own key again is a no-op. */
  register(tier: StorageTier): void {
    this.tiers.set(tierKeyOf(tier.backend, tier.bucket), tier);
  }

  /** Where every new artifact is written. */
  hot(): StorageAdapter {
    return this.hotTierDef.adapter;
  }

  hotTier(): TierRef {
    return { backend: this.hotTierDef.backend, bucket: this.hotTierDef.bucket };
  }

  isHot(row: TierRef): boolean {
    return this.normalise(row) === tierKeyOf(this.hotTierDef.backend, this.hotTierDef.bucket);
  }

  /**
   * The adapter holding this row's bytes. Throws for a tier nothing registered:
   * a guess would read the wrong store and fail somewhere far from the cause.
   */
  forRow(row: TierRef): StorageAdapter {
    const key = this.normalise(row);
    const tier = this.tiers.get(key);
    if (!tier) {
      throw new Error(
        `No adapter for storage tier "${row.backend}" / "${row.bucket}". ` +
          'The row names a backend this process was not configured with.',
      );
    }
    return tier.adapter;
  }

  /** Every tier that is not the hot one — where the sweeper may archive to. */
  archives(): StorageTier[] {
    const hotKey = tierKeyOf(this.hotTierDef.backend, this.hotTierDef.bucket);
    return [...this.tiers.entries()].filter(([key]) => key !== hotKey).map(([, tier]) => tier);
  }

  /**
   * Rows written before `backend` was recorded carry ''. They were all
   * written to whatever the one store was, which is the hot tier.
   */
  private normalise(row: TierRef): string {
    if (row.backend === '' && row.bucket === '') return tierKeyOf(this.hotTierDef.backend, this.hotTierDef.bucket);
    return tierKeyOf(row.backend, row.bucket);
  }
}
