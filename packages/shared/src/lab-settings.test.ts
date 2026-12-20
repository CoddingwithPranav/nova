import { describe, expect, it } from 'vitest';
import { ideaNicheSchema, accountEnabled, homePlace, dailyLimitMessage, DEFAULT_LAB_SETTINGS, effectivePacing, labSettingsPatchSchema, labSettingsUpdateSchema, platformEnabled, publisherEnabled, publishingRisk, publishingRiskReport, resolveLabSettings, switchedOffMessage } from './lab-settings.js';
import { SOCIAL_PLATFORMS } from './social.js';

describe('publishing order', () => {
  it('keeps the operator\'s order and puts any platform left out at the end', () => {
    const settings = resolveLabSettings([{ key: 'publishing', value: { order: ['TIKTOK', 'YOUTUBE'] } }]);
    expect(settings.publishing.order).toEqual(['TIKTOK', 'YOUTUBE', 'FACEBOOK', 'INSTAGRAM']);
  });

  it('falls back to the default order on a stored value that is not one', () => {
    const settings = resolveLabSettings([{ key: 'publishing', value: { order: ['YOUTUBE', 'YOUTUBE'] } }]);
    expect(settings.publishing.order).toEqual(DEFAULT_LAB_SETTINGS.publishing.order);
    expect(labSettingsUpdateSchema.safeParse({ publishing: { order: ['MYSPACE'] } }).success).toBe(false);
  });
});

describe('dailyLimitMessage', () => {
  it('says what happened and when the account has room again', () => {
    const args = { platform: 'YouTube', account: 'Sabzi Squad', used: 3, cap: 3, resetsAt: new Date('2026-09-16T05:09:11Z') };
    expect(dailyLimitMessage(args)).toBe(
      'Daily limit reached for YouTube "Sabzi Squad" (3/3 in 24 h). Not posted in this run; the account can post again after 2026-09-16 05:09 UTC.',
    );
    expect(dailyLimitMessage(args, 'will-skip')).toContain("this run's YouTube post will be skipped");
  });
});

describe('resolveLabSettings', () => {
  it('is the defaults on a fresh lab', () => {
    expect(resolveLabSettings([])).toEqual(DEFAULT_LAB_SETTINGS);
    expect(DEFAULT_LAB_SETTINGS.publishing).toEqual({ minGapMinutes: 10, maxPerDay: 2, labGapMinutes: 10, order: ['YOUTUBE', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK'], accounts: {} });
  });

  it('takes stored values over the defaults', () => {
    const settings = resolveLabSettings([
      { key: 'publishing', value: { minGapMinutes: 15, maxPerDay: 3 } },
      { key: 'storage', value: { deleteIntermediates: false } },
    ]);
    expect(settings).toEqual({
      publishing: { minGapMinutes: 15, maxPerDay: 3, labGapMinutes: 10, order: ['YOUTUBE', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK'], accounts: {} },
      platforms: DEFAULT_LAB_SETTINGS.platforms,
      // One stored field, the other falls back — per-field, as the resolver promises.
      storage: { deleteIntermediates: false, archiveAfterDays: 7 },
      notifications: DEFAULT_LAB_SETTINGS.notifications,
      ideas: DEFAULT_LAB_SETTINGS.ideas,
      voice: DEFAULT_LAB_SETTINGS.voice,
      nova: DEFAULT_LAB_SETTINGS.nova,
      places: DEFAULT_LAB_SETTINGS.places,
      appearance: DEFAULT_LAB_SETTINGS.appearance,
      generation: DEFAULT_LAB_SETTINGS.generation,
      recovery: DEFAULT_LAB_SETTINGS.recovery,
      automation: DEFAULT_LAB_SETTINGS.automation,
      growth: DEFAULT_LAB_SETTINGS.growth,
    });
  });

  describe('voice', () => {
    // Which voice speaks is the phone's choice now (ADR 0040); the lab keeps
    // only what the server reads.
    it('defaults to speaking, in English, waiting for her name', () => {
      expect(DEFAULT_LAB_SETTINGS.voice).toEqual({ language: 'en', speak: true, wakeWord: true });
    });

    it('reads a row from the cloud-voice days without keeping any of it', () => {
      const settings = resolveLabSettings([
        { key: 'voice', value: { engine: 'cloud', cloud: { credentialId: 'c1', voice: 'Puck' }, speed: 1.2, speak: false } },
      ]);
      expect(settings.voice).toEqual({ language: 'en', speak: false, wakeWord: true });
    });

    // The bug this caught: `section()` tested each field with `safeParse`, and a
    // schema written with `.default()` parses `undefined` successfully — so a
    // field absent from the row overwrote its own default with undefined.
    it('does not let an absent field erase its default', () => {
      const settings = resolveLabSettings([{ key: 'voice', value: { wakeWord: false } }]);
      expect(settings.voice.speak).toBe(true);
      expect(settings.voice.language).toBe('en');
      expect(settings.voice.wakeWord).toBe(false);
    });

    // A hand-edited row must fail towards the lab working, like every other
    // section here.
    it('falls back to the defaults for a mangled row', () => {
      expect(resolveLabSettings([{ key: 'voice', value: 'nonsense' }]).voice)
        .toEqual(DEFAULT_LAB_SETTINGS.voice);
    });
  });

  it('alerts are on by default, sent as a push to every phone', () => {
    expect(DEFAULT_LAB_SETTINGS.notifications).toMatchObject({
      contentRefused: true,
      gatewayOutage: true,
      accountIssues: true,
    });
    const settings = resolveLabSettings([{ key: 'notifications', value: { gatewayOutage: false } }]);
    expect(settings.notifications.gatewayOutage).toBe(false);
  });

  it('keeps the default for a missing or invalid field, not the whole section', () => {
    const settings = resolveLabSettings([{ key: 'publishing', value: { minGapMinutes: -5, maxPerDay: 4 } }]);
    expect(settings.publishing).toEqual({ minGapMinutes: 10, maxPerDay: 4, labGapMinutes: 10, order: DEFAULT_LAB_SETTINGS.publishing.order, accounts: {} });
    expect(resolveLabSettings([{ key: 'publishing', value: 'nonsense' }]).publishing).toEqual(
      DEFAULT_LAB_SETTINGS.publishing,
    );
  });

  it('accepts a partial update and refuses an out-of-range one', () => {
    expect(labSettingsUpdateSchema.safeParse({ publishing: { minGapMinutes: 0 } }).success).toBe(true);
    expect(labSettingsUpdateSchema.safeParse({ publishing: { minGapMinutes: 5000 } }).success).toBe(false);
  });
});

describe('per-account publishing limits', () => {
  it('keeps each good override and drops only the bad one', () => {
    const { publishing } = resolveLabSettings([
      {
        key: 'publishing',
        value: {
          minGapMinutes: 10,
          maxPerDay: 2,
          accounts: { yt: { maxPerDay: 3 }, ig: { maxPerDay: 1, minGapMinutes: 120 }, bad: { maxPerDay: -4 }, empty: {} },
        },
      },
    ]);
    expect(publishing.accounts).toEqual({ yt: { maxPerDay: 3 }, ig: { maxPerDay: 1, minGapMinutes: 120 } });
    expect(effectivePacing(publishing, 'yt')).toEqual({ minGapMinutes: 10, maxPerDay: 3, overridden: true });
    expect(effectivePacing(publishing, 'tt')).toEqual({ minGapMinutes: 10, maxPerDay: 2, overridden: false });
  });

  it('rates a limit against the strictest platform when it is the default for all', () => {
    expect(publishingRisk(2, 60)).toBe('ok');
    expect(publishingRisk(4, 60)).toBe('caution');
    expect(publishingRisk(2, 45)).toBe('caution');
    expect(publishingRisk(8, 120)).toBe('danger');
    expect(publishingRisk(2, 15)).toBe('danger');
    expect(publishingRisk(0, 120)).toBe('danger');
    expect(publishingRisk(2, 0)).toBe('danger');
  });

  it("rates an account against its own platform's verified numbers", () => {
    // TikTok: 1–4 a day is normal, its Direct Post cap is ~15.
    expect(publishingRisk(4, 120, 'tiktok')).toBe('ok');
    expect(publishingRisk(6, 120, 'tiktok')).toBe('caution');
    expect(publishingRiskReport(20, 120, 'tiktok').reason).toContain("TikTok's own cap of 15");
    // Instagram: caps at 100, but new accounts are blocked from ~8.
    expect(publishingRisk(8, 120, 'instagram')).toBe('danger');
    // Facebook Reels: 30 per Page per 24 h.
    expect(publishingRiskReport(31, 120, 'facebook-pages').reason).toContain('30');
    expect(publishingRisk(5, 120, 'google-youtube')).toBe('caution');
  });

  it('accepts overrides in an update', () => {
    expect(labSettingsUpdateSchema.safeParse({ publishing: { accounts: { yt: { maxPerDay: 3 } } } }).success).toBe(true);
    expect(labSettingsUpdateSchema.safeParse({ publishing: { accounts: { yt: { maxPerDay: 99 } } } }).success).toBe(false);
  });
});

describe('the platforms section', () => {
  const resolve = (value: unknown) => resolveLabSettings([{ key: 'platforms', value }]).platforms;

  it('defaults to everything on, with nothing stored', () => {
    const settings = resolve(undefined);
    expect(settings).toEqual({ enabled: {}, accounts: {} });
    for (const platform of SOCIAL_PLATFORMS) expect(platformEnabled(settings, platform)).toBe(true);
    expect(accountEnabled(settings, 'anything')).toBe(true);
  });

  it('reads a platform and a channel switched off', () => {
    const settings = resolve({ enabled: { INSTAGRAM: false }, accounts: { 'cred-1': false } });
    expect(platformEnabled(settings, 'INSTAGRAM')).toBe(false);
    expect(platformEnabled(settings, 'YOUTUBE')).toBe(true);
    expect(accountEnabled(settings, 'cred-1')).toBe(false);
    expect(accountEnabled(settings, 'cred-2')).toBe(true);
  });

  it('keeps the other switches when one entry is malformed', () => {
    // The whole point of validating per entry: a typo must not turn three
    // channels silently back on.
    const settings = resolve({
      enabled: { INSTAGRAM: false, TIKTOK: 'nope', NOT_A_PLATFORM: false },
      accounts: { 'cred-1': false, 'cred-2': 7 },
    });
    expect(settings.enabled).toEqual({ INSTAGRAM: false });
    expect(settings.accounts).toEqual({ 'cred-1': false });
  });

  it('fails towards the lab working when the row is nonsense', () => {
    for (const value of [null, 'x', 42, []]) {
      expect(resolve(value)).toEqual({ enabled: {}, accounts: {} });
    }
  });

  it('accepts a partial update of either map', () => {
    const parsed = labSettingsUpdateSchema.safeParse({ platforms: { enabled: { TIKTOK: false } } });
    expect(parsed.success).toBe(true);
  });
});

describe('publisherEnabled', () => {
  const settings = { enabled: { INSTAGRAM: false }, accounts: { 'cred-1': false } };

  it('refuses when the platform is off, whatever the channel', () => {
    expect(publisherEnabled(settings, 'INSTAGRAM', 'cred-9')).toBe(false);
  });

  it('refuses when the one channel is off', () => {
    expect(publisherEnabled(settings, 'YOUTUBE', 'cred-1')).toBe(false);
  });

  it('allows a channel and platform both on', () => {
    expect(publisherEnabled(settings, 'YOUTUBE', 'cred-9')).toBe(true);
  });

  it('judges a publisher with no account on its platform alone', () => {
    expect(publisherEnabled(settings, 'YOUTUBE', null)).toBe(true);
    expect(publisherEnabled(settings, 'INSTAGRAM', null)).toBe(false);
  });
});

describe('switchedOffMessage', () => {
  it('names the platform when the platform is off', () => {
    expect(switchedOffMessage({ platform: 'TikTok', account: 'Toon Lab', wholePlatform: true })).toContain(
      'TikTok is switched off',
    );
  });

  it('names the channel when one channel is off', () => {
    const message = switchedOffMessage({ platform: 'YouTube', account: 'Toon Lab', wholePlatform: false });
    expect(message).toContain('"Toon Lab"');
    expect(message).toContain('YouTube');
  });
});

describe('ideas settings', () => {
  it('ships no topics while no row exists, and validates a stored list one topic at a time', async () => {
    const { resolveLabSettings } = await import('./lab-settings.js');
    expect(resolveLabSettings([]).ideas.niches).toEqual([]);
    const stored = resolveLabSettings([
      {
        key: 'ideas',
        value: {
          hourLocal: 9,
          niches: [
            { key: 'shiny', label: 'Shiny', niche: 'cute sparkle food' },
            { key: 'Bad Key', label: 'x', niche: 'nope' },
            { key: 'shiny', label: 'dup', niche: 'again again' },
          ],
        },
      },
    ]).ideas;
    expect(stored.hourLocal).toBe(9);
    expect(stored.enabled).toBe(true);
    expect(stored.niches).toHaveLength(1);
    expect(stored.niches[0]).toMatchObject({ key: 'shiny', direction: '', language: 'English', region: 'IN', enabled: true });
    // An empty stored list is a choice, not an absence.
    expect(resolveLabSettings([{ key: 'ideas', value: { niches: [] } }]).ideas.niches).toEqual([]);
  });
});

describe('places', () => {
  const kathmandu = { id: 'home', name: 'Kathmandu', country: 'Nepal', latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' };

  it('keeps valid places, drops a mangled one, and never points home at nothing', () => {
    const settings = resolveLabSettings([
      { key: 'places', value: { homeId: 'gone', places: [kathmandu, { id: 'BAD ID', name: 'x' }, kathmandu] } },
    ]);
    expect(settings.places.places).toEqual([kathmandu]);
    expect(settings.places.homeId).toBeNull();
    expect(homePlace(settings.places)).toEqual(kathmandu);
  });
});

describe('appearance', () => {
  it('defaults to the lab\'s default theme and refuses one that does not exist', () => {
    expect(DEFAULT_LAB_SETTINGS.appearance).toEqual({ theme: 'film' });
    expect(resolveLabSettings([{ key: 'appearance', value: { theme: 'moss' } }]).appearance.theme).toBe('moss');
    expect(resolveLabSettings([{ key: 'appearance', value: { theme: 'neon-nope' } }]).appearance.theme).toBe('film');
  });
});

describe('automation', () => {
  it('defaults to on, absent means on', () => {
    expect(DEFAULT_LAB_SETTINGS.automation).toEqual({ enabled: true });
    expect(resolveLabSettings([]).automation).toEqual({ enabled: true });
  });

  it('takes a stored switch over the default', () => {
    expect(resolveLabSettings([{ key: 'automation', value: { enabled: false } }]).automation).toEqual({ enabled: false });
  });

  it('falls back to on when the stored value is mangled', () => {
    expect(resolveLabSettings([{ key: 'automation', value: { enabled: 'nope' } }]).automation).toEqual({ enabled: true });
  });
});

describe('a settings save', () => {
  it('writes only the fields it sent, never the defaults of the rest', () => {
    expect(labSettingsPatchSchema.parse({ voice: { wakeWord: false } })).toEqual({ voice: { wakeWord: false } });
    expect(labSettingsPatchSchema.parse({ publishing: { labGapMinutes: 5 } })).toEqual({ publishing: { labGapMinutes: 5 } });
  });

  it('keeps a whole section as sent', () => {
    const voice = { ...DEFAULT_LAB_SETTINGS.voice, speak: false };
    expect(labSettingsPatchSchema.parse({ voice })).toEqual({ voice });
  });

  it('still refuses what the schema refuses', () => {
    expect(labSettingsPatchSchema.safeParse({ publishing: { minGapMinutes: 5000 } }).success).toBe(false);
    expect(labSettingsPatchSchema.safeParse({ voice: { speak: 'loud' } }).success).toBe(false);
  });
});

describe('a topic whose idea a reel changed', () => {
  const base = { key: 'gelee', label: 'GeleeMagic', niche: 'Jelly desserts that glow' };
  it('keeps its memory under its own key until a series is set', () => {
    const topic = ideaNicheSchema.parse(base);
    expect(topic.series).toBeUndefined();
    expect(topic.previous).toBeUndefined();
  });
  it('keeps the ideas it had, five at most', () => {
    const previous = { label: 'Old', niche: 'Old niche', format: 'story', changedAt: '2026-10-20T03:00:00.000Z' };
    const topic = ideaNicheSchema.parse({ ...base, series: 'reel-abc', previous: [previous] });
    expect(topic.series).toBe('reel-abc');
    expect(topic.previous?.[0]).toMatchObject({ label: 'Old', direction: '' });
    expect(ideaNicheSchema.safeParse({ ...base, previous: Array.from({ length: 6 }, () => previous) }).success).toBe(false);
  });
});
