import { describe, expect, it } from 'vitest';
import {
  controlFor,
  humanize,
  initialValueFor,
  isFieldVisible,
  resolveNodeBrand,
  submittableValues,
  UI_HINT_KEY,
  visibleFields,
} from './ui-hints.js';

describe('isFieldVisible', () => {
  const shown = (hint: unknown) => ({ type: 'string', [UI_HINT_KEY]: hint });

  it('shows a field that declares no condition', () => {
    expect(isFieldVisible({ type: 'string' }, () => undefined)).toBe(true);
  });

  it('shows a field whose sibling holds one of the named values', () => {
    const property = shown({ showWhen: { field: 'operation', equals: ['search', 'get'] } });
    expect(isFieldVisible(property, () => 'search')).toBe(true);
    expect(isFieldVisible(property, () => 'get')).toBe(true);
  });

  it('hides a field whose sibling holds something else', () => {
    const property = shown({ showWhen: { field: 'operation', equals: ['search'] } });
    expect(isFieldVisible(property, () => 'upload')).toBe(false);
  });

  it('matches a numeric enum by its number, not its rendered string', () => {
    const property = shown({ showWhen: { field: 'mode', equals: [2] } });
    expect(isFieldVisible(property, () => 2)).toBe(true);
    expect(isFieldVisible(property, () => '2')).toBe(false);
  });

  it('shows the field when the sibling has no value yet', () => {
    // In the node inspector this is the common case: a sibling bound from an
    // upstream node has no value until the workflow runs. Hiding a control the
    // operator needed is a setting they cannot reach at all.
    const property = shown({ showWhen: { field: 'operation', equals: ['search'] } });
    expect(isFieldVisible(property, () => undefined)).toBe(true);
  });

  it('shows the field when the hint is malformed', () => {
    // Same reasoning as readUiHint returning null: one tool's typo must not
    // remove controls from its own config panel.
    expect(isFieldVisible(shown({ showWhen: { field: 42 } }), () => 'x')).toBe(true);
    expect(isFieldVisible(shown('nonsense'), () => 'x')).toBe(true);
  });
});

describe('visibleFields', () => {
  it('keeps the fields whose conditions are met, in declaration order', () => {
    const fields: Array<[string, unknown]> = [
      ['operation', { type: 'string' }],
      ['query', { type: 'string', [UI_HINT_KEY]: { showWhen: { field: 'operation', equals: ['search'] } } }],
      ['videoId', { type: 'string', [UI_HINT_KEY]: { showWhen: { field: 'operation', equals: ['get'] } } }],
    ];
    const values: Record<string, unknown> = { operation: 'search' };

    expect(visibleFields(fields, (name) => values[name]).map(([name]) => name)).toEqual([
      'operation',
      'query',
    ]);
  });
});

/**
 * What a form starts a field at.
 *
 * The rule that matters is that an *optional* field starts unset. Seeding one
 * with the schema's minimum makes "the operator did not touch this" and "the
 * operator chose the smallest legal value" indistinguishable — which is how
 * `kaggle.video` came to send `guidanceScale: 0`, `frames: 9` and `steps: 1`
 * on a run where nothing had been typed, and failed its capability gate before
 * reaching Kaggle at all.
 */
describe('initialValueFor', () => {
  it('leaves an optional field unset rather than inventing a value', () => {
    expect(initialValueFor({ type: 'integer', minimum: 9 }, false)).toBeUndefined();
    expect(initialValueFor({ type: 'number', minimum: 0 }, false)).toBeUndefined();
    expect(initialValueFor({ type: 'string' }, false)).toBeUndefined();
    expect(initialValueFor({ type: 'boolean' }, false)).toBeUndefined();
  });

  it('still seeds a required field, which has to be sent anyway', () => {
    expect(initialValueFor({ type: 'integer', minimum: 5 }, true)).toBe(5);
    expect(initialValueFor({ type: 'number' }, true)).toBe(0);
    expect(initialValueFor({ type: 'string' }, true)).toBe('');
    expect(initialValueFor({ type: 'boolean' }, true)).toBe(false);
    expect(initialValueFor({ type: 'string', enum: ['a', 'b'] }, true)).toBe('a');
  });

  it('prefers the schema default, required or not — that one was chosen', () => {
    expect(initialValueFor({ type: 'integer', minimum: 9, default: 16 }, false)).toBe(16);
    expect(initialValueFor({ type: 'string', default: 'wan' }, false)).toBe('wan');
  });
});

/**
 * What a form sends.
 *
 * A hidden field is hidden because the current model does not accept it, and
 * the tool refuses a value it cannot honour rather than dropping it silently.
 * So a value left behind by an earlier model has to go: otherwise choosing
 * SDXL Turbo after typing a guidance scale fails every run, with no visible
 * field to clear.
 */
describe('submittableValues', () => {
  const fields: Array<[string, unknown]> = [
    ['model', { type: 'string' }],
    [
      'guidanceScale',
      { type: 'number', [UI_HINT_KEY]: { showWhen: { field: 'model', equals: ['sdxl'] } } },
    ],
    ['steps', { type: 'integer' }],
  ];

  it('drops a value whose field the current model hides', () => {
    const values = { model: 'turbo', guidanceScale: 7.5, steps: 4 };
    expect(submittableValues(fields, values)).toEqual({ model: 'turbo', steps: 4 });
  });

  it('keeps it when the field is on show', () => {
    const values = { model: 'sdxl', guidanceScale: 7.5, steps: 4 };
    expect(submittableValues(fields, values)).toEqual(values);
  });

  it('omits an unset field rather than sending undefined', () => {
    expect(submittableValues(fields, { model: 'sdxl', steps: undefined })).toEqual({
      model: 'sdxl',
    });
  });
});

describe('resolveNodeBrand', () => {
  it('uses the declared brand when no field decides it', () => {
    expect(resolveNodeBrand({ brand: 'kaggle', brandField: null })).toBe('kaggle');
  });

  it('returns null for a tool that fronts no vendor', () => {
    expect(resolveNodeBrand({ brand: null, brandField: null })).toBeNull();
  });

  // The point of the field: a gateway node set to ChatGPT must not wear
  // Gemini's mark just because Gemini is the enum's default.
  it('follows the configured provider over the declared brand', () => {
    expect(
      resolveNodeBrand(
        { brand: 'gemini', brandField: 'provider' },
        { provider: { kind: 'literal', value: 'chatgpt' } },
      ),
    ).toBe('chatgpt');
  });

  it('falls back to the declared brand when the field is bound, unset or empty', () => {
    const node = { brand: 'gemini', brandField: 'provider' };
    expect(resolveNodeBrand(node, {})).toBe('gemini');
    expect(resolveNodeBrand(node, { provider: { kind: 'literal', value: '' } })).toBe('gemini');
    expect(resolveNodeBrand(node, { provider: { kind: 'literal', value: 7 } })).toBe('gemini');
    expect(
      resolveNodeBrand(node, {
        provider: { kind: 'binding', fromNode: 'pick', path: 'choice' },
      }),
    ).toBe('gemini');
  });
});

describe('controlFor', () => {
  it('lets a hint win over inference', () => {
    expect(controlFor({ type: 'string', 'x-ui': { control: 'code' } })).toBe('code');
  });

  it('infers from the schema when there is no hint', () => {
    expect(controlFor({ type: 'boolean' })).toBe('checkbox');
    expect(controlFor({ type: 'integer' })).toBe('number');
    expect(controlFor({ type: 'string', enum: ['a', 'b'] })).toBe('select');
    expect(controlFor({ type: 'string', enum: Array.from({ length: 13 }, (_, i) => `v${i}`) })).toBe('searchable-select');
    expect(controlFor({ type: 'string', maxLength: 4000 })).toBe('textarea');
    expect(controlFor({ type: 'string', format: 'uri' })).toBe('url');
    expect(controlFor({ type: 'string' })).toBe('text');
  });

  it('falls back to inference on a malformed hint', () => {
    expect(controlFor({ type: 'boolean', 'x-ui': { control: 'nope' } })).toBe('checkbox');
  });
});

describe('humanize', () => {
  it('reads a field name as a label', () => {
    expect(humanize('maxRedirects')).toBe('Max Redirects');
    expect(humanize('output_count')).toBe('Output count');
  });
});
