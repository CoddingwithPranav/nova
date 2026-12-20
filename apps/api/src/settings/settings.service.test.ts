import { describe, expect, it, vi } from 'vitest';
import { generateMasterKey, loadKeyring, open, seal } from '@homelab/credentials';
import { DEFAULT_LAB_SETTINGS, type CredentialDto } from '@homelab/shared';
import { SettingsService } from './settings.service.js';

/**
 * The backup file across two labs.
 *
 * What matters is what a copy would get wrong: a channel override keyed by
 * the other lab's id, settings applied before the accounts they name exist,
 * and merge quietly replacing what the operator already set.
 */

function row(id: string, type: string, name: string): CredentialDto {
  return {
    id,
    name,
    type,
    description: null,
    category: 'sabzi',
    hint: 'abcd1234',
    secretFields: [],
    metadata: {},
    status: 'OK',
    lastTestedAt: null,
    lastTestError: null,
    lastUsedAt: null,
    poolSlots: 2,
    poolLanes: null,
    bannedAt: null,
    banReason: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };
}

function lab(options: { rows: CredentialDto[]; stored: string[]; settings?: Record<string, unknown> }) {
  let rows = [...options.rows];
  const credentials = {
    list: vi.fn(async () => rows),
    resolve: vi.fn(async () => ({ apiKey: 'secret-value' })),
    create: vi.fn(async (input: { name: string; type: string }) => {
      const created = row(`new-${input.name}`, input.type, input.name);
      rows = [...rows, created];
      return created;
    }),
    update: vi.fn(async () => undefined),
  };
  const current = { ...DEFAULT_LAB_SETTINGS, ...(options.settings ?? {}) };
  const labSettings = {
    reset: vi.fn(async () => undefined),
    get: vi.fn(async () => current),
    storedSections: vi.fn(async () => options.stored),
    update: vi.fn(async (_update: unknown) => current),
  };
  const service = new SettingsService(credentials as never, labSettings as never);
  return { service, credentials, labSettings };
}

describe('settings export', () => {
  it('writes channel overrides by type and name, never by id, and only sections that were set', async () => {
    const { service } = lab({
      rows: [row('nova-yt', 'google-youtube', 'Sabzi')],
      stored: ['publishing'],
      settings: { publishing: { ...DEFAULT_LAB_SETTINGS.publishing, accounts: { 'nova-yt': { maxPerDay: 3 } } } },
    });
    const document = await service.exportAll(false);
    expect(document.schemaVersion).toBe(2);
    expect(Object.keys(document.labSettings)).toEqual(['publishing']);
    expect(document.labSettings.publishing!.accounts).toEqual({ '@credential:google-youtube/Sabzi': { maxPerDay: 3 } });
    expect(document.credentials[0]).toMatchObject({ category: 'sabzi', poolSlots: 2 });
    expect(document.credentials[0]!.secrets).toBeUndefined();
  });
});

describe('an OAuth account in an export', () => {
  it('carries the app secret, never the tokens', async () => {
    const { service, credentials } = lab({ rows: [row('yt', 'google-youtube', 'Sabzi')], stored: [] });
    credentials.resolve.mockResolvedValueOnce({
      clientSecret: 'app-secret',
      accessToken: 'token',
      refreshToken: 'refresh',
    } as never);
    const document = await service.exportAll(true);
    expect(document.credentials[0]!.secrets).toEqual({ clientSecret: 'app-secret' });
  });
});

describe('settings import', () => {
  const file = {
    schemaVersion: 2,
    exportedAt: '2026-09-24T00:00:00.000Z',
    includesSecrets: true,
    credentials: [{ type: 'groq', name: 'Main', fields: {}, secrets: { apiKey: 'k' }, poolSlots: 1 }],
    labSettings: {
      publishing: { accounts: { '@credential:groq/Main': { maxPerDay: 2 } }, minGapMinutes: 15 },
      voice: { speed: 1.2 },
    },
  };

  it('creates the accounts first, then resolves the settings against them', async () => {
    const { service, labSettings } = lab({ rows: [], stored: [] });
    const report = await service.import(file, { mode: 'merge', dryRun: false });
    expect(report.created).toBe(1);
    expect(report.droppedRefs).toEqual([]);
    const update = labSettings.update.mock.calls[0]![0] as Record<string, Record<string, unknown>>;
    expect(update.publishing!.accounts).toEqual({ 'new-Main': { maxPerDay: 2 } });
    expect(report.settings.map((entry) => entry.action)).toEqual(['set', 'set']);
  });

  it('merge leaves a section this lab already set; overwrite replaces it', async () => {
    const merged = lab({ rows: [], stored: ['voice'] });
    const report = await merged.service.import(file, { mode: 'merge', dryRun: false });
    expect(report.settings.find((entry) => entry.section === 'voice')!.action).toBe('skip');

    const overwritten = lab({ rows: [], stored: ['voice'] });
    const again = await overwritten.service.import(file, { mode: 'overwrite', dryRun: false });
    expect(again.settings.find((entry) => entry.section === 'voice')!.action).toBe('set');
  });

  it('a restore resets a section the snapshot did not have; an import does not', async () => {
    const restoring = lab({ rows: [], stored: ['voice', 'publishing'] });
    const report = await restoring.service.import(
      { ...file, labSettings: { publishing: file.labSettings.publishing } },
      { mode: 'overwrite', dryRun: false, exact: true },
    );
    expect(report.settings.find((entry) => entry.section === 'voice')!.action).toBe('reset');

    const importing = lab({ rows: [], stored: ['voice', 'publishing'] });
    const imported = await importing.service.import(
      { ...file, labSettings: { publishing: file.labSettings.publishing } },
      { mode: 'overwrite', dryRun: false },
    );
    expect(imported.settings.find((entry) => entry.section === 'voice')).toBeUndefined();
  });

  it('a dry run writes nothing and still resolves references to accounts the file would create', async () => {
    const { service, credentials, labSettings } = lab({ rows: [], stored: [] });
    const report = await service.import(file, { mode: 'merge', dryRun: true });
    expect(credentials.create).not.toHaveBeenCalled();
    expect(labSettings.update).not.toHaveBeenCalled();
    expect(report.droppedRefs).toEqual([]);
  });

  it('leaves an excluded type alone', async () => {
    const { service, credentials } = lab({ rows: [], stored: [] });
    const report = await service.import(file, { mode: 'merge', dryRun: false, excludeTypes: ['groq'] });
    expect(credentials.create).not.toHaveBeenCalled();
    expect(report.outcomes[0]!.action).toBe('skip');
    // And a setting naming that account has nothing to point at, so it says so.
    expect(report.droppedRefs).toEqual(['@credential:groq/Main']);
  });

  it('still reads a v1 file, which carried credentials only', async () => {
    const { service } = lab({ rows: [], stored: [] });
    const { labSettings: _dropped, ...v1 } = file;
    const report = await service.import({ ...v1, schemaVersion: 1 }, { mode: 'merge', dryRun: true });
    expect(report.created).toBe(1);
    expect(report.settings).toEqual([]);
  });
});

describe('a sealed snapshot', () => {
  it('opens under the key that sealed it, and under no other', () => {
    const here = loadKeyring({ CREDENTIAL_MASTER_KEYS: generateMasterKey('v1') });
    const there = loadKeyring({ CREDENTIAL_MASTER_KEYS: generateMasterKey('v1') });
    const sealed = seal({ document: '{"ok":true}' }, { id: 'sb_1', type: 'settings-backup' }, here);
    expect(open(sealed, { id: 'sb_1', type: 'settings-backup' }, here).document).toBe('{"ok":true}');
    expect(() => open(sealed, { id: 'sb_1', type: 'settings-backup' }, there)).toThrow();
    // Bound to its id: one snapshot's bytes cannot stand in for another's.
    expect(() => open(sealed, { id: 'sb_2', type: 'settings-backup' }, here)).toThrow();
  });
});
