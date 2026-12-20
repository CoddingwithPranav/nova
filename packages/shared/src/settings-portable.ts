import type { LabSettingsSection } from './lab-settings.js';

/**
 * Lab settings, with every credential id swapped for something another lab
 * can read.
 *
 * A credential id means nothing in another installation, and several settings
 * are keyed by one — a channel's posting limits, whether a channel may post,
 * which channel a growth goal names. Copied as ids, every one of them would
 * silently point at nothing on the other side. So a backup carries a
 * credential as `@credential:<type>/<name>` — the same pair the import already
 * matches credentials on — and the importing lab maps it back to its own id.
 *
 * `CREDENTIAL_REFS` is the one list of where ids live. A new id-bearing field
 * belongs here, and `settings-portable.test.ts` fails until it is.
 */

/**
 * Where credential ids appear: as the keys of a record, as one value, or
 * (`as: 'arrayField'`, `field` written `<array>.<itemField>`) as one field of
 * every entry of an array — a goal naming its channel.
 * For `keys`/`value`, `field` may be a dotted path into a nested object
 * (`section.nested.credentialId`).
 */
export const CREDENTIAL_REFS = [
  { section: 'publishing', field: 'accounts', as: 'keys' },
  { section: 'platforms', field: 'accounts', as: 'keys' },
  { section: 'growth', field: 'goals.credentialId', as: 'arrayField' },
] as const satisfies readonly { section: LabSettingsSection; field: string; as: 'keys' | 'value' | 'arrayField' }[];

const PREFIX = '@credential:';

export function credentialRef(credential: { type: string; name: string }): string {
  return `${PREFIX}${credential.type}/${credential.name}`;
}

export function isCredentialRef(value: string): boolean {
  return value.startsWith(PREFIX);
}

type Sections = Partial<Record<LabSettingsSection, Record<string, unknown>>>;
/** The general shape a `CREDENTIAL_REFS` entry may take — wider than today's
 * literal array, so the `'value'` branch below stays reachable for the next
 * field that needs it, even while nothing currently uses it. */
type CredentialRef = { section: LabSettingsSection; field: string; as: 'keys' | 'value' | 'arrayField' };

/**
 * Swaps ids for references. An id with no credential behind it — a channel
 * deleted after its override was written — is dropped: there is nothing
 * portable to say about it.
 */
export function toPortable(sections: Sections, refOf: (id: string) => string | undefined): Sections {
  return rewrite(sections, (id) => refOf(id)).sections;
}

/**
 * Swaps references back for this lab's ids. A reference with no matching
 * credential here is dropped and reported, never kept as a dangling id.
 */
export function fromPortable(
  sections: Sections,
  idOf: (ref: string) => string | undefined,
): { sections: Sections; dropped: string[] } {
  return rewrite(sections, (ref) => (isCredentialRef(ref) ? idOf(ref) : undefined));
}

function rewrite(
  sections: Sections,
  map: (value: string) => string | undefined,
): { sections: Sections; dropped: string[] } {
  const out: Sections = structuredClone(sections);
  const dropped: string[] = [];

  for (const ref of CREDENTIAL_REFS as readonly CredentialRef[]) {
    if (ref.as === 'arrayField') {
      const [arrayField, itemField] = ref.field.split('.') as [string, string];
      const section = out[ref.section];
      const value = section?.[arrayField];
      if (!section || !Array.isArray(value)) continue;
      const kept: unknown[] = [];
      for (const entry of value) {
        if (!entry || typeof entry !== 'object') {
          kept.push(entry);
          continue;
        }
        const row = entry as Record<string, unknown>;
        const id = row[itemField];
        if (typeof id !== 'string' || !id) {
          kept.push(entry);
          continue;
        }
        const mapped = map(id);
        if (mapped) kept.push({ ...row, [itemField]: mapped });
        else dropped.push(id);
      }
      section[arrayField] = kept;
      continue;
    }

    const path = ref.field.split('.');
    const leaf = path.pop()!;
    let section: Record<string, unknown> | undefined = out[ref.section];
    for (const key of path) {
      const next: unknown = section?.[key];
      section = next && typeof next === 'object' && !Array.isArray(next) ? (next as Record<string, unknown>) : undefined;
    }
    if (!section || !(leaf in section)) continue;
    const value = section[leaf];

    if (ref.as === 'keys' && value && typeof value === 'object' && !Array.isArray(value)) {
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        const mapped = map(key);
        if (mapped) next[mapped] = entry;
        else dropped.push(key);
      }
      section[leaf] = next;
    } else if (ref.as === 'value' && typeof value === 'string' && value) {
      const mapped = map(value);
      if (!mapped) dropped.push(value);
      section[leaf] = mapped ?? null;
    }
  }

  return { sections: out, dropped };
}
