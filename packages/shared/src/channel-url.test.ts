import { describe, expect, it } from 'vitest';
import { channelUrl } from './social.js';

describe('channelUrl', () => {
  it('prefers a YouTube handle, falling back to the channel id', () => {
    expect(channelUrl('YOUTUBE', { accountHandle: '@WildVista-h7r', channelId: 'UCdemochannel04xxxxxxxxx' })).toBe('https://www.youtube.com/@WildVista-h7r');
    expect(channelUrl('YOUTUBE', { channelId: 'UCdemochannel04xxxxxxxxx' })).toBe('https://www.youtube.com/channel/UCdemochannel04xxxxxxxxx');
    expect(channelUrl('YOUTUBE', { accountId: 'not-a-channel' })).toBeNull();
  });

  it('addresses a Facebook Page by id, or the one Page an OAuth login granted', () => {
    expect(channelUrl('FACEBOOK', { pageId: '1371314482731511', accountHandle: 'WildStory' })).toBe('https://www.facebook.com/1371314482731511');
    expect(channelUrl('FACEBOOK', { pages: JSON.stringify([{ id: '42', name: 'Sabzi' }]) })).toBe('https://www.facebook.com/42');
    expect(channelUrl('FACEBOOK', { pages: JSON.stringify([{ id: '1' }, { id: '2' }]) })).toBeNull();
  });

  it('links an Instagram handle and invents nothing for TikTok', () => {
    expect(channelUrl('INSTAGRAM', { accountHandle: '@sabzisquad' })).toBe('https://www.instagram.com/sabzisquad/');
    expect(channelUrl('TIKTOK', { accountName: 'Parker' })).toBeNull();
  });
});
