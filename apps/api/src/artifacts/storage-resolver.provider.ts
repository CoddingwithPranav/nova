import type { Provider } from '@nestjs/common';
import {
  StorageResolver,
  backendNameOf,
  bucketNameOf,
  createStorageAdapter,
} from '@homelab/storage';
import { CONFIG, type AppConfig } from '../config.js';

/**
 * The one `StorageResolver` every artifact service shares.
 *
 * Built from configuration with the hot tier alone. An archive tier is not a
 * configuration: it is a *credential* — the operator's own Google Drive,
 * connected in Settings — so the archive service registers it into this same
 * instance at boot and whenever the credential changes, and nothing else has
 * to know the tier exists. Four services used to build four adapters from the
 * one config; now they hold this and ask it per row.
 */
export const STORAGE_RESOLVER = Symbol('STORAGE_RESOLVER');

export const storageResolverProvider: Provider = {
  provide: STORAGE_RESOLVER,
  inject: [CONFIG],
  useFactory: (config: AppConfig): StorageResolver =>
    new StorageResolver({
      backend: backendNameOf(config.storage),
      bucket: bucketNameOf(config.storage),
      adapter: createStorageAdapter(config.storage),
    }),
};
