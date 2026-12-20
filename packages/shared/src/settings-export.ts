import { z } from 'zod';

/**
 * The portable form of this lab's configuration.
 *
 * One file that carries every credential, so moving to another machine is an
 * export and an import rather than retyping a dozen keys from a dozen vendor
 * dashboards.
 *
 * **Keyed by type and name, never by database id.** An id is meaningful only
 * in the database that issued it; importing one somewhere else would either
 * collide or dangle. Type plus name is stable, human-readable, and the same
 * pair the settings page shows.
 *
 * Secrets are opt-in. The default export carries every field *except* the
 * secret values, which is the form that is safe to commit, paste into an issue
 * or send to somebody helping you debug.
 */

export const SETTINGS_SCHEMA_VERSION = 2;

export const exportedCredentialSchema = z.object({
  /** Credential type, e.g. `groq`. Matched against the catalogue on import. */
  type: z.string().min(1),
  /** The operator's own label. Together with `type`, the identity. */
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  /**
   * Non-secret fields — a base URL, a username, a region.
   *
   * Always exported: none of it is sensitive and all of it is tedious to
   * retype.
   */
  fields: z.record(z.string(), z.string()).default({}),
  /**
   * Secret values, present only when the export explicitly asked for them.
   *
   * Absent — not null, absent — in a redacted export, so "this file has no
   * secrets" is structurally true rather than a matter of reading every value.
   */
  secrets: z.record(z.string(), z.string()).optional(),
  /** What the account is for — grouping only (v2). */
  category: z.string().max(40).nullable().optional(),
  /** Parallel slots for a pooled type; 0 keeps it out of rotation (v2). */
  poolSlots: z.number().int().min(0).max(16).optional(),
  poolLanes: z.record(z.string(), z.number().int().min(0).max(16)).nullable().optional(),
});

export type ExportedCredential = z.infer<typeof exportedCredentialSchema>;

export const settingsDocumentSchema = z.object({
  schemaVersion: z.number().int().positive(),
  exportedAt: z.string(),
  /** Records the choice, so an importer can say what it is looking at. */
  includesSecrets: z.boolean(),
  credentials: z.array(exportedCredentialSchema).max(500),
  /**
   * Every lab-setting section that was set on the exporting lab — defaults
   * stay defaults. Credential ids inside are `@credential:<type>/<name>`
   * references (`settings-portable.ts`), never ids (v2).
   */
  labSettings: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});

export type SettingsDocument = z.infer<typeof settingsDocumentSchema>;

/**
 * How an import treats a credential that already exists.
 *
 * `merge` leaves existing values alone and only fills gaps, which is the safe
 * default: importing a colleague's redacted export must never blank the keys
 * already working on this machine.
 */
export const importModeSchema = z.enum(['merge', 'overwrite']);
export type ImportMode = z.infer<typeof importModeSchema>;

export const importSettingsSchema = z.object({
  document: z.unknown(),
  mode: importModeSchema.default('merge'),
  /** Report what would happen and change nothing. */
  dryRun: z.boolean().default(false),
  /**
   * Credential types to leave alone entirely — the local pull passes
   * `api-wrapper`, whose base URL on the server (`http://gateway:8000`) is
   * meaningless on a laptop.
   */
  excludeTypes: z.array(z.string()).max(50).default([]),
});

export type ImportSettingsInput = z.infer<typeof importSettingsSchema>;

export const exportSettingsSchema = z.object({
  includeSecrets: z.boolean().default(false),
});

/** What an import did, or would do. One entry per credential in the file. */
export const importOutcomeSchema = z.object({
  type: z.string(),
  name: z.string(),
  action: z.enum(['create', 'update', 'skip', 'invalid']),
  reason: z.string().nullable(),
});

export type ImportOutcome = z.infer<typeof importOutcomeSchema>;

export const importReportSchema = z.object({
  dryRun: z.boolean(),
  mode: importModeSchema,
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  invalid: z.number().int().nonnegative(),
  outcomes: z.array(importOutcomeSchema),
  /** One entry per lab-setting section in the file. */
  settings: z
    .array(
      z.object({
        section: z.string(),
        /** `reset`: a restore puts a section the snapshot did not have back to its defaults. */
        action: z.enum(['set', 'skip', 'invalid', 'reset']),
        reason: z.string().nullable(),
      }),
    )
    .default([]),
  /** Account references the file names that this lab has no credential for. */
  droppedRefs: z.array(z.string()).default([]),
  /** The snapshot a real import took first, so it can be undone. */
  snapshotId: z.string().nullable().default(null),
});

export type ImportReport = z.infer<typeof importReportSchema>;

/**
 * Brings an older document up to the current version.
 *
 * One step per version, applied in order, so a v1 file still imports after v4
 * exists without every reader having to understand four historical shapes.
 * There is nothing to do yet — v1 is current — and the chain exists now
 * because retrofitting one after the fact means guessing what an old file
 * looked like.
 */
type Migration = (document: Record<string, unknown>) => Record<string, unknown>;

const MIGRATIONS: Record<number, Migration> = {
  // v2 added lab settings and each credential's category and pool sizes. A v1
  // file carried credentials only, so it simply has no settings to apply.
  1: (document) => ({ ...document, labSettings: {} }),
};

export class SettingsVersionError extends Error {
  constructor(readonly found: number) {
    super(
      found > SETTINGS_SCHEMA_VERSION
        ? `This file was written by a newer version (schema ${found}; this lab understands ${SETTINGS_SCHEMA_VERSION}). Upgrade before importing it.`
        : `Unknown settings schema version ${found}.`,
    );
    this.name = 'SettingsVersionError';
  }
}

/**
 * Parses a document of any supported version into the current shape.
 *
 * A file from the future is refused rather than best-guessed: it may contain
 * fields whose meaning this build does not know, and importing it half-
 * understood would silently drop configuration the operator believes they
 * moved.
 */
export function parseSettingsDocument(input: unknown): SettingsDocument {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('That is not a settings file.');
  }

  let document = { ...(input as Record<string, unknown>) };
  const version = Number(document['schemaVersion']);

  if (!Number.isInteger(version) || version < 1) {
    throw new Error('That file has no usable schemaVersion.');
  }
  if (version > SETTINGS_SCHEMA_VERSION) throw new SettingsVersionError(version);

  for (let step = version; step < SETTINGS_SCHEMA_VERSION; step += 1) {
    const migrate = MIGRATIONS[step];
    if (!migrate) throw new SettingsVersionError(version);
    document = migrate(document);
    document['schemaVersion'] = step + 1;
  }

  return settingsDocumentSchema.parse(document);
}

/** A secret rendered for display: the shape, never the value. */
export function maskSecret(value: string): string {
  if (!value) return '';
  // Enough trailing characters to recognise which key this is, never enough to
  // reconstruct it. Short values show nothing at all rather than most of
  // themselves.
  if (value.length <= 8) return '•'.repeat(8);
  return `${'•'.repeat(12)}${value.slice(-4)}`;
}

// ─── Stored snapshots ────────────────────────────────────────────────────────

export const SETTINGS_BACKUP_REASONS = ['MANUAL', 'DAILY', 'BEFORE_RESTORE'] as const;
export type SettingsBackupReason = (typeof SETTINGS_BACKUP_REASONS)[number];

/** A snapshot as listed: what it holds, never its contents. */
export const settingsBackupSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  createdBy: z.string().nullable(),
  reason: z.enum(SETTINGS_BACKUP_REASONS),
  credentials: z.number().int().nonnegative(),
  sections: z.array(z.string()),
});
export type SettingsBackup = z.infer<typeof settingsBackupSchema>;

export const restoreBackupSchema = z.object({
  mode: importModeSchema.default('overwrite'),
  dryRun: z.boolean().default(false),
  excludeTypes: z.array(z.string()).max(50).default([]),
});
