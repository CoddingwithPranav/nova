import { describe, expect, it } from 'vitest';
import { thumbnailPrompt } from './thumbnail.js';

describe('the thumbnail brief', () => {
  it('asks for one face, one hook and the exact words, kept to the video', () => {
    const prompt = thumbnailPrompt({ text: 'Laddoo Chor Kaun?', subject: 'A hamster detective hunts the Diwali laddoo thief.', aspect: '16:9', hasReference: true });
    expect(prompt).toMatch(/16:9 landscape YouTube thumbnail \(1280×720\)/);
    expect(prompt).toMatch(/"Laddoo Chor Kaun\?" in bold.*spelled exactly/);
    expect(prompt).toMatch(/keep its main character exactly as they look there/);
    expect(prompt).toMatch(/TELLS THE STORY at a glance/);
    expect(prompt).toMatch(/A VISUAL HOOK/);
    expect(prompt).toMatch(/DEPTH like a movie poster/);
    expect(prompt).toMatch(/No logos, watermark/);
  });

  it('draws from the subject alone when there is no reference, and makes a tall Short cover', () => {
    const prompt = thumbnailPrompt({ text: 'Rani', subject: 'A mechanic saves an old car.', aspect: '9:16', hasReference: false });
    expect(prompt).toMatch(/9:16 YouTube Shorts cover/);
    expect(prompt).not.toMatch(/attached picture/);
  });
});
