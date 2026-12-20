import { describe, expect, it } from 'vitest';
import { ToolPermanentError } from '@homelab/tool-sdk';
import { bannerSeconds, checkedUrl, videoUrlOf } from './import-url.js';

describe('checkedUrl', () => {
  it('accepts a real instagram.com Reel link, and any of its subdomains', () => {
    expect(checkedUrl('https://www.instagram.com/reel/abc123/')).toBe('https://www.instagram.com/reel/abc123/');
    expect(checkedUrl('https://instagram.com/reel/abc123/')).toBe('https://instagram.com/reel/abc123/');
    expect(checkedUrl('https://m.instagram.com/reel/abc123/')).toBe('https://m.instagram.com/reel/abc123/');
  });

  it('refuses a non-Instagram host — the SSRF-guard substitute', () => {
    expect(() => checkedUrl('https://evil.example.com/reel')).toThrow(ToolPermanentError);
    expect(() => checkedUrl('https://192.168.1.1/reel')).toThrow(ToolPermanentError);
    expect(() => checkedUrl('https://instagram.com.evil.com/reel')).toThrow(ToolPermanentError);
    // A lookalike host must not pass by a loose substring check.
    expect(() => checkedUrl('https://not-instagram.com/reel')).toThrow(ToolPermanentError);
  });

  it('refuses a non-https URL, even to the right host', () => {
    expect(() => checkedUrl('http://instagram.com/reel/abc')).toThrow(ToolPermanentError);
  });

  it('refuses something that is not a URL at all', () => {
    expect(() => checkedUrl('not a url')).toThrow(ToolPermanentError);
    expect(() => checkedUrl('')).toThrow(ToolPermanentError);
  });
});

describe('reading a reel\'s length', () => {
  it('reads ffmpeg\'s Duration banner', () => {
    expect(bannerSeconds('Input #0, mov,mp4\n  Duration: 00:00:15.07, start: 0.000000, bitrate: 1200 kb/s')).toBe(15.07);
    expect(bannerSeconds('  Duration: 00:01:19.51, start')).toBeCloseTo(79.51);
    expect(bannerSeconds('Server returned 403 Forbidden')).toBeNull();
  });

  it('takes the stream with the picture, as Instagram answers with no duration', () => {
    const probe = { requested_formats: [{ url: 'https://cdn/a.m4a', vcodec: 'none' }, { url: 'https://cdn/v.mp4', vcodec: 'avc1' }] };
    expect(videoUrlOf(probe)).toBe('https://cdn/v.mp4');
    expect(videoUrlOf({ url: 'https://cdn/only.mp4' })).toBe('https://cdn/only.mp4');
    expect(videoUrlOf({})).toBeNull();
  });
});
