import { describe, expect, it } from 'vitest';
import { bucketNameOf, loadStorageConfig } from './config.js';

describe('loadStorageConfig', () => {
  it('defaults to local storage so a lab runs without a bucket', () => {
    const config = loadStorageConfig({});
    expect(config).toEqual({ STORAGE_PROVIDER: 'local', STORAGE_ROOT: './storage' });
  });

  it('names the missing variable rather than the failed union', () => {
    // A discriminated union reports "no member matched", which tells an
    // operator nothing about which value they forgot.
    expect(() => loadStorageConfig({ STORAGE_PROVIDER: 's3' })).toThrow(/S3_BUCKET/);
  });

  it('reads the word "false" rather than its truthiness', () => {
    // Boolean('false') is true, which would silently force path style on for a
    // provider that cannot serve it.
    const config = loadStorageConfig({
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
      S3_FORCE_PATH_STYLE: 'false',
    });
    expect(config).toMatchObject({ S3_FORCE_PATH_STYLE: false });
  });

  it('defaults path style on, because that is what MinIO needs', () => {
    const config = loadStorageConfig({
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    });
    expect(config).toMatchObject({ S3_FORCE_PATH_STYLE: true, S3_REGION: 'us-east-1' });
  });

  it('leaves the endpoint unset for real AWS', () => {
    const config = loadStorageConfig({
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    });
    expect(config).not.toHaveProperty('S3_ENDPOINT');
  });

  it('rejects an endpoint that is not a URL', () => {
    expect(() =>
      loadStorageConfig({
        STORAGE_PROVIDER: 's3',
        S3_ENDPOINT: 'minio:9000',
        S3_BUCKET: 'b',
        S3_ACCESS_KEY_ID: 'k',
        S3_SECRET_ACCESS_KEY: 's',
      }),
    ).toThrow(/S3_ENDPOINT/);
  });

  it('rejects an unknown provider by name', () => {
    expect(() => loadStorageConfig({ STORAGE_PROVIDER: 'gcs' })).toThrow(/Invalid STORAGE_PROVIDER/);
  });
});

describe('bucketNameOf', () => {
  it('is empty for local storage, not null', () => {
    // Postgres treats NULLs as distinct in the unique index this feeds, so a
    // null here would exempt every local row from the constraint.
    expect(bucketNameOf(loadStorageConfig({}))).toBe('');
  });
});
