import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readUiHint } from '@homelab/shared';
import { toJsonSchema } from './json-schema.js';
import { credential, fileReference, fileReferenceList, ui } from './ui.js';

/** The hint as the dashboard actually reads it — off the resolved JSON Schema. */
function hintOf(schema: z.ZodType) {
  return readUiHint(toJsonSchema(z.object({ field: schema })).properties.field);
}

describe('ui', () => {
  it('attaches a hint', () => {
    expect(hintOf(ui(z.string(), { control: 'textarea' }))?.control).toBe('textarea');
  });

  it('refines a hint the schema already carries rather than replacing it', () => {
    // The bug this exists for. Wrapping an already-annotated helper to add a
    // `showWhen` is an ordinary thing to write, and a replacing `ui` dropped
    // the inner `control` — turning the approval gate's file picker silently
    // back into the generic array field it was added to fix.
    const refined = ui(fileReferenceList({ label: 'Attachments', max: 10 }), {
      showWhen: { field: 'provider', equals: ['discord'] },
    });

    const hint = hintOf(refined);
    expect(hint?.control).toBe('file-list');
    expect(hint?.label).toBe('Attachments');
    expect(hint?.showWhen).toEqual({ field: 'provider', equals: ['discord'] });
  });

  it('lets the outer call win, key by key', () => {
    // A refinement, not a merge that ignores the caller: an outer `label` is
    // the one meant.
    const hint = hintOf(ui(fileReference({ label: 'Inner' }), { label: 'Outer' }));
    expect(hint?.label).toBe('Outer');
    expect(hint?.control).toBe('file');
  });

  it('survives the wrapping a tool does after annotating', () => {
    // `.optional()` between the two calls is how these are really written.
    const hint = hintOf(
      ui(fileReferenceList({ kinds: ['IMAGE'] }).optional(), { label: 'Images' }),
    );
    expect(hint?.control).toBe('file-list');
    expect(hint?.artifactKinds).toEqual(['IMAGE']);
    expect(hint?.label).toBe('Images');
  });
});

describe('the helpers that annotate', () => {
  it('never carry a schema id, which would become a $ref nothing dereferences', () => {
    // A shared instance with an id is hoisted into `$defs` and emitted as a
    // `$ref` at every use site, blanking the config panel of every tool using
    // it. `manifest.test.ts` asserts the same thing across the whole registry;
    // this is the factory-level guard.
    for (const schema of [
      fileReference({ kinds: ['IMAGE'] }),
      fileReferenceList({ kinds: ['VIDEO'] }),
      credential('groq'),
      credential('groq', { optional: true }),
    ]) {
      const resolved = toJsonSchema(z.object({ field: schema }));
      expect(JSON.stringify(resolved)).not.toContain('$ref');
      expect(resolved['$defs']).toBeUndefined();
    }
  });

  it('gives a file list the control and the kinds a picker needs', () => {
    const hint = hintOf(fileReferenceList({ kinds: ['VIDEO', 'AUDIO'], label: 'Inputs' }));
    expect(hint?.control).toBe('file-list');
    expect(hint?.artifactKinds).toEqual(['VIDEO', 'AUDIO']);
  });

  it('applies the bounds a list declares', () => {
    const schema = toJsonSchema(
      z.object({ field: fileReferenceList({ min: 1, max: 50 }) }),
    ).properties.field as { minItems?: number; maxItems?: number };
    expect(schema.minItems).toBe(1);
    expect(schema.maxItems).toBe(50);
  });
});
