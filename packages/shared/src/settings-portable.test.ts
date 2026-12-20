import { describe, expect, it } from 'vitest';
import { DEFAULT_LAB_SETTINGS, labSettingsSchema } from './lab-settings.js';
import { CREDENTIAL_REFS, credentialRef, fromPortable, toPortable } from './settings-portable.js';

const HERE = new Map([['id-yt-1', { type: 'google-youtube', name: 'Sabzi' }]]);
const THERE = new Map([[credentialRef({ type: 'google-youtube', name: 'Sabzi' }), 'local-yt']]);

const refOf = (id: string) => {
  const found = HERE.get(id);
  return found ? credentialRef(found) : undefined;
};

describe('portable lab settings', () => {
  it('carries every credential id as a type/name reference and maps it back to local ids', () => {
    const sections = {
      publishing: { ...DEFAULT_LAB_SETTINGS.publishing, accounts: { 'id-yt-1': { maxPerDay: 3 } } },
      platforms: { enabled: { youtube: true }, accounts: { 'id-yt-1': false } },
    };

    const portable = toPortable(sections, refOf);
    expect(Object.keys(portable.publishing!.accounts as object)).toEqual(['@credential:google-youtube/Sabzi']);
    // The input is not mutated.
    expect(Object.keys(sections.publishing.accounts)).toEqual(['id-yt-1']);

    const local = fromPortable(portable, (ref) => THERE.get(ref));
    expect(local.dropped).toEqual([]);
    expect(local.sections.publishing!.accounts).toEqual({ 'local-yt': { maxPerDay: 3 } });
    expect(local.sections.platforms!.accounts).toEqual({ 'local-yt': false });
  });

  it('drops a reference this lab has no credential for, and says so', () => {
    const local = fromPortable(
      { publishing: { accounts: { '@credential:google-youtube/Gone': { maxPerDay: 1 } } } },
      () => undefined,
    );
    expect(local.sections.publishing!.accounts).toEqual({});
    expect(local.dropped).toEqual(['@credential:google-youtube/Gone']);
  });

  it('carries a credential id inside each array entry (a growth goal naming its channel)', () => {
    const sections = { growth: { goals: [{ credentialId: 'id-yt-1', metric: 'subscribers', target: 1000, byDate: '2026-11-01' }] } };
    const portable = toPortable(sections, refOf);
    expect(portable.growth!.goals).toEqual([{ credentialId: '@credential:google-youtube/Sabzi', metric: 'subscribers', target: 1000, byDate: '2026-11-01' }]);

    const local = fromPortable(portable, (ref) => THERE.get(ref));
    expect(local.dropped).toEqual([]);
    expect(local.sections.growth!.goals).toEqual([{ credentialId: 'local-yt', metric: 'subscribers', target: 1000, byDate: '2026-11-01' }]);
  });

  it('drops a goal whose channel this lab has no credential for, not the whole list', () => {
    const local = fromPortable(
      { growth: { goals: [{ credentialId: '@credential:google-youtube/Gone', metric: 'subscribers', target: 1000, byDate: '2026-11-01' }] } },
      () => undefined,
    );
    expect(local.sections.growth!.goals).toEqual([]);
    expect(local.dropped).toEqual(['@credential:google-youtube/Gone']);
  });

  it('never passes a raw id through an import', () => {
    const local = fromPortable({ platforms: { accounts: { 'some-raw-id': true } } }, () => 'x');
    expect(local.sections.platforms!.accounts).toEqual({});
  });

  /**
   * Every field in lab settings whose description says it holds a credential
   * id has to be listed in CREDENTIAL_REFS, or a backup copies it as a
   * dangling id. Walks the schema's own descriptions, so a new field is caught
   * the day it is added.
   */
  it('lists every id-bearing field', () => {
    const listed = new Set(CREDENTIAL_REFS.map((ref) => `${ref.section}.${ref.field}`));
    const shape = labSettingsSchema.shape as Record<string, unknown>;
    const found: string[] = [];
    // Nested objects too: a credential id one level down is still an id.
    const objectShape = (schema: unknown): Record<string, unknown> | undefined => {
      let current = schema as { shape?: Record<string, unknown>; unwrap?: () => unknown; def?: { innerType?: unknown } };
      for (let depth = 0; depth < 4 && current && !current.shape; depth += 1) {
        current = (current.def?.innerType ?? current.unwrap?.()) as typeof current;
      }
      return current?.shape;
    };
    const walk = (section: string, prefix: string, schema: unknown) => {
      for (const [field, child] of Object.entries(objectShape(schema) ?? {})) {
        const path = prefix ? `${prefix}.${field}` : field;
        if (/credential/i.test(field) || (section !== 'ideas' && field === 'accounts')) found.push(`${section}.${path}`);
        else if (objectShape(child)) walk(section, path, child);
      }
    };
    for (const [section, schema] of Object.entries(shape)) walk(section, '', schema);
    expect(found).toContain('publishing.accounts');
    for (const field of found) expect(listed, field).toContain(field);
  });
});
