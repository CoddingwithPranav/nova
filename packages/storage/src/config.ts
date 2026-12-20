import { z } from 'zod';

/**
 * Storage configuration, in one place for every process that stores a file.
 *
 * The API validated `STORAGE_ROOT` through its config schema while the worker
 * read `process.env` directly and fell back to a cwd-relative `./storage` — so
 * the two could disagree about where artifacts live and neither would say so.
 * Both now compose this schema.
 *
 * The variables are named `S3_*`, not `MINIO_*`, on purpose. MinIO is one
 * implementation of the protocol; naming the protocol means moving to R2 or S3
 * changes the values and not the names, and no variable ends up lying about
 * which backend is actually running.
 */

export const STORAGE_PROVIDERS = ['local', 's3'] as const;
export type StorageProvider = (typeof STORAGE_PROVIDERS)[number];

/**
 * `z.coerce.boolean()` is wrong for environment variables: it is `Boolean(value)`,
 * and `Boolean('false')` is `true`. Every flag read from the environment has to
 * go through something that reads the word.
 */
const envBoolean = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value.trim() === '') return fallback;
      return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
    });

export const localStorageConfigSchema = z.object({
  STORAGE_PROVIDER: z.literal('local'),
  STORAGE_ROOT: z.string().min(1).default('./storage'),
});

export const s3StorageConfigSchema = z.object({
  STORAGE_PROVIDER: z.literal('s3'),
  /**
   * Omit for real AWS, where the SDK derives the endpoint from the region.
   *
   * The protocol is required explicitly: `z.url()` alone accepts `minio:9000`
   * (a URL whose scheme is `minio`), which the S3 client then fails to reach
   * with an error that looks nothing like the missing `http://` that caused it.
   */
  S3_ENDPOINT: z
    .url()
    .refine((value) => /^https?:\/\//.test(value), 'S3_ENDPOINT must start with http:// or https://')
    .optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  /** MinIO, Garage and SeaweedFS need path style; AWS and R2 do not. */
  S3_FORCE_PATH_STYLE: envBoolean(true),
});

export type LocalStorageConfig = z.infer<typeof localStorageConfigSchema>;
export type S3StorageConfig = z.infer<typeof s3StorageConfigSchema>;
export type StorageConfig = LocalStorageConfig | S3StorageConfig;

/**
 * Fails fast at boot rather than at the first artifact a job tries to save — a
 * lab that cannot store its outputs should not report itself healthy.
 *
 * The provider is read first and the matching schema applied, rather than using
 * a discriminated union, so a missing `S3_BUCKET` is reported as the one
 * missing variable instead of as "no union member matched".
 */
export function loadStorageConfig(env: NodeJS.ProcessEnv = process.env): StorageConfig {
  const provider = z
    .enum(STORAGE_PROVIDERS)
    .default('local')
    .safeParse(env.STORAGE_PROVIDER === '' ? undefined : env.STORAGE_PROVIDER);

  if (!provider.success) {
    throw new Error(
      `Invalid STORAGE_PROVIDER: ${env.STORAGE_PROVIDER}. Expected one of ${STORAGE_PROVIDERS.join(', ')}.`,
    );
  }

  const schema = provider.data === 's3' ? s3StorageConfigSchema : localStorageConfigSchema;
  const result = schema.safeParse({ ...env, STORAGE_PROVIDER: provider.data });
  if (!result.success) {
    throw new Error(`Invalid storage configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** What to record in `Artifact.backend`, so a row says which store holds it. */
export function backendNameOf(config: StorageConfig): string {
  return config.STORAGE_PROVIDER;
}

/**
 * What to record in `Artifact.bucket` — empty where the concept does not apply.
 *
 * Empty rather than null because the row's uniqueness constraint spans
 * (backend, bucket, storageKey), and Postgres treats NULLs as distinct.
 */
export function bucketNameOf(config: StorageConfig): string {
  return config.STORAGE_PROVIDER === 's3' ? config.S3_BUCKET : '';
}
