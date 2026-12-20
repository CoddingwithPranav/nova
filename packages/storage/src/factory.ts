import type { StorageAdapter } from '@homelab/tool-sdk';
import { LocalDiskStorageAdapter } from './local.js';
import { S3StorageAdapter } from './s3.js';
import type { StorageConfig } from './config.js';

/**
 * The only place in the codebase that switches on the storage provider.
 *
 * Everything else — the artifacts service, the worker processor, every tool —
 * holds a `StorageAdapter` and cannot tell which one it got. That is what makes
 * "today MinIO, tomorrow something else" a change to `.env` rather than a change
 * to the application.
 */
export function createStorageAdapter(config: StorageConfig): StorageAdapter {
  switch (config.STORAGE_PROVIDER) {
    case 's3':
      return new S3StorageAdapter(config);
    case 'local':
      return new LocalDiskStorageAdapter(config.STORAGE_ROOT);
  }
}
