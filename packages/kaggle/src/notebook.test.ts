import { describe, expect, it } from 'vitest';
import { buildNotebook, kernelSlug, pythonStringLiteral, runMarker } from './notebook.js';

/**
 * The notebook is source code this repo writes and Kaggle executes, so the
 * tests that matter are the ones about *injection*: a prompt is arbitrary
 * operator text, and it ends up inside a Python file.
 */

describe('parameter injection', () => {
  it('survives quotes, newlines and backslashes in a prompt', () => {
    const nasty = 'a "quoted" \\ prompt\nwith a newline';
    const notebook = buildNotebook({ prompt: nasty }, 'pass');
    const source = notebook.cells[0]!.source.join('');

    // The literal must not contain a raw newline — that would end the Python
    // statement and everything after it would be executed as code.
    const literal = source.slice(source.indexOf('json.loads('));
    expect(literal).not.toMatch(/\n.*"with a newline/);
    expect(JSON.parse(JSON.parse(literal.slice(11, literal.lastIndexOf(')'))))).toEqual({
      prompt: nasty,
    });
  });

  it('cannot be closed out by a prompt that looks like code', () => {
    // The classic shape: end the string, run something, reopen it.
    const attack = '"); import os; os.system("id"); PARAMS = json.loads("{}';
    const source = buildNotebook({ prompt: attack }, 'pass').cells[0]!.source.join('');

    expect(source).not.toContain('os.system("id")');
    expect(source).toContain('\\"); import os');
  });

  it('round-trips every JSON type the nodes send', () => {
    const params = {
      prompt: 'hi',
      steps: 20,
      guidance_scale: 7.5,
      seed: null,
      negative_prompt: undefined,
      flag: true,
    };
    const source = buildNotebook(params, 'pass').cells[0]!.source.join('');
    const literal = source.slice(source.indexOf('json.loads(') + 11, source.lastIndexOf(')'));

    // `undefined` is dropped by JSON.stringify, which is what we want: an
    // unset optional must not arrive as a key the notebook then reads.
    expect(JSON.parse(JSON.parse(literal))).toEqual({
      prompt: 'hi',
      steps: 20,
      guidance_scale: 7.5,
      seed: null,
      flag: true,
    });
  });
});

describe('notebook shape', () => {
  it('is a valid nbformat 4 document with the body second', () => {
    const notebook = buildNotebook({ a: 1 }, 'print("hello")');
    expect(notebook.nbformat).toBe(4);
    expect(notebook.cells).toHaveLength(2);
    expect(notebook.cells[1]!.source.join('')).toBe('print("hello")');
    expect(notebook.cells.every((cell) => cell.cell_type === 'code')).toBe(true);
  });

  it('keeps newlines on every line but the last, as Jupyter stores them', () => {
    const cell = buildNotebook({}, 'one\ntwo\nthree').cells[1]!;
    expect(cell.source).toEqual(['one\n', 'two\n', 'three']);
  });

  it('serialises to JSON Kaggle will accept', () => {
    expect(() => JSON.parse(JSON.stringify(buildNotebook({ x: 'y' }, 'pass')))).not.toThrow();
  });
});

/**
 * The run marker.
 *
 * One kernel per kind is reused for every run, and Kaggle's status and output
 * endpoints answer for the kernel rather than for a version — so the log is the
 * only thing that says which run produced the files on it.
 */
describe('the run marker', () => {
  it('is printed before anything else, so a failed install still identifies the run', () => {
    const notebook = buildNotebook({ prompt: 'hi' }, 'pass', {
      pip: ['diffusers==0.40.0'],
      runId: 'abc-123',
    });

    expect(notebook.cells[0]!.source.join('')).toBe('print("homelab-run-id:abc-123", flush=True)');
    // Still ahead of the installs, which is the point: a run whose pip step
    // dies must not be indistinguishable from one Kaggle never started.
    expect(notebook.cells[1]!.source.join('')).toContain('diffusers==0.40.0');
  });

  it('is absent when no run id is given, so the renderer stays pure', () => {
    expect(buildNotebook({}, 'pass').cells).toHaveLength(2);
  });

  it('agrees with what the executor greps for', () => {
    const source = buildNotebook({}, 'pass', { runId: 'xyz' }).cells[0]!.source.join('');
    expect(source).toContain(runMarker('xyz'));
  });
});

describe('kernelSlug', () => {
  it('is stable across runs, so the account holds one kernel per kind', () => {
    // Not per-job. Kaggle's REST API exposes no working kernel-delete, so
    // unique slugs would accumulate forever with nothing able to clean them
    // up. Each run pushes a new version of the same kernel instead.
    expect(kernelSlug('image')).toBe(kernelSlug('image'));
    expect(kernelSlug('image')).toBe('homelab-image');
  });

  it('separates the three kinds of work', () => {
    const slugs = ['image', 'video', 'tts'].map(kernelSlug);
    expect(new Set(slugs).size).toBe(3);
  });

  it('produces a slug Kaggle accepts — lowercase, dashes, long enough', () => {
    // Kaggle derives the slug from the title and refuses a title under five
    // characters, which is what the prefix guarantees.
    for (const slug of ['image', 'video', 'tts'].map(kernelSlug)) {
      expect(slug).toMatch(/^[a-z0-9-]+$/);
      expect(slug.length).toBeGreaterThanOrEqual(5);
    }
  });
});

describe('pythonStringLiteral', () => {
  it('escapes what would otherwise terminate the literal', () => {
    expect(pythonStringLiteral('say "hi"')).toBe('"say \\"hi\\""');
    expect(pythonStringLiteral('back\\slash')).toBe('"back\\\\slash"');
    expect(pythonStringLiteral('line\nbreak')).toBe('"line\\nbreak"');
  });
});

/**
 * The dependency cell.
 *
 * This exists because the first video template imported `CogVideoXPipeline`
 * from whatever `diffusers` Kaggle's base image happened to carry, and the
 * node shipped without ever having run. What is pinned matters less than that
 * *something* is, and that it runs before the body.
 */
describe('the dependency cell', () => {
  it('is absent when an adapter declares nothing', () => {
    const notebook = buildNotebook({ prompt: 'hi' }, 'pass');
    expect(notebook.cells).toHaveLength(2);
  });

  it('runs first, before the parameters and the body', () => {
    const notebook = buildNotebook({ prompt: 'hi' }, 'pass', { pip: ['kokoro==0.9.4'] });

    expect(notebook.cells).toHaveLength(3);
    const first = notebook.cells[0]!.source.join('');
    expect(first).toContain('kokoro==0.9.4');
    // Ordering is the whole point: an install after the import is no install.
    expect(notebook.cells[1]!.source.join('')).toContain('PARAMS = json.loads(');
    expect(notebook.cells[2]!.source.join('')).toContain('pass');
  });

  it('installs through subprocess, not an IPython magic', () => {
    const source = buildNotebook({}, 'pass', { pip: ['diffusers==0.40.0'] }).cells[0]!.source.join(
      '',
    );

    expect(source).toContain("subprocess.run([sys.executable, '-m', 'pip', 'install'");
    expect(source).not.toContain('!pip');
  });

  it('installs apt packages before pip ones, for a native dependency', () => {
    const source = buildNotebook({}, 'pass', {
      pip: ['kokoro==0.9.4'],
      apt: ['espeak-ng'],
    }).cells[0]!.source.join('');

    expect(source.indexOf('apt-get')).toBeLessThan(source.indexOf("'-m', 'pip'"));
    expect(source).toContain('espeak-ng');
  });

  it('escapes a requirement the way it escapes a prompt', () => {
    // Requirements are ours, not the operator's, but they land in the same
    // file as executable text and are given the same treatment.
    const source = buildNotebook({}, 'pass', {
      pip: ['a"; import os; os.system("id")'],
    }).cells[0]!.source.join('');

    expect(source).not.toContain('os.system("id")');
  });
});
