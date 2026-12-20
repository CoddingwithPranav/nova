import { describe, expect, it } from 'vitest';
import {
  createJobSchema,
  isTerminalStatus,
  JOB_STATUSES,
  jobStatusSchema,
  listJobsQuerySchema,
} from './job.js';

describe('job status', () => {
  it('covers exactly the seven states the worker and Prisma agree on', () => {
    // This list exists in three places — here, the Prisma enum, and
    // STATE_STYLES in the dashboard — and all three must move together.
    expect(JOB_STATUSES).toEqual([
      'QUEUED',
      'RESERVED',
      'RUNNING',
      'WAITING',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
    ]);
  });

  it('does not treat waiting for a person as finished', () => {
    // A WAITING job is parked at an approval gate and will run once decided,
    // so anything that polls until terminal must keep polling.
    expect(isTerminalStatus('WAITING')).toBe(false);
  });

  it('treats only finished states as terminal', () => {
    expect(isTerminalStatus('COMPLETED')).toBe(true);
    expect(isTerminalStatus('FAILED')).toBe(true);
    expect(isTerminalStatus('CANCELLED')).toBe(true);
    expect(isTerminalStatus('QUEUED')).toBe(false);
    // RESERVED holds the job's resources but nothing has run yet, so it is
    // still very much in flight.
    expect(isTerminalStatus('RESERVED')).toBe(false);
    expect(isTerminalStatus('RUNNING')).toBe(false);
  });

  it('rejects a status outside the enum', () => {
    expect(jobStatusSchema.safeParse('PAUSED').success).toBe(false);
  });
});

describe('createJobSchema', () => {
  it('requires a tool id', () => {
    expect(createJobSchema.safeParse({ input: {} }).success).toBe(false);
    expect(createJobSchema.safeParse({ toolId: '', input: {} }).success).toBe(false);
  });

  it('accepts any input shape — the tool validates it a second time', () => {
    expect(createJobSchema.safeParse({ toolId: 'echo', input: { a: 1 } }).success).toBe(true);
  });

  it('bounds priority to the queue range', () => {
    expect(createJobSchema.safeParse({ toolId: 'echo', input: {}, priority: 11 }).success).toBe(false);
  });
});

describe('listJobsQuerySchema', () => {
  it('coerces take from a query string and defaults it', () => {
    expect(listJobsQuerySchema.parse({})).toMatchObject({ take: 50 });
    expect(listJobsQuerySchema.parse({ take: '25' })).toMatchObject({ take: 25 });
  });

  it('caps take so one request cannot pull the whole table', () => {
    expect(listJobsQuerySchema.safeParse({ take: '5000' }).success).toBe(false);
  });
});
