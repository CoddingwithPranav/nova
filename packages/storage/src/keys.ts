import { sanitizeFilename } from '@homelab/tool-sdk';

/** Everything this application stores lives under one prefix it controls. */
export const ARTIFACT_PREFIX = 'artifacts';

export interface ObjectKeyInput {
  jobId: string;
  /** Generated before the write, which is what makes the key collision-free. */
  artifactId: string;
  filename: string;
}

/**
 * Builds the object key for an artifact:
 *
 *     artifacts/{jobId}/{artifactId}/{filename}
 *
 * The id segment carries uniqueness, so two artifacts of the same job may share
 * a filename and a retry that rewrites `echo.txt` can never silently clobber the
 * previous attempt — which the old `kind/jobId/filename` layout did.
 *
 * The job segment groups a job's outputs under one prefix, so listing or
 * deleting everything a job produced is a prefix operation.
 *
 * The filename segment is decorative: it makes a bucket listing readable, and
 * nothing reads it back. `Artifact.filename` is the authority, which is why
 * renaming an artifact leaves the key untouched.
 */
export function objectKeyFor(input: ObjectKeyInput): string {
  const segments = [
    ARTIFACT_PREFIX,
    assertSegment(input.jobId, 'jobId'),
    assertSegment(input.artifactId, 'artifactId'),
    sanitizeFilename(input.filename),
  ];
  return segments.join('/');
}

/** Everything an operator handed the lab directly, rather than a job producing it. */
export const UPLOAD_PREFIX = 'uploads';

export interface UploadKeyInput {
  /** Generated before the write, exactly as for a job's artifact. */
  artifactId: string;
  filename: string;
}

/**
 * Builds the object key for an uploaded file:
 *
 *     uploads/{artifactId}/{filename}
 *
 * A separate prefix rather than a fake job segment under `artifacts/`. An
 * upload has no job (ADR 0020), and inventing an id to fill the slot would put
 * a lie in the one place `jobPrefixOf` reads back — deleting "everything job X
 * produced" would then reach files job X never wrote.
 */
export function uploadKeyFor(input: UploadKeyInput): string {
  const segments = [
    UPLOAD_PREFIX,
    assertSegment(input.artifactId, 'artifactId'),
    sanitizeFilename(input.filename),
  ];
  return segments.join('/');
}

/**
 * The key's directory part, for display. Derived from the key itself rather
 * than rebuilt from other columns, so it stays honest for rows written under an
 * older layout or a different backend.
 */
export function objectPrefixOf(key: string): string {
  const cut = key.lastIndexOf('/');
  return cut === -1 ? '' : key.slice(0, cut);
}

/** The prefix holding every object a job produced. */
export function jobPrefixOf(jobId: string): string {
  return `${ARTIFACT_PREFIX}/${assertSegment(jobId, 'jobId')}/`;
}

/**
 * Refuses a key that could address something outside the intended namespace.
 *
 * S3 has no path traversal in the filesystem sense — `..` is just a character
 * sequence in a key — but keys reach the adapters from database rows and API
 * params, and a key containing `..` or a leading `/` means something upstream
 * built it wrong. Failing loudly beats storing an object nothing can find
 * again, and it keeps the local adapter (where traversal *is* real) and the S3
 * adapter refusing exactly the same inputs.
 */
export function assertSafeKey(key: string): string {
  if (key.length === 0) throw new Error('Storage key is empty');
  if (key.length > 1024) throw new Error(`Storage key exceeds 1024 bytes: ${key.slice(0, 64)}…`);
  if (key.startsWith('/')) throw new Error(`Storage key must be relative: ${key}`);
  if (key.includes('\0')) throw new Error('Storage key contains a null byte');

  const segments = key.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    throw new Error(`Storage key has an unsafe segment: ${key}`);
  }
  return key;
}

function assertSegment(value: string, label: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`Unsafe ${label} for a storage key: ${value}`);
  }
  return value;
}

/**
 * Refuses a listing prefix that could address something outside the namespace.
 *
 * Deliberately not `assertSafeKey`: a prefix legitimately ends in `/` (which
 * would read as an empty trailing segment) and an empty prefix legitimately
 * means "everything". The traversal rules are otherwise identical, because a
 * prefix reaches the adapters from the same places a key does.
 */
export function assertSafePrefix(prefix: string): string {
  if (prefix.length > 1024) {
    throw new Error(`Storage prefix exceeds 1024 bytes: ${prefix.slice(0, 64)}…`);
  }
  if (prefix.startsWith('/')) throw new Error(`Storage prefix must be relative: ${prefix}`);
  if (prefix.includes('\0')) throw new Error('Storage prefix contains a null byte');

  // A trailing slash is the whole point of a prefix, so only the final empty
  // segment is tolerated; an empty segment anywhere else is still a fault.
  const segments = prefix.split('/');
  if (segments.length > 0 && segments[segments.length - 1] === '') segments.pop();
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    throw new Error(`Storage prefix has an unsafe segment: ${prefix}`);
  }
  return prefix;
}
