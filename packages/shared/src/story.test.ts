import { describe, expect, it } from 'vitest';
import { shotPrompt, STORY_SHOT_SECONDS, storyBibleSchema, storyChapters, storyProblems, storyShotRuns, storySubtitles, type StoryBible } from './story.js';

const bible = (over: Partial<StoryBible> = {}): StoryBible =>
  storyBibleSchema.parse({
    title: 'The Last Repair',
    logline: 'A humble potato mechanic must fix a stranger’s car before the monsoon floods the town road.',
    language: 'en',
    style: 'Original stylised 3D animation, soft realistic textures, warm golden-hour grade, 35 mm lens.',
    characters: [
      { id: 'aalu', name: 'Aalu', title: 'the mechanic', traits: 'patient, kind, clever with his hands', want: 'to prove himself to his boss', look: 'An adult anthropomorphic potato with expressive eyes, a worn green-blue denim jumpsuit, brown work boots and a leather tool bag.', voice: 'warm, gentle' },
      { id: 'pyaaz', name: 'Pyaaz Seth', title: 'the boss', traits: 'grumpy, proud, secretly fair', want: 'a garage that makes money', look: 'An adult anthropomorphic red onion with thick eyebrows, a white kurta and a black embroidered waistcoat.', voice: 'gruff' },
    ],
    locations: [{ id: 'garage', name: 'The garage', look: 'A small roadside auto repair garage with a rolling shutter, tools on a pegboard, oil cans.' }],
    scorePrompt: 'A warm, gentle orchestral and sitar score for a small-town story of kindness, building to a hopeful finish. Instrumental.',
    sequences: ['The breakdown', 'The storm', 'The fix'],
    shots: [
      { sequence: 1, locationId: 'garage', characterIds: ['aalu', 'pyaaz'], speakerId: 'pyaaz', line: 'Fix it before the rain, or do not come back.', action: 'Pyaaz points at the broken car while Aalu listens.', camera: 'medium two-shot' },
      { sequence: 2, locationId: 'garage', characterIds: ['aalu'], speakerId: null, line: '', action: 'Aalu works under the bonnet as rain begins.', camera: 'close-up' },
      ...Array.from({ length: 8 }, () => ({ sequence: 3, locationId: 'garage', characterIds: ['aalu'], speakerId: null, line: '', action: 'The engine roars to life and Aalu smiles.', camera: 'wide' })),
    ],
    ...over,
  });

describe('a story bible', () => {
  it('passes when every line belongs to someone on screen', () => {
    expect(storyProblems(bible())).toEqual([]);
  });

  it('refuses what a viewer would notice', () => {
    const b = bible();
    const offscreen = { ...b, shots: b.shots.map((shot, i) => (i === 0 ? { ...shot, characterIds: ['aalu'] } : shot)) };
    expect(storyProblems(offscreen).join()).toMatch(/spoken by "pyaaz", who is not in the shot/);
    const stranger = { ...b, shots: b.shots.map((shot, i) => (i === 1 ? { ...shot, characterIds: ['gobhi'] } : shot)) };
    expect(storyProblems(stranger).join()).toMatch(/"gobhi", who is never introduced/);
    const speech = { ...b, shots: b.shots.map((shot, i) => (i === 0 ? { ...shot, line: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twenty-one twenty-two twenty-three twenty-four twenty-five twenty-six twenty-seven twenty-eight twenty-nine thirty thirty-one thirty-two thirty-three thirty-four thirty-five' } : shot)) };
    expect(storyProblems(speech).join()).toMatch(/35 words/);
    const backwards = { ...b, shots: [...b.shots].reverse() };
    expect(storyProblems(backwards).join()).toMatch(/goes back to an earlier sequence/);
  });

  it('writes each shot with the looks restated and one voice tied to how its speaker looks', () => {
    const b = bible();
    const prompt = shotPrompt(b, b.shots[0]!);
    expect(prompt).toMatch(/^Original stylised 3D animation/);
    expect(prompt).toMatch(/An adult anthropomorphic potato/);
    expect(prompt).toMatch(/Only one character speaks: An adult anthropomorphic red onion with thick eyebrows, a white kurta and a black embroidered waistcoat says in English, with clear lip-sync: "Fix it before the rain/);
    expect(shotPrompt(b, b.shots[1]!)).toMatch(/Nobody speaks/);
  });

  it('times a film by its own shot length — one written before 15 s shots finishes at 8', () => {
    const before = bible();
    expect(before.shotSeconds).toBe(8);
    expect(storyShotRuns(before)).toBeCloseTo(7.6);
    expect(storySubtitles(before)).toMatch(/^1\n00:00:00,300 --> 00:00:07,300\n/);
    const now = bible({ shotSeconds: STORY_SHOT_SECONDS });
    expect(storySubtitles(now)).toMatch(/^1\n00:00:00,300 --> 00:00:14,300\n/);
    expect(storyChapters(now)[1]).toBe('00:14 The storm');
  });
});
