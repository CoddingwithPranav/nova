import { describe, expect, it } from 'vitest';
import type { NodeInputBinding, WorkflowNode } from '@homelab/shared';
import { BindingResolutionError, outputPaths, readPath, resolveNodeInput } from './resolve.js';

const node = (inputs: Parameters<typeof resolveNodeInput>[0]['inputs']) => ({
  id: 'n1',
  toolId: 'logger',
  position: { x: 0, y: 0 },
  inputs,
});

describe('resolveNodeInput', () => {
  it('passes literals through', () => {
    const input = resolveNodeInput(node({ city: { kind: 'literal', value: 'Berlin' } }), {});
    expect(input).toEqual({ city: 'Berlin' });
  });

  it('reads a bound value from an upstream output', () => {
    const input = resolveNodeInput(
      node({ temp: { kind: 'binding', fromNode: 'w', path: 'current.temperature' } }),
      { w: { current: { temperature: 21.5 } } },
    );
    expect(input).toEqual({ temp: 21.5 });
  });

  it('omits an empty literal so the tool default applies', () => {
    const input = resolveNodeInput(node({ units: { kind: 'literal', value: '' } }), {});
    expect(input).toEqual({});
  });

  it('keeps a literal false rather than treating it as unset', () => {
    const input = resolveNodeInput(node({ save: { kind: 'literal', value: false } }), {});
    expect(input).toEqual({ save: false });
  });

  it('fails loudly when the upstream node produced nothing', () => {
    expect(() =>
      resolveNodeInput(node({ x: { kind: 'binding', fromNode: 'ghost', path: 'a' } }), {}),
    ).toThrow(BindingResolutionError);
  });

  it('fails loudly when the path is missing from a present output', () => {
    expect(() =>
      resolveNodeInput(node({ x: { kind: 'binding', fromNode: 'w', path: 'nope' } }), { w: {} }),
    ).toThrow(/was not present/);
  });
});

describe('readPath', () => {
  it('indexes into arrays', () => {
    expect(readPath({ items: [{ id: 'a' }, { id: 'b' }] }, 'items.1.id')).toBe('b');
  });

  it('returns undefined rather than throwing on a bad path', () => {
    expect(readPath({ a: 1 }, 'a.b.c')).toBeUndefined();
    expect(readPath(null, 'a')).toBeUndefined();
  });
});

describe('outputPaths', () => {
  it('lists leaves and the objects containing them', () => {
    const paths = outputPaths({
      type: 'object',
      properties: {
        temperature: { type: 'number' },
        location: { type: 'object', properties: { name: { type: 'string' } } },
      },
    });
    expect(paths).toEqual(['temperature', 'location', 'location.name']);
  });
});

describe('list bindings', () => {
  const mediaNode = (inputs: Record<string, NodeInputBinding>): WorkflowNode => ({
    id: 'ffmpeg',
    toolId: 'ffmpeg',
    position: { x: 0, y: 0 },
    inputs,
  });

  const outputs = {
    clip: { file: { artifactId: 'a1', filename: 'broll.mp4' } },
    narration: { file: { artifactId: 'a2', filename: 'voice.mp3' } },
  };

  it('assembles one array from several nodes', () => {
    // The case this exists for: no single path yields both the video and the
    // audio, because they come from different nodes.
    const resolved = resolveNodeInput(
      mediaNode({
        files: {
          kind: 'list',
          items: [
            { kind: 'binding', fromNode: 'clip', path: 'file' },
            { kind: 'binding', fromNode: 'narration', path: 'file' },
          ],
        },
      }),
      outputs,
    );

    expect(resolved['files']).toEqual([
      { artifactId: 'a1', filename: 'broll.mp4' },
      { artifactId: 'a2', filename: 'voice.mp3' },
    ]);
  });

  it('keeps the order the operator arranged', () => {
    // Load-bearing: `replaceAudio` takes the video first, and swapping them
    // produces a silent video rather than an error.
    const resolved = resolveNodeInput(
      mediaNode({
        files: {
          kind: 'list',
          items: [
            { kind: 'binding', fromNode: 'narration', path: 'file' },
            { kind: 'binding', fromNode: 'clip', path: 'file' },
          ],
        },
      }),
      outputs,
    );
    expect((resolved['files'] as Array<{ artifactId: string }>)[0]?.artifactId).toBe('a2');
  });

  it('mixes literals with references', () => {
    const resolved = resolveNodeInput(
      mediaNode({
        files: {
          kind: 'list',
          items: [
            { kind: 'literal', value: 'a-fixed-id' },
            { kind: 'binding', fromNode: 'clip', path: 'file' },
          ],
        },
      }),
      outputs,
    );
    expect((resolved['files'] as unknown[])[0]).toBe('a-fixed-id');
  });

  it('produces an empty array rather than nothing', () => {
    // An absent field falls back to the tool's own default; an empty list is a
    // deliberate "no items", and the two must not be confused.
    expect(
      resolveNodeInput(mediaNode({ files: { kind: 'list', items: [] } }), outputs)['files'],
    ).toEqual([]);
  });

  it('names the item that could not be read', () => {
    const failing = () =>
      resolveNodeInput(
        mediaNode({
          files: {
            kind: 'list',
            items: [{ kind: 'binding', fromNode: 'clip', path: 'nope' }],
          },
        }),
        outputs,
      );

    expect(failing).toThrow(BindingResolutionError);
    expect(failing).toThrow(/clip\.nope/);
  });

  it('fails when a listed node produced no output at all', () => {
    expect(() =>
      resolveNodeInput(
        mediaNode({
          files: {
            kind: 'list',
            items: [{ kind: 'binding', fromNode: 'missing', path: 'file' }],
          },
        }),
        outputs,
      ),
    ).toThrow(/produced no output/);
  });
});
