import { describe, expect, it } from 'vitest';
import { channelProfileSchema, parseSuggestedChannelText } from './social.js';

describe("a channel's new details", () => {
  it('must change something', () => {
    expect(channelProfileSchema.safeParse({}).success).toBe(false);
    expect(channelProfileSchema.safeParse({ description: 'Glowing desserts, daily.' }).success).toBe(true);
  });

  it('takes a handle YouTube would', () => {
    expect(channelProfileSchema.safeParse({ handle: 'gelee.magic' }).success).toBe(true);
    expect(channelProfileSchema.safeParse({ handle: 'has space' }).success).toBe(false);
  });
});

describe('a suggested name and description', () => {
  it('is read out of a reply with words around the JSON', () => {
    const reply = 'Here you go:\n```json\n{"name": "Noodle Cat Diner", "handle": "@noodle cat", "description": "A cat runs a noodle stall."}\n```';
    expect(parseSuggestedChannelText(reply, 'YOUTUBE')).toEqual({ name: 'Noodle Cat Diner', handle: 'noodlecat', description: 'A cat runs a noodle stall.' });
  });

  it('gives a Facebook Page no handle, and a bio Facebook accepts', () => {
    const reply = JSON.stringify({ name: 'Noodle Cat', handle: 'noodlecat', description: 'x'.repeat(400) });
    const parsed = parseSuggestedChannelText(reply, 'FACEBOOK')!;
    expect(parsed.handle).toBeUndefined();
    expect(parsed.description).toHaveLength(255);
  });

  it('is null when the model answered something else', () => {
    expect(parseSuggestedChannelText('I cannot help with that.', 'YOUTUBE')).toBeNull();
    expect(parseSuggestedChannelText('{"title": "no name"}', 'YOUTUBE')).toBeNull();
  });
});
