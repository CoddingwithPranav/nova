import { describe, expect, it } from 'vitest';
import { keysToInvalidate } from './live-keys.js';

describe('keysToInvalidate', () => {
  it('takes the union of a burst, not the last event in it', () => {
    // The regression. A job finishing during a workflow run used to be
    // swallowed: the coalescing timer kept only the newest event's type, and
    // the workflow branch returned before reaching `artifacts` — so a file a
    // workflow node had just produced never appeared until a manual refresh.
    const keys = keysToInvalidate(['job.status', 'workflow.node']);

    expect(keys).toContain('artifacts');
    expect(keys).toContain('runs');
  });

  it('does not care what order the burst arrived in', () => {
    expect(keysToInvalidate(['workflow.node', 'job.status']).sort()).toEqual(
      keysToInvalidate(['job.status', 'workflow.node']).sort(),
    );
  });

  it('refreshes the Files page when a job completes', () => {
    // A finished job is the only way a new artifact comes into existence.
    expect(keysToInvalidate(['job.status'])).toContain('artifacts');
  });

  it('refreshes the worker pool as jobs start and stop', () => {
    // "Which account is busy" changes on exactly these transitions.
    expect(keysToInvalidate(['job.status'])).toContain('workers');
  });

  it('refreshes a single job\'s own detail view, not just the list', () => {
    // The Job page and the node test panel key their query singular
    // (`['job', id]`), which `'jobs'` does not prefix-match. Missing this key
    // meant a completed job's `output` never arrived there: the SSE handler
    // patches `status` into that cache entry directly, which stops the
    // terminal-status poll before the fetch that would have brought in the
    // real payload.
    expect(keysToInvalidate(['job.status'])).toContain('job');
    expect(keysToInvalidate(['job.progress'])).toContain('job');
  });

  it('keeps an unrelated event from refetching everything', () => {
    // Tool health fires on a timer for every registered tool. Invalidating
    // the world on it would mean a constant background refetch of the whole
    // dashboard.
    expect(keysToInvalidate(['tool.health'])).toEqual(['tools']);
    expect(keysToInvalidate(['resource.changed'])).toEqual(['resources']);
  });

  it('never repeats a key, however many events ask for it', () => {
    const keys = keysToInvalidate([
      'job.progress',
      'job.progress',
      'job.status',
      'workflow.node',
      'workflow.run',
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('asks for nothing when nothing happened', () => {
    expect(keysToInvalidate([])).toEqual([]);
  });
});
