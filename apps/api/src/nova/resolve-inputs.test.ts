import { describe, expect, it } from 'vitest';
import type { CredentialDto } from '@homelab/shared';
import { applyAnswers, resolveInputs } from './resolve-inputs.js';

/**
 * What Nova fills in by itself, and what it puts to the operator instead.
 *
 * The cases are the ones that made every run a question: one connected
 * channel that the model still asked about, an id the model invented, and a
 * default the dashboard's form applied but a Nova graph never did.
 */

function account(id: string, type: string, extra: Partial<CredentialDto> = {}): CredentialDto {
  return {
    id,
    name: `Account ${id}`,
    type,
    description: null,
    category: null,
    hint: 'abcd1234',
    secretFields: [],
    metadata: {},
    status: 'OK',
    lastTestedAt: null,
    lastTestError: null,
    lastUsedAt: null,
    poolSlots: 1,
    poolLanes: null,
    bannedAt: null,
    banReason: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...extra,
  };
}

const SCHEMA = {
  type: 'object',
  required: ['account', 'privacy', 'title'],
  properties: {
    account: { type: 'string', 'x-ui': { control: 'credential', credentialType: 'google-youtube', label: 'YouTube account' } },
    privacy: { type: 'string', enum: ['public', 'unlisted', 'private'] },
    title: { type: 'string' },
    madeForKids: { type: 'boolean', default: false },
    steps: { type: 'number', minimum: 1 },
  },
};

function resolve(accounts: CredentialDto[], input: Record<string, unknown>, shape: 'plain' | 'literal' = 'plain') {
  return resolveInputs({
    toolId: 'youtube.publish',
    toolName: 'Publish to YouTube',
    schema: SCHEMA,
    input,
    shape,
    credentialsOfType: (type) => accounts.filter((row) => row.type === type),
  });
}

describe('resolveInputs', () => {
  it('fills the only account of the type without asking', () => {
    const result = resolve([account('c1', 'google-youtube'), account('x', 'groq')], { privacy: 'public', title: 't' });
    expect(result.input.account).toBe('c1');
    expect(result.pending).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('puts several accounts to the operator as options', () => {
    const result = resolve(
      [account('c1', 'google-youtube', { metadata: { accountHandle: '@toon' } }), account('c2', 'google-youtube')],
      { privacy: 'public', title: 't' },
    );
    expect(result.input.account).toBeUndefined();
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]).toMatchObject({ field: 'account', label: 'YouTube account' });
    expect(result.pending[0]!.options.map((option) => option.value)).toEqual(['c1', 'c2']);
    expect(result.pending[0]!.options[0]!.detail).toBe('@toon');
  });

  it('is an error when a required account type has nothing connected', () => {
    const result = resolve([], { privacy: 'public', title: 't' });
    expect(result.errors[0]).toMatch(/Settings → Integrations/);
  });

  it('treats an id the model invented as unset', () => {
    const result = resolve([account('c1', 'google-youtube')], { account: 'cred_made_up', privacy: 'public', title: 't' });
    expect(result.input.account).toBe('c1');
  });

  it('keeps a real account the model chose', () => {
    const result = resolve(
      [account('c1', 'google-youtube'), account('c2', 'google-youtube')],
      { account: 'c2', privacy: 'public', title: 't' },
    );
    expect(result.input.account).toBe('c2');
    expect(result.pending).toEqual([]);
  });

  it('applies an explicit default, and never seeds from a minimum', () => {
    const result = resolve([account('c1', 'google-youtube')], { privacy: 'public', title: 't' });
    expect(result.input.madeForKids).toBe(false);
    expect('steps' in result.input).toBe(false);
  });

  it('asks for a required closed set left unset, and leaves free text to the validator', () => {
    const result = resolve([account('c1', 'google-youtube')], {});
    expect(result.pending.map((field) => field.field)).toEqual(['privacy']);
    expect('title' in result.input).toBe(false);
  });

  it('writes literals for a workflow node and counts a binding as set', () => {
    const result = resolve(
      [account('c1', 'google-youtube')],
      { title: { kind: 'binding', fromNode: 'idea', path: 'title' }, privacy: { kind: 'literal', value: 'public' } },
      'literal',
    );
    expect(result.input.account).toEqual({ kind: 'literal', value: 'c1' });
    expect(result.input.madeForKids).toEqual({ kind: 'literal', value: false });
    expect(result.pending).toEqual([]);
  });

  it('leaves an optional account field to the pool instead of asking', () => {
    const result = resolveInputs({
      toolId: 'antigravity.chat',
      toolName: 'Antigravity chat',
      schema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string' },
          credentialId: { type: 'string', 'x-ui': { control: 'credential', credentialType: 'antigravity' } },
        },
      },
      input: { prompt: 'news' },
      shape: 'plain',
      credentialsOfType: () => [account('a1', 'antigravity'), account('a2', 'antigravity')],
    });
    expect(result.pending).toEqual([]);
    expect(result.input.credentialId).toBeUndefined();
  });
});

describe('applyAnswers', () => {
  it('writes only a value that was offered', () => {
    const { pending, input } = resolve(
      [account('c1', 'google-youtube'), account('c2', 'google-youtube')],
      { privacy: 'public', title: 't' },
    );
    expect(applyAnswers(input, pending, { account: 'c2' }, 'plain').account).toBe('c2');
    expect(applyAnswers(input, pending, { account: 'forged' }, 'plain').account).toBeUndefined();
  });
});
