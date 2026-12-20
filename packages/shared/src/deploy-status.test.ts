import { describe, expect, it } from 'vitest';
import { deployElapsed, deployToShow, DEPLOY_RESULT_SHOWN_MS, DEPLOY_STALE_MS } from './deploy-status.js';

const at = (iso: string) => Date.parse(iso);
const running = { state: 'running', step: 'Building api', services: ['api', 'worker'], from: 'abc1234', to: 'def5678', startedAt: '2026-10-03T13:24:00Z', updatedAt: '2026-10-03T13:26:00Z', finishedAt: null };

describe('deployToShow', () => {
  it('shows a running deploy, and gives up on one that went quiet', () => {
    expect(deployToShow(running, at('2026-10-03T13:30:00Z'))?.step).toBe('Building api');
    expect(deployToShow(running, at('2026-10-03T13:26:00Z') + DEPLOY_STALE_MS + 1)).toBeNull();
  });

  it('shows a finished deploy for two minutes, then the gauges again', () => {
    const done = { ...running, state: 'succeeded', step: 'Deployed', finishedAt: '2026-10-03T13:36:00Z', updatedAt: '2026-10-03T13:36:00Z' };
    expect(deployToShow(done, at('2026-10-03T13:37:00Z'))?.state).toBe('succeeded');
    expect(deployToShow(done, at('2026-10-03T13:36:00Z') + DEPLOY_RESULT_SHOWN_MS + 1)).toBeNull();
  });

  it('ignores a row that is not a deploy status', () => {
    expect(deployToShow(null, Date.now())).toBeNull();
    expect(deployToShow({ state: 'maybe' }, Date.now())).toBeNull();
  });
});

describe('deployElapsed', () => {
  it('counts from the start to now, or to the end', () => {
    expect(deployElapsed(running, at('2026-10-03T13:28:12Z'))).toBe('4m 12s');
    expect(deployElapsed({ startedAt: '2026-10-03T13:24:00Z', finishedAt: '2026-10-03T13:24:40Z' }, Date.now())).toBe('40s');
  });
});
