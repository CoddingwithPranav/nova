import { describe, expect, it } from 'vitest';
import { plainPost, remakeKit, remakePrompt } from './remake.js';

describe('a remake mix post', () => {
  const input = { titles: ['Barish Ki Raat', 'Chandni Ke Saaye'], themes: ['two strangers share an umbrella', ''], language: 'Hindi', minutes: 40 };

  it('asks from the new songs alone, in order, with the real length', () => {
    const prompt = remakePrompt(input);
    expect(prompt).toMatch(/1\. Barish Ki Raat — two strangers share an umbrella\n2\. Chandni Ke Saaye\n/);
    expect(prompt).toMatch(/40 min/);
  });

  it('falls back to a plain post that still says the songs are original and AI-made', () => {
    const post = plainPost(input);
    expect(post.title).toBe('2 Original Hindi Songs — 40 min Mix');
    const [youtube] = remakeKit(post);
    expect(youtube!.description).toMatch(/Every song here is original/);
    expect(youtube!.settings!['Altered content']).toMatch(/^Yes/);
  });
});
