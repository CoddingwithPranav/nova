import { describe, expect, it } from 'vitest';
import { hasExtras, isToolResult, toolResult, unwrapToolResult } from './node-result.js';

describe('unwrapToolResult — backward compatibility', () => {
  it('passes a bare output straight through', () => {
    // Every tool written before the envelope existed takes this path, and its
    // behaviour must be byte-identical.
    expect(unwrapToolResult({ temperature: 21 })).toEqual({
      output: { temperature: 21 },
      extras: {},
    });
  });

  it('passes through primitives, arrays and null', () => {
    expect(unwrapToolResult('text').output).toBe('text');
    expect(unwrapToolResult([1, 2]).output).toEqual([1, 2]);
    expect(unwrapToolResult(null).output).toBeNull();
    expect(unwrapToolResult(undefined).output).toBeUndefined();
  });

  it('does NOT unwrap an output that merely has an "output" key', () => {
    // The case the marker exists for. A formatter whose genuine output is
    // { output: '...' } must keep its own shape, or its bindings break.
    const genuine = { output: 'rendered html', encoding: 'utf8' };
    expect(isToolResult(genuine)).toBe(false);
    expect(unwrapToolResult(genuine).output).toEqual(genuine);
  });
});

describe('unwrapToolResult — the envelope', () => {
  it('separates the bindable output from the display detail', () => {
    const wrapped = toolResult(
      { status: 200, body: { ok: true } },
      { metadata: { contentType: 'application/json' }, metrics: { durationMs: 143, bytes: 22 } },
    );

    const { output, extras } = unwrapToolResult(wrapped);
    expect(output).toEqual({ status: 200, body: { ok: true } });
    expect(extras.metadata).toEqual({ contentType: 'application/json' });
    expect(extras.metrics).toEqual({ durationMs: 143, bytes: 22 });
  });

  it('leaves no marker on the output a downstream node binds to', () => {
    const { output } = unwrapToolResult(toolResult({ a: 1 }, { metrics: { n: 1 } }));
    expect(JSON.stringify(output)).not.toContain('__toolResult');
  });

  it('carries log lines and defaults their level', () => {
    const { extras } = unwrapToolResult(
      toolResult('done', { logs: [{ message: 'redirected once' }] }),
    );
    expect(extras.logs).toEqual([{ level: 'INFO', message: 'redirected once' }]);
  });

  it('keeps an envelope with no extras as an empty extras object', () => {
    expect(unwrapToolResult(toolResult({ a: 1 }))).toEqual({ output: { a: 1 }, extras: {} });
  });

  it('drops malformed extras rather than failing the job', () => {
    // Presentation detail must never be able to fail work that succeeded.
    const broken = { __toolResult: true, output: { a: 1 }, metrics: { bad: 'not a number' } };
    const { output, extras } = unwrapToolResult(broken);
    expect(output).toEqual({ a: 1 });
    expect(extras).toEqual({});
  });

  it('survives an output that is itself null or a primitive', () => {
    expect(unwrapToolResult(toolResult(null, { metrics: { n: 0 } })).output).toBeNull();
    expect(unwrapToolResult(toolResult(42)).output).toBe(42);
  });
});

describe('hasExtras', () => {
  it('is false for nothing, and for empty collections', () => {
    // Drives whether the run view renders a section at all: empty sections are
    // worse than absent ones.
    expect(hasExtras(null)).toBe(false);
    expect(hasExtras({})).toBe(false);
    expect(hasExtras({ metadata: {}, metrics: {}, logs: [] })).toBe(false);
  });

  it('is true as soon as any one of them has content', () => {
    expect(hasExtras({ metadata: { a: 1 } })).toBe(true);
    expect(hasExtras({ metrics: { a: 1 } })).toBe(true);
    expect(hasExtras({ logs: [{ level: 'INFO', message: 'x' }] })).toBe(true);
  });
});
