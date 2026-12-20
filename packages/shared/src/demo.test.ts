import { describe, expect, it } from 'vitest';
import { demoDay, demoQuotaFamily, demoToolVerdict, isDemoMode } from './demo.js';

describe('demo tool policy', () => {
  it('refuses anything that publishes, deletes, emails or codes', () => {
    for (const id of [
      'apiwrapper.youtube.upload',
      'apiwrapper.youtube.delete',
      'apiwrapper.facebook.upload',
      'youtube.publish',
      'email.smtp',
      'claude.code',
      'codex.code',
      'kaggle.video',
      'tiktok.publish',
      'trigger.webhook',
    ]) {
      expect(demoToolVerdict(id).allowed, id).toBe(false);
    }
  });

  it('allows keyless tools and the capped gateway tools', () => {
    expect(demoToolVerdict('weather.current')).toEqual({ allowed: true, family: 'free' });
    expect(demoToolVerdict('apiwrapper.research')).toEqual({ allowed: true, family: 'ai' });
    expect(demoToolVerdict('apiwrapper.flow.text-to-video')).toEqual({ allowed: true, family: 'video' });
  });

  it('puts every video generator in the video budget', () => {
    expect(demoQuotaFamily('apiwrapper.gemini.text-to-video')).toBe('video');
    expect(demoQuotaFamily('apiwrapper.flow.image-to-video')).toBe('video');
    expect(demoQuotaFamily('apiwrapper.health')).toBe('free');
    expect(demoQuotaFamily('antigravity.chat')).toBe('ai');
  });

  it('reads DEMO_MODE like the other boolean env vars', () => {
    expect(isDemoMode({ DEMO_MODE: 'true' })).toBe(true);
    expect(isDemoMode({ DEMO_MODE: 'false' })).toBe(false);
    expect(isDemoMode({})).toBe(false);
  });

  it('counts days in UTC', () => {
    expect(demoDay(new Date('2026-12-20T23:59:59Z'))).toBe('2026-12-20');
  });
});
