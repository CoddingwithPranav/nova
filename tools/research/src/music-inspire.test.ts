import { describe, expect, it } from 'vitest';
import { inspirePrompt, inspireSystem, parseInspiration, sanitize } from './music-inspire.js';

const source = { title: 'Golden Hour', artist: 'JVKE' };

describe('parseInspiration', () => {
  it('reads a fenced reply', () => {
    const reply = 'Here you go:\n```json\n{"mood":"warm, tender","theme":"falling for someone at sunset","energy":"medium","instrumentation":"piano, strings","prompt":"Romantic piano pop ballad, swelling strings, soft male vocal","lyrics":"[Verse]\\nThe sky turns amber when you smile\\n[Chorus]\\nStay a little while","titleIdea":"Amber Light"}\n```';
    expect(parseInspiration(reply, source)).toEqual({
      mood: 'warm, tender',
      theme: 'falling for someone at sunset',
      energy: 'medium',
      instrumentation: 'piano, strings',
      prompt: 'Romantic piano pop ballad, swelling strings, soft male vocal',
      lyrics: '[Verse]\nThe sky turns amber when you smile\n[Chorus]\nStay a little while',
      titleIdea: 'Amber Light',
      imagePrompt: '',
      motionPrompt: '',
      particles: 'bokeh',
    });
  });

  it('strips the song and artist names wherever they slipped in', () => {
    const reply = '{"mood":"dreamy","theme":"t","energy":"LOUD","instrumentation":"i","prompt":"A ballad like Golden Hour by JVKE, piano","lyrics":"[Chorus]\\nIn the golden hour we fly","titleIdea":"x"}';
    const parsed = parseInspiration(reply, source)!;
    expect(parsed.prompt).not.toMatch(/golden hour|jvke/i);
    expect(parsed.lyrics).not.toMatch(/golden hour/i);
    expect(parsed.energy).toBe('medium');
  });

  it('is null without a prompt to read', () => {
    expect(parseInspiration('I cannot help with that.', source)).toBeNull();
  });

  it('sanitize ignores names too short to be safe to remove', () => {
    expect(sanitize('an Ed song', ['Ed'])).toBe('an Ed song');
  });
});

describe('inspirePrompt for a remake mix', () => {
  it('asks for one voice, a picture and its loop, and never the words', () => {
    const prompt = inspirePrompt({ title: 'Golden Hour', artist: 'JVKE', language: 'Hindi', vocals: true, visuals: true, voice: 'one warm female vocalist', look: 'cinematic, 16:9' } as Parameters<typeof inspirePrompt>[0]);
    expect(prompt).toMatch(/The vocal is always this singer.*one warm female vocalist/);
    expect(prompt).toMatch(/"imagePrompt"/);
    expect(prompt).toMatch(/"motionPrompt"/);
    expect(inspireSystem).toMatch(/Never quote the original lyrics, never paraphrase them line by line/);
  });
});
