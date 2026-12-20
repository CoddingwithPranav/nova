import { describe, expect, it } from 'vitest';
import { parseStoryboard } from './storyboard.js';

describe('parseStoryboard', () => {
  it('reads a fenced reply and repairs drift', () => {
    const reply = 'Here is the plan:\n```json\n{"style":"Soft morning light, 35mm.","shots":[{"prompt":"A kettle on a gas flame","camera":"macro","duration":3,"caption":"6 AM"},{"description":"Steam against a window","camera":"spinning wildly","durationSeconds":40},{"prompt":""}]}\n```';
    expect(parseStoryboard(reply)).toEqual({
      style: 'Soft morning light, 35mm.',
      shots: [
        { prompt: 'A kettle on a gas flame', camera: 'macro', durationSeconds: 3, caption: '6 AM', voice: '' },
        { prompt: 'Steam against a window', camera: '', durationSeconds: 20, caption: '', voice: '' },
      ],
    });
  });

  it('is null when there is no shot list', () => {
    expect(parseStoryboard('I cannot help with that.')).toBeNull();
  });
});
