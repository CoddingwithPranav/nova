import { describe, expect, it } from 'vitest';
import { DEFAULT_GENERATION_SETTINGS, generationSettingsSchema } from './generation.js';

describe('generation settings', () => {
  it('carry the nightly check only - no pacing, caps or quiet hours', () => {
    expect(Object.keys(DEFAULT_GENERATION_SETTINGS).sort()).toEqual(['accountCheckEnabled', 'accountCheckHour', 'timeZone']);
    expect(generationSettingsSchema.parse(DEFAULT_GENERATION_SETTINGS)).toEqual(DEFAULT_GENERATION_SETTINGS);
  });

  it('read a row saved with the old pacing fields, dropping them', () => {
    const old = { ...DEFAULT_GENERATION_SETTINGS, perAccountPerDay: 3, minGapMinutes: 30, labPerHour: 6, quietStartHour: 1, scheduledRuns: 20 };
    expect(generationSettingsSchema.parse(old)).toEqual(DEFAULT_GENERATION_SETTINGS);
  });
});
