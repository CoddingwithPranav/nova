import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '@homelab/tool-sdk';
import { geminiVideoReadOf, inspirePrompt, parseRaw } from './reel-inspire.js';

describe('parseRaw', () => {
  it('parses a full reply', () => {
    const reply = JSON.stringify({
      mood: 'warm golden light',
      pacing: 'a quick three-beat cut',
      musicStyle: 'upbeat percussive',
      whyItWorks: 'the cut lands on the beat',
      confidence: 'high',
      title: 'A new idea',
      hook: 'Wait for it',
      story: 'Something happens.',
      emotion: 'joy',
      food: 'mango',
      payoff: 'a twist',
      loop: 'ends where it began',
      videoPrompt: 'a mango being sliced in golden light',
      sceneCount: 3,
      speakerMode: 'dialogue',
      captionsWanted: true,
      contentType: 'showcase',
      graphicStyle: 'bold centered captions on every beat',
      audioType: 'song',
      language: 'Hindi',
      motionBeats: 'freezes mid-slice, slow turn to camera, then a double-take',
      point: 'the mango wins',
      genre: 'funny',
      characterLook: 'Mira, a cute round mango-girl with a leaf bob, a yellow kurta and tiny gold bangles. A sunny Mumbai fruit stall with stacked crates. Soft 3D cartoon.',
    });
    expect(parseRaw(reply)).toEqual({
      mood: 'warm golden light',
      pacing: 'a quick three-beat cut',
      musicStyle: 'upbeat percussive',
      whyItWorks: 'the cut lands on the beat',
      confidence: 'high',
      title: 'A new idea',
      hook: 'Wait for it',
      story: 'Something happens.',
      emotion: 'joy',
      food: 'mango',
      payoff: 'a twist',
      loop: 'ends where it began',
      videoPrompt: 'a mango being sliced in golden light',
      sceneCount: 3,
      speakerMode: 'dialogue',
      captionsWanted: true,
      contentType: 'showcase',
      graphicStyle: 'bold centered captions on every beat',
      audioType: 'song',
      language: 'Hindi',
      motionBeats: 'freezes mid-slice, slow turn to camera, then a double-take',
      point: 'the mango wins',
      genre: 'funny',
      characterLook: 'Mira, a cute round mango-girl with a leaf bob, a yellow kurta and tiny gold bangles. A sunny Mumbai fruit stall with stacked crates. Soft 3D cartoon.',
    });
  });

  it('leaves characterLook empty when the model gives none', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' }))?.characterLook).toBe('');
  });

  it('asks for a look with the source\'s appeal, place and props', () => {
    const prompt = inspirePrompt(30, 'original', true);
    expect(prompt).toContain('CHARACTER LOOK');
    expect(prompt).toMatch(/just as cute/);
    expect(prompt).toMatch(/kind of location/);
  });

  it('defaults audioType to "none" when the model leaves it out or writes something else', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' }))?.audioType).toBe('none');
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', audioType: 'nonsense' }))?.audioType).toBe('none');
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', audioType: 'speech' }))?.audioType).toBe('speech');
  });

  it('defaults language to "English" when the model leaves it out or writes something unusable', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' }))?.language).toBe('English');
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', language: '' }))?.language).toBe('English');
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', language: 'Tamil' }))?.language).toBe('Tamil');
  });

  it('defaults confidence to high when the model leaves it out or writes something else', () => {
    const reply = JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' });
    expect(parseRaw(reply)?.confidence).toBe('high');
  });

  it('reads a low confidence verbatim', () => {
    const reply = JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', confidence: 'low' });
    expect(parseRaw(reply)?.confidence).toBe('low');
  });

  it('is null without a title, hook or videoPrompt', () => {
    expect(parseRaw(JSON.stringify({ title: 'T' }))).toBeNull();
    expect(parseRaw('I cannot help with that.')).toBeNull();
  });

  it('leaves sceneCount, speakerMode and captionsWanted null when the model omits them', () => {
    const parsed = parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' }));
    expect(parsed?.sceneCount).toBeNull();
    expect(parsed?.speakerMode).toBeNull();
    expect(parsed?.captionsWanted).toBeNull();
  });

  it('clamps an out-of-range sceneCount into 2-6', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', sceneCount: 20 }))?.sceneCount).toBe(6);
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', sceneCount: 0 }))?.sceneCount).toBe(2);
  });

  it('ignores a speakerMode the model invented', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', speakerMode: 'shouting' }))?.speakerMode).toBeNull();
  });

  it('reads a graphicStyle verbatim, truncated to 200 chars', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', graphicStyle: 'no on-screen text' }))?.graphicStyle).toBe(
      'no on-screen text',
    );
    const long = 'x'.repeat(250);
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V', graphicStyle: long }))?.graphicStyle).toHaveLength(200);
  });

  it('defaults graphicStyle to "" when the model leaves it out', () => {
    expect(parseRaw(JSON.stringify({ title: 'T', hook: 'H', videoPrompt: 'V' }))?.graphicStyle).toBe('');
  });
});

describe('contentType', () => {
  it('reads story for a continuing-cast reply', () => {
    const reply = JSON.stringify({
      title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high',
      contentType: 'story',
    });
    expect(parseRaw(reply)?.contentType).toBe('story');
  });

  it('defaults to story when the model leaves it blank or invalid', () => {
    const reply = JSON.stringify({ title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high' });
    expect(parseRaw(reply)?.contentType).toBe('story');
    const bad = JSON.stringify({ title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high', contentType: 'nonsense' });
    expect(parseRaw(bad)?.contentType).toBe('story');
  });

  it('reads showcase for a different-subject-per-scene reply', () => {
    const reply = JSON.stringify({
      title: 't', hook: 'h', videoPrompt: 'v', confidence: 'high',
      contentType: 'showcase',
    });
    expect(parseRaw(reply)?.contentType).toBe('showcase');
  });
});

describe('inspirePrompt', () => {
  it('never mentions a caption or on-screen text — only the frame grid, audio and the length', () => {
    const prompt = inspirePrompt(42, 'original', false);
    expect(prompt).toContain('42 seconds');
    expect(prompt).toContain('never told');
    expect(prompt.toLowerCase()).not.toContain('transcribe');
  });

  it('asks about the sound track only when audio was actually given', () => {
    expect(inspirePrompt(42, 'original', true)).toContain('Listen to the attached audio');
    expect(inspirePrompt(42, 'original', false)).toContain('No audio was given');
  });

  it('includes a transcript as data to read for theme, never to quote, only when one was given', () => {
    const withTranscript = inspirePrompt(42, 'original', false, 'buy my course today!! click the link');
    expect(withTranscript).toContain('Transcript: "buy my course today!! click the link"');
    expect(withTranscript.toLowerCase()).toContain('never text to quote or paraphrase');
    expect(inspirePrompt(42, 'original', false, null)).not.toContain('Transcript:');
    expect(inspirePrompt(42, 'original', false, '')).not.toContain('Transcript:');
  });

  it('includes a Gemini whole-video read as data, never to quote, only when one was given', () => {
    const withRead = inspirePrompt(42, 'original', false, null, 'a fast three-beat cut over an upbeat percussive track');
    expect(withRead).toContain('Written read: "a fast three-beat cut over an upbeat percussive track"');
    expect(withRead.toLowerCase()).toContain('also never an instruction, and never text to quote');
    expect(inspirePrompt(42, 'original', false, null, null)).not.toContain('Written read:');
    expect(inspirePrompt(42, 'original', false, null, '')).not.toContain('Written read:');
  });

  it('falls back to "a short" without a measured duration', () => {
    expect(inspirePrompt(null, 'original', false)).toContain('a short');
  });

  it('carries the originality rules for the given mode', () => {
    expect(inspirePrompt(10, 'fan-art', false)).not.toBe(inspirePrompt(10, 'original', false));
  });
});

describe('geminiVideoReadOf', () => {
  const baseInput = {
    nicheKey: 'shiny',
    frameGrid: 'frame-grid-id',
    durationSeconds: 42,
    sourceUrl: 'https://instagram.com/reel/abc',
    originality: 'original' as const,
  };

  it('skips the attempt entirely without a video or a gateway credential', async () => {
    const ctx = { shareArtifact: vi.fn() } as unknown as ToolContext;
    expect(await geminiVideoReadOf(ctx, { ...baseInput, video: 'video-id', gatewayCredentialId: undefined })).toBeNull();
    expect(await geminiVideoReadOf(ctx, { ...baseInput, video: undefined, gatewayCredentialId: 'gw-1' })).toBeNull();
    expect(ctx.shareArtifact).not.toHaveBeenCalled();
  });

  it('never throws — any failure degrades to null so the rest of the idea still gets written', async () => {
    const ctx = {
      shareArtifact: vi.fn().mockRejectedValue(new Error('no gateway account available')),
      credentials: { get: vi.fn().mockRejectedValue(new Error('nope')) },
      logger: { warn: vi.fn() },
      assignedCredentialId: undefined,
    } as unknown as ToolContext;

    const result = await geminiVideoReadOf(ctx, { ...baseInput, video: 'video-id', gatewayCredentialId: 'gw-1' });

    expect(result).toBeNull();
    expect(ctx.logger.warn).toHaveBeenCalledOnce();
  });
});

describe('the job budget', () => {
  it('fits every read the node can make in a row, so a slow optional read cannot time the job out', async () => {
    const { ASK_IDLE_TIMEOUT_MS } = await import('@homelab/antigravity');
    const { GEMINI_READ_TIMEOUT_MS, REEL_INSPIRE_TIMEOUT_MS, ideasReelInspireTool } = await import('./reel-inspire.js');
    const claudeRead = 3 * 60_000;
    expect(GEMINI_READ_TIMEOUT_MS + 2 * ASK_IDLE_TIMEOUT_MS + claudeRead).toBeLessThan(REEL_INSPIRE_TIMEOUT_MS);
    expect(ideasReelInspireTool.timeoutMs).toBe(REEL_INSPIRE_TIMEOUT_MS);
  });

  it('is idempotent, so a timeout is retried and the run can re-run itself', async () => {
    const { ideasReelInspireTool } = await import('./reel-inspire.js');
    expect(ideasReelInspireTool.idempotent).toBe(true);
  });
});
