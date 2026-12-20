import { describe, expect, it } from 'vitest';
import { CONTENT_SAFETY_RULES, contentSafetyRules, screenPrompt } from './content-safety.js';
import { TOPIC_PACKS } from './topic-packs.js';

describe('screenPrompt', () => {
  it('flags the cues in the prompts the operator pasted', () => {
    expect(screenPrompt('Seen directly from behind, a young girl with her back to the camera sits on a wooden bench')).toContain('a girl or boy');
    expect(screenPrompt('a cute, surreal miniature creature shaped like a baby made entirely out of a cooked fried egg')).toContain('a human baby');
    expect(screenPrompt('Tanjiro Kamado: a hyper-realistic portrait')).toContain('an existing character, studio or brand');
    expect(screenPrompt('Realistic Pixar-style textures')).toContain('an existing character, studio or brand');
  });

  it('lets baby animals and the cleaned prompts through', () => {
    expect(screenPrompt('Dozens of miniature, palm-sized, fluffy baby pandas are tumbling out of the jar')).toEqual([]);
    expect(screenPrompt('A cute baby monkey dressed in vibrant folk attire dances')).toEqual([]);
    expect(screenPrompt('A woman seen from behind sits on a wooden bench; a chubby little egg creature waves')).toEqual([]);
    expect(screenPrompt("hands using a transparent glass chef's knife to slice a frosted glass apple")).toEqual([]);
  });

  it('flags suggestive, mouth and harm wording', () => {
    expect(screenPrompt('a seductive pose')).toEqual(['suggestive wording']);
    expect(screenPrompt('licking the slime')).toEqual(['something at the mouth']);
    expect(screenPrompt('blood on the floor')).toEqual(['harm']);
    expect(screenPrompt('under a massive blood moon')).toEqual([]);
    expect(screenPrompt('warm light rakes across the shell, revealing a fine zigzag crack')).toEqual([]);
    expect(screenPrompt('an intimate miniature kitchen at golden hour')).toEqual([]);
    expect(screenPrompt('a revealing outfit')).toEqual(['suggestive wording']);
  });

  it('passes every example in every built-in pack', () => {
    for (const pack of TOPIC_PACKS) {
      for (const topic of pack.topics) {
        expect([topic.key, screenPrompt(topic.example.prompt, { originality: topic.originality ?? 'original' })]).toEqual([topic.key, []]);
      }
    }
  });

  it('lets a fan-art topic name a character, and still refuses a child', () => {
    // The operator's call for AnimeDrift (2026-10-02): named characters, at
    // the price of refusals — but never a young one.
    expect(screenPrompt('Goku, grown adult, powers up', { originality: 'fan-art' })).toEqual([]);
    expect(screenPrompt('Goku, grown adult, powers up')).toEqual(['an existing character, studio or brand']);
    expect(screenPrompt('Naruto as a kid', { originality: 'fan-art' })).toEqual(['a child']);
  });
});

describe('contentSafetyRules', () => {
  it('swaps only the originality line for a fan-art topic', () => {
    expect(contentSafetyRules()).toBe(CONTENT_SAFETY_RULES);
    const fanArt = contentSafetyRules('fan-art');
    expect(fanArt).not.toMatch(/Original only/);
    expect(fanArt).toMatch(/grown-adult form/);
    expect(fanArt).toMatch(/Never a child/);
    expect(fanArt.split('\n')).toHaveLength(CONTENT_SAFETY_RULES.split('\n').length);
  });
});
