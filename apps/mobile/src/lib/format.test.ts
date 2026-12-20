import { bytes, compactNumber, delta, duration, humanize, percent, relativeTime, untilTime } from './format';

describe('format', () => {
  it('compacts numbers', () => {
    expect(compactNumber(999)).toBe('999');
    expect(compactNumber(1_234)).toBe('1.2K');
    expect(compactNumber(12_345_678)).toBe('12.3M');
    expect(compactNumber(250_000)).toBe('250K');
    expect(compactNumber(null)).toBe('—');
  });

  it('prints sizes', () => {
    expect(bytes(512)).toBe('512 B');
    expect(bytes(1536)).toBe('1.5 KB');
    expect(bytes(50 * 1024 * 1024)).toBe('50 MB');
  });

  it('prints change against the previous period', () => {
    expect(delta(120, 100)).toEqual({ label: '+20%', direction: 'up' });
    expect(delta(80, 100)).toEqual({ label: '−20%', direction: 'down' });
    expect(delta(5, 0)).toEqual({ label: 'new', direction: 'up' });
    expect(delta(0, 0).direction).toBe('flat');
  });

  it('prints times', () => {
    const now = Date.parse('2026-09-26T12:00:00Z');
    expect(relativeTime('2026-09-26T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2026-09-26T11:30:00Z', now)).toBe('30m ago');
    expect(relativeTime('2026-09-25T12:00:00Z', now)).toBe('1d ago');
    expect(duration(1500)).toBe('1.5s');
    expect(duration(125_000)).toBe('2m 5s');
    expect(percent(0.0412)).toBe('4.1%');
  });

  it('counts down to a future moment', () => {
    const now = Date.parse('2026-09-26T12:00:00Z');
    expect(untilTime('2026-09-26T12:30:00Z', now)).toBe('in 30m');
    expect(untilTime('2026-09-27T06:00:00Z', now)).toBe('in 18h');
    expect(untilTime('2026-09-26T11:00:00Z', now)).toBe('now');
  });

  it('humanizes tool names', () => {
    expect(humanize('run_workflow')).toBe('Run workflow');
    expect(humanize('apiwrapper.flow.video')).toBe('Apiwrapper flow video');
  });
});
