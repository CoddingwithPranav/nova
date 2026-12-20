import { describe, expect, it } from 'vitest';
import { IDEAS_AVOID_MAX, hourIn, ideasResearchJobInput, linesWithin, nextDueAt, topicDue } from './ideas.js';
import { ideaNicheSchema, resolveLabSettings } from './lab-settings.js';

const section = { enabled: true, hourLocal: 6, timeZone: 'UTC' };
const topic = (extra: Record<string, unknown> = {}) => ideaNicheSchema.parse({ key: 'ai-news', label: 'AI news', niche: 'New AI tools people can use today', ...extra });
const at = (iso: string) => new Date(iso);

describe('topicDue', () => {
  it('waits for the hour, then runs once per cadence', () => {
    expect(topicDue(topic(), section, null, at('2026-09-27T05:59:00Z'))).toBe(false);
    expect(topicDue(topic(), section, null, at('2026-09-27T06:00:00Z'))).toBe(true);
    // Tried at 06:00 today: not again today, but again at tomorrow's hour.
    expect(topicDue(topic(), section, at('2026-09-27T06:00:00Z'), at('2026-09-27T20:00:00Z'))).toBe(false);
    expect(topicDue(topic(), section, at('2026-09-27T06:10:00Z'), at('2026-09-28T06:00:00Z'))).toBe(true);
  });

  it('honours every-3-days, weekly, the topic\'s own hour and manual', () => {
    const last = at('2026-09-20T06:00:00Z');
    expect(topicDue(topic({ cadence: 'every-3-days' }), section, last, at('2026-09-22T07:00:00Z'))).toBe(false);
    expect(topicDue(topic({ cadence: 'every-3-days' }), section, last, at('2026-09-23T06:00:00Z'))).toBe(true);
    expect(topicDue(topic({ cadence: 'weekly' }), section, last, at('2026-09-26T09:00:00Z'))).toBe(false);
    expect(topicDue(topic({ cadence: 'weekly' }), section, last, at('2026-09-27T06:00:00Z'))).toBe(true);
    expect(topicDue(topic({ hourLocal: 18 }), section, null, at('2026-09-27T12:00:00Z'))).toBe(false);
    expect(topicDue(topic({ cadence: 'manual' }), section, null, at('2026-09-27T12:00:00Z'))).toBe(false);
  });

  it('a failed attempt counts as tried, and off means off', () => {
    // The gate is the attempt's time, whatever became of it.
    expect(topicDue(topic(), section, at('2026-09-27T06:00:00Z'), at('2026-09-27T12:00:00Z'))).toBe(false);
    expect(topicDue(topic({ enabled: false }), section, null, at('2026-09-27T12:00:00Z'))).toBe(false);
    expect(topicDue(topic(), { ...section, enabled: false }, null, at('2026-09-27T12:00:00Z'))).toBe(false);
  });
});

describe('nextDueAt', () => {
  it('lands on the next hour the topic is due', () => {
    expect(nextDueAt(topic(), section, at('2026-09-27T06:00:00Z'), at('2026-09-27T09:30:00Z'))?.toISOString()).toBe('2026-09-28T06:00:00.000Z');
    expect(nextDueAt(topic({ cadence: 'manual' }), section, null, at('2026-09-27T09:30:00Z'))).toBeNull();
    expect(nextDueAt(topic(), section, null, at('2026-09-27T09:30:00Z'))?.toISOString()).toBe('2026-09-27T09:30:00.000Z');
  });

  it('reads an hour in a named zone', () => {
    expect(hourIn(at('2026-09-27T00:30:00Z'), 'Asia/Kolkata')).toBe(6);
  });
});

describe('saved topics from before cadences', () => {
  it('still resolve, as daily', () => {
    const rows = [{ key: 'ideas', value: { enabled: true, hourLocal: 6, timeZone: 'UTC', count: 10, niches: [{ key: 'shiny', label: 'Shiny', niche: 'Shiny miniature world', direction: '', language: 'English', region: 'IN', enabled: true }] } }];
    const ideas = resolveLabSettings(rows as never).ideas;
    expect(ideas.niches).toHaveLength(1);
    expect(ideas.niches[0]!.cadence).toBe('daily');
  });
});

describe('ideasResearchJobInput', () => {
  it('keeps the newest held titles within the tool\'s avoid cap, whole lines only', () => {
    const titles = Array.from({ length: 60 }, (_, i) => `जब आलू मैकेनिक ने अपने नाश्ते के पाव से ठीक कर दिया — भाग ${i}`).join('\n');
    expect(titles.length).toBeGreaterThan(IDEAS_AVOID_MAX);
    const input = ideasResearchJobInput({ key: 'k', niche: 'n', direction: '', language: 'Hindi', region: 'IN' }, 10, titles);
    const avoid = input['avoid'] as string;
    expect(avoid.length).toBeLessThanOrEqual(IDEAS_AVOID_MAX);
    expect(avoid.startsWith(titles.split('\n')[0]!)).toBe(true);
    expect(avoid.split('\n').every((line) => titles.split('\n').includes(line))).toBe(true);
  });

  it('leaves text under the cap alone', () => {
    expect(linesWithin('a\nb', 10)).toBe('a\nb');
    expect(linesWithin('aaaa\nbbbb\ncccc', 9)).toBe('aaaa\nbbbb');
  });
});
