import { describe, expect, it } from 'vitest';
import type { StorageAdapter } from '@homelab/tool-sdk';
import { StorageResolver, tierKeyOf } from './resolver.js';

const fake = (name: string) => ({ name }) as unknown as StorageAdapter;

describe('tierKeyOf', () => {
  it('is backend and bucket, so two buckets on one provider are two tiers', () => {
    expect(tierKeyOf('s3', 'hot')).not.toBe(tierKeyOf('s3', 'cold'));
    expect(tierKeyOf('s3', 'hot')).not.toBe(tierKeyOf('local', 'hot'));
    expect(tierKeyOf('s3', 'hot')).toBe(tierKeyOf('s3', 'hot'));
  });
});

describe('StorageResolver', () => {
  const hot = fake('hot');
  const drive = fake('drive');
  const resolver = new StorageResolver({ backend: 's3', bucket: 'lab', adapter: hot });
  resolver.register({ backend: 'google-drive', bucket: 'folder-1', adapter: drive });

  it('hands every new write to the hot tier', () => {
    expect(resolver.hot()).toBe(hot);
    expect(resolver.hotTier()).toEqual({ backend: 's3', bucket: 'lab' });
  });

  it('reads a row from the tier its backend and bucket name', () => {
    expect(resolver.forRow({ backend: 's3', bucket: 'lab' })).toBe(hot);
    expect(resolver.forRow({ backend: 'google-drive', bucket: 'folder-1' })).toBe(drive);
  });

  it('refuses a row from a tier it does not know rather than guessing', () => {
    // A guess would read the hot store for an archived file and 404 on the
    // Files page with nothing to say why. Loud is better.
    expect(() => resolver.forRow({ backend: 'google-drive', bucket: 'other' })).toThrow(/google-drive.*other/);
    expect(() => resolver.forRow({ backend: 'b2', bucket: '' })).toThrow(/no adapter/i);
  });

  it('knows whether a row is on the hot tier', () => {
    expect(resolver.isHot({ backend: 's3', bucket: 'lab' })).toBe(true);
    expect(resolver.isHot({ backend: 'google-drive', bucket: 'folder-1' })).toBe(false);
  });

  it('lists the archive tiers, for the sweeper to choose from', () => {
    expect(resolver.archives()).toEqual([{ backend: 'google-drive', bucket: 'folder-1', adapter: drive }]);
  });

  it('treats the legacy empty backend as hot — rows written before the column had a value', () => {
    // Older rows carry '' for backend and bucket; they were all written to
    // whatever the one store was, which is the hot tier.
    expect(resolver.forRow({ backend: '', bucket: '' })).toBe(hot);
  });
});
