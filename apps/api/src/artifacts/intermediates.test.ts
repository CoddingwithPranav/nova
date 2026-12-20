import { describe, expect, it } from 'vitest';
import { attachmentIdsOf, expiresAtOf, fileRefsIn, gateFiles, inBin, selectIntermediates, type IntermediateCandidate } from './intermediates.js';

const NOW = new Date('2026-09-14T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const DAY = 24 * 60;

function file(overrides: Partial<IntermediateCandidate> & Pick<IntermediateCandidate, 'id'>): IntermediateCandidate {
  return { final: false, kept: false, runId: 'run', runStatus: 'COMPLETED', finishedAt: ago(60), test: false, ...overrides };
}

const context = (overrides: { runsWithFinals?: string[]; protectedIds?: string[] } = {}) => ({
  now: NOW,
  runsWithFinals: new Set(overrides.runsWithFinals ?? ['run']),
  protectedIds: new Set(overrides.protectedIds ?? []),
});

describe('selectIntermediates', () => {
  it('deletes a completed run\'s steps and keeps what reached its review', () => {
    const files = [
      file({ id: 'scene-1' }),
      file({ id: 'last-frame-1' }),
      file({ id: 'final-video', final: true }),
      file({ id: 'thumbnail', final: true }),
    ];
    expect(selectIntermediates(files, context())).toEqual(['scene-1', 'last-frame-1']);
  });

  it('keeps everything from a run that had no review or publisher', () => {
    // A download or a screenshot workflow: its outputs are the result.
    expect(selectIntermediates([file({ id: 'download' })], context({ runsWithFinals: [] }))).toEqual([]);
  });

  it('waits ten minutes after a run completes', () => {
    expect(selectIntermediates([file({ id: 'fresh', finishedAt: ago(5) })], context())).toEqual([]);
  });

  it('keeps a failed or cancelled run\'s files in the Bin for a day, unless kept', () => {
    const failed = (id: string, minutes: number, kept = false) => file({ id, runStatus: 'FAILED', finishedAt: ago(minutes), kept });
    expect(
      selectIntermediates([failed('recent', 23 * 60), failed('old', DAY + 60), failed('saved', 3 * DAY, true)], context({ runsWithFinals: [] })),
    ).toEqual(['old']);
    expect(
      selectIntermediates([file({ id: 'cancelled', runStatus: 'CANCELLED', finishedAt: ago(DAY + 1) })], context()),
    ).toEqual(['cancelled']);
  });

  it('says when a Bin file goes, and which files are in the Bin at all', () => {
    const at = (file: Omit<IntermediateCandidate, 'id'>) => expiresAtOf(file)?.toISOString() ?? null;
    expect(at(file({ id: 'x', runStatus: 'FAILED', finishedAt: ago(60) }))).toBe('2026-09-15T11:00:00.000Z');
    expect(at(file({ id: 'x', runStatus: 'CANCELLED', finishedAt: ago(60), kept: true }))).toBeNull();
    expect(at(file({ id: 'x', runId: null, runStatus: null, test: true, finishedAt: ago(60) }))).toBe('2026-09-15T11:00:00.000Z');
    expect(at(file({ id: 'x' }))).toBeNull();
    expect(inBin(file({ id: 'x', runStatus: 'FAILED', finishedAt: ago(60) }))).toBe(true);
    expect(inBin(file({ id: 'x', runStatus: 'RUNNING', finishedAt: null }))).toBe(false);
  });

  it('never touches a run still going', () => {
    expect(selectIntermediates([file({ id: 'live', runStatus: 'RUNNING', finishedAt: null })], context())).toEqual([]);
  });

  it('keeps a node test\'s output for a day', () => {
    const test = (id: string, minutes: number) => file({ id, runId: null, runStatus: null, test: true, finishedAt: ago(minutes) });
    expect(selectIntermediates([test('today', 60), test('yesterday', DAY + 5)], context())).toEqual(['yesterday']);
  });

  it('never deletes what a published post or an approval still shows', () => {
    const files = [file({ id: 'posted-video' }), file({ id: 'attached' }), file({ id: 'step' })];
    expect(selectIntermediates(files, context({ protectedIds: ['posted-video', 'attached'] }))).toEqual(['step']);
  });
});

describe('attachmentIdsOf', () => {
  it('reads the stored shapes', () => {
    expect(attachmentIdsOf(['a', { artifactId: 'b' }, { id: 'c' }, 7, null])).toEqual(['a', 'b', 'c']);
    expect(attachmentIdsOf(null)).toEqual([]);
  });
});

describe('fileRefsIn', () => {
  it('reads the files a publisher was handed, and never a caption', () => {
    expect(
      fileRefsIn({
        video: { type: 'file', artifactId: 'film' },
        thumbnail: { artifactId: 'thumb' },
        files: [{ artifactId: 'a' }, 'not-an-id'],
        title: 'Aloo ki shaadi',
        account: 'cred_1',
      }),
    ).toEqual(['film', 'thumb', 'a']);
    expect(fileRefsIn(null)).toEqual([]);
  });
});

describe('gateFiles', () => {
  it('recovers an unmarked run\'s finals from what flowed into its review', () => {
    // scene1 → stitch → video → review ← thumb: the film and the thumbnail are
    // the result; the scene and the stitch are steps.
    const edges = [
      { source: 'scene1', target: 'stitch' },
      { source: 'stitch', target: 'video' },
      { source: 'video', target: 'review' },
      { source: 'thumb', target: 'review' },
    ];
    const outputs: Record<string, unknown> = {
      scene1: { video: { artifactId: 'scene-1' } },
      stitch: { file: { artifactId: 'stitched' } },
      video: { file: { artifactId: 'final-film' } },
      thumb: { image: { artifactId: 'thumb-1' } },
    };
    const files = gateFiles([{ runId: 'run', nodeId: 'review', resolvedInput: { title: 'Approve' }, edges }], (_, node) => outputs[node]);
    expect([...(files.get('run') ?? [])]).toEqual(['final-film', 'thumb-1']);
  });

  it('counts what a publisher was handed', () => {
    const files = gateFiles(
      [{ runId: 'run', nodeId: 'publish', resolvedInput: { video: { artifactId: 'film' } }, edges: [] }],
      () => undefined,
    );
    expect([...(files.get('run') ?? [])]).toEqual(['film']);
  });

  it('marks no run gated when its review was handed no files', () => {
    expect(gateFiles([{ runId: 'run', nodeId: 'review', resolvedInput: {}, edges: [] }], () => undefined).size).toBe(0);
  });
});
