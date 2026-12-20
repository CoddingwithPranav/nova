import { describe, expect, it } from 'vitest';
import { nodesUsingCredential, nodesUsingTool } from './graph-usage.js';

/** The credential-typed fields of the tools these graphs use. */
const credentialFields = (toolId: string): ReadonlySet<string> =>
  new Set(
    toolId === 'youtube.publish' || toolId === 'youtube.stats'
      ? ['account']
      : toolId === 'facebook.publish'
        ? ['account']
        : [],
  );

const graph = (nodes: unknown[]) => ({ version: 1, nodes, edges: [] });

const node = (id: string, toolId: string, inputs: Record<string, unknown> = {}) => ({
  id,
  toolId,
  position: { x: 0, y: 0 },
  inputs,
});

const literal = (value: unknown) => ({ kind: 'literal', value });

describe('nodesUsingTool', () => {
  it('finds every node running the tool, in graph order', () => {
    const g = graph([
      node('a', 'youtube.publish'),
      node('b', 'idea.generate'),
      node('c', 'youtube.publish'),
    ]);
    expect(nodesUsingTool(g, 'youtube.publish')).toEqual(['a', 'c']);
  });

  it('is empty when no node runs it', () => {
    expect(nodesUsingTool(graph([node('a', 'idea.generate')]), 'youtube.publish')).toEqual([]);
  });

  it('does not match a tool id that merely shares a prefix', () => {
    const g = graph([node('a', 'youtube.publish.draft'), node('b', 'youtube.publish')]);
    expect(nodesUsingTool(g, 'youtube.publish')).toEqual(['b']);
  });

  it('survives a graph shape it does not recognise', () => {
    expect(nodesUsingTool(null, 'x')).toEqual([]);
    expect(nodesUsingTool({ nodes: 'not an array' }, 'x')).toEqual([]);
    expect(nodesUsingTool(graph([{ noIdHere: true }]), 'x')).toEqual([]);
  });
});

describe('nodesUsingCredential', () => {
  it('finds a credential named as a literal on a credential-typed field', () => {
    const g = graph([node('a', 'youtube.publish', { account: literal('cred-1') })]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual(['a']);
  });

  it('ignores the same string on a field that is not credential-typed', () => {
    // The substring match this replaces reported this as a usage.
    const g = graph([node('a', 'youtube.publish', { title: literal('cred-1') })]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual([]);
  });

  it('ignores a different credential on the right field', () => {
    const g = graph([node('a', 'youtube.publish', { account: literal('cred-2') })]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual([]);
  });

  it('does not match a credential id embedded in a longer string', () => {
    const g = graph([node('a', 'youtube.publish', { account: literal('cred-10') })]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual([]);
  });

  it('finds every node across several tools', () => {
    const g = graph([
      node('a', 'youtube.publish', { account: literal('cred-1') }),
      node('b', 'facebook.publish', { account: literal('cred-9') }),
      node('c', 'youtube.stats', { account: literal('cred-1') }),
    ]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual(['a', 'c']);
  });

  it('reads a bare string as a literal, which older graphs stored', () => {
    const g = graph([node('a', 'youtube.publish', { account: 'cred-1' })]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual(['a']);
  });

  it('ignores a binding: a credential field may never be one', () => {
    const g = graph([
      node('a', 'youtube.publish', { account: { kind: 'binding', fromNode: 'cred-1', path: 'x' } }),
    ]);
    expect(nodesUsingCredential(g, 'cred-1', credentialFields)).toEqual([]);
  });

  it('survives a graph shape it does not recognise', () => {
    expect(nodesUsingCredential(null, 'cred-1', credentialFields)).toEqual([]);
    expect(nodesUsingCredential(graph([{ id: 'a' }]), 'cred-1', credentialFields)).toEqual([]);
  });
});
