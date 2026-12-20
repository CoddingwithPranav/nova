import { describe, expect, it } from 'vitest';
import {
  maskSecret,
  parseSettingsDocument,
  settingsDocumentSchema,
  SETTINGS_SCHEMA_VERSION,
  SettingsVersionError,
} from './settings-export.js';

function document(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    exportedAt: '2026-08-28T12:00:00.000Z',
    includesSecrets: false,
    credentials: [{ type: 'groq', name: 'My Groq account', fields: {} }],
    ...over,
  };
}

describe('the document shape', () => {
  it('identifies a credential by type and name, not by id', () => {
    // An id is meaningful only in the database that issued it. An export built
    // on one would either collide or dangle on the machine it is imported to.
    const parsed = parseSettingsDocument(document());
    expect(parsed.credentials[0]).toMatchObject({ type: 'groq', name: 'My Groq account' });
    expect(parsed.credentials[0]).not.toHaveProperty('id');
  });

  it('omits the secrets key entirely in a redacted export', () => {
    // Absent, not null or empty: "this file carries no keys" should be a fact
    // about the shape rather than something you establish by reading values.
    const parsed = parseSettingsDocument(document());
    expect(parsed.credentials[0]).not.toHaveProperty('secrets');
    expect(parsed.includesSecrets).toBe(false);
  });

  it('carries secrets when the export asked for them', () => {
    const parsed = parseSettingsDocument(
      document({
        includesSecrets: true,
        credentials: [
          { type: 'groq', name: 'g', fields: {}, secrets: { apiKey: 'gsk_live_value' } },
        ],
      }),
    );
    expect(parsed.credentials[0]?.secrets).toEqual({ apiKey: 'gsk_live_value' });
  });

  it('keeps non-secret fields, which are tedious to retype and not sensitive', () => {
    const parsed = parseSettingsDocument(
      document({
        credentials: [{ type: 'kaggle', name: 'k', fields: { username: 'someone' } }],
      }),
    );
    expect(parsed.credentials[0]?.fields).toEqual({ username: 'someone' });
  });

  it('defaults fields to an empty object rather than demanding one', () => {
    const parsed = settingsDocumentSchema.parse(
      document({ credentials: [{ type: 'groq', name: 'g' }] }),
    );
    expect(parsed.credentials[0]?.fields).toEqual({});
  });
});

describe('version handling', () => {
  it('accepts the current version', () => {
    expect(parseSettingsDocument(document()).schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
  });

  it('refuses a file from a newer build rather than guessing at it', () => {
    // It may carry fields whose meaning this build does not know. Importing it
    // half-understood would silently drop configuration the operator believes
    // they moved, which is worse than refusing.
    const error = (() => {
      try {
        parseSettingsDocument(document({ schemaVersion: 99 }));
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(SettingsVersionError);
    expect((error as Error).message).toMatch(/newer version/i);
  });

  it('refuses a file with no usable version', () => {
    expect(() => parseSettingsDocument(document({ schemaVersion: 'one' }))).toThrow(
      /schemaVersion/,
    );
    expect(() => parseSettingsDocument(document({ schemaVersion: 0 }))).toThrow(/schemaVersion/);
  });

  it('refuses something that is not a document at all', () => {
    expect(() => parseSettingsDocument(null)).toThrow(/not a settings file/i);
    expect(() => parseSettingsDocument('{}')).toThrow(/not a settings file/i);
    expect(() => parseSettingsDocument([])).toThrow(/not a settings file/i);
  });

  it('rejects a malformed credential entry', () => {
    expect(() => parseSettingsDocument(document({ credentials: [{ name: 'no type' }] }))).toThrow();
    expect(() => parseSettingsDocument(document({ credentials: [{ type: 'groq' }] }))).toThrow();
  });
});

describe('maskSecret', () => {
  it('shows enough to recognise a key and not enough to use it', () => {
    expect(maskSecret('gsk_abcdefghijklmnop1234')).toBe('••••••••••••1234');
  });

  it('shows nothing at all of a short value', () => {
    // A four-character tail of an eight-character secret is half of it.
    expect(maskSecret('short')).toBe('••••••••');
    expect(maskSecret('12345678')).toBe('••••••••');
  });

  it('renders an empty value as empty rather than as dots', () => {
    expect(maskSecret('')).toBe('');
  });

  it('never contains the leading characters of the input', () => {
    const secret = 'sk-supersecretvalue-0000';
    expect(maskSecret(secret)).not.toContain('sk-');
    expect(maskSecret(secret)).not.toContain('supersecret');
  });
});
