import { describe, expect, it } from 'vitest';
import { progressStateFor } from './progress.js';

describe('progressStateFor', () => {
  it('is indeterminate while running with nothing reported', () => {
    const { state } = progressStateFor({ status: 'RUNNING', progress: 0 });
    expect(state).toEqual({ mode: 'indeterminate' });
  });

  it('becomes determinate as soon as the tool reports something', () => {
    const { state } = progressStateFor({ status: 'RUNNING', progress: 30 });
    expect(state).toEqual({ mode: 'determinate', percentage: 30 });
  });

  it('never shows 100 until the job has actually completed', () => {
    // The failure this guards: a tool reporting its last milestone as 100 and
    // then throwing, leaving a full green bar over a failed job.
    const running = progressStateFor({ status: 'RUNNING', progress: 99 });
    expect(running.state).toEqual({ mode: 'determinate', percentage: 99 });

    const done = progressStateFor({ status: 'COMPLETED', progress: 40 });
    expect(done.state).toEqual({ mode: 'determinate', percentage: 100 });
  });

  it('freezes a failed job where it stopped', () => {
    const { state } = progressStateFor({ status: 'FAILED', progress: 43 });
    expect(state).toEqual({ mode: 'determinate', percentage: 43 });
  });

  it('freezes a cancelled job too', () => {
    const { state } = progressStateFor({ status: 'CANCELLED', progress: 12 });
    expect(state).toEqual({ mode: 'determinate', percentage: 12 });
  });

  it('shows a queued job at zero with the scheduler’s reason', () => {
    const result = progressStateFor({
      status: 'QUEUED',
      progress: 0,
      blockedReason: 'waiting for 8,000 MB VRAM (0 MB free)',
    });
    expect(result.state).toEqual({ mode: 'determinate', percentage: 0 });
    expect(result.caption).toBe('waiting for 8,000 MB VRAM (0 MB free)');
    expect(result.retrying).toBe(false);
  });

  it('recognises a retry from the blocked reason, since there is no RETRYING status', () => {
    const result = progressStateFor({
      status: 'QUEUED',
      progress: 60,
      blockedReason: 'retrying in 8s after: Kaggle rate limited this account',
    });
    expect(result.retrying).toBe(true);
    expect(result.state).toEqual({ mode: 'indeterminate' });
  });

  it('clamps a tool that reports nonsense', () => {
    expect(progressStateFor({ status: 'RUNNING', progress: 480 }).state).toEqual({
      mode: 'determinate',
      percentage: 100,
    });
    expect(progressStateFor({ status: 'FAILED', progress: -20 }).state).toEqual({
      mode: 'determinate',
      percentage: 0,
    });
  });
});
