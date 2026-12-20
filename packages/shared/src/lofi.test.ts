import { describe, expect, it } from 'vitest';
import { chapterLines, chapterStamp, LOFI_TRACKS, lofiMixProblems, lofiMixSchema, type LofiMix } from './lofi.js';

const prompt = (lead: string) =>
  `A peaceful lofi hip hop instrumental, 74 BPM: ${lead} over jazzy maj7 chords, dusty boom-bap drums, vinyl crackle and soft rain. Strictly instrumental: no vocals, no singing.`;
const leads = ['Rhodes piano', 'nylon guitar', 'muted trumpet', 'kalimba', 'vibraphone', 'flute', 'cello'];

const mix = (over: Partial<LofiMix> = {}): LofiMix =>
  lofiMixSchema.parse({
    mood: 'rainy night study',
    scene: 'a desk by a rain-streaked window',
    bpmLow: 72,
    bpmHigh: 78,
    keys: 'D-flat major and B-flat minor',
    ambience: 'soft rain',
    tracks: leads.map((lead, index) => ({ title: `Track ${index + 1}`, key: 'Db', bpm: 74, lead, texture: 'warm', energy: 2, prompt: prompt(lead) })),
    scenePrompt: 'A wide 16:9 illustration of the lofi character at a desk by a rain-streaked window at night, warm lamp light.',
    loopPrompt: 'Rain trickles down the glass, steam rises from the tea.',
    thumbnailText: 'rainy night',
    title: 'rainy night lofi — beats to study and relax (20 min)',
    description: 'Twenty minutes of warm, rainy-night lofi to study and unwind to.',
    tags: ['lofi', 'study music', 'rain'],
    ...over,
  });

describe('a lofi mix plan', () => {
  it('passes when every track is its own, in the band, and instrumental', () => {
    expect(lofiMixProblems(mix(), LOFI_TRACKS)).toEqual([]);
  });

  it('refuses the careless plans a listener would hear', () => {
    const base = mix();
    const twin = { ...base, tracks: base.tracks.map((track, index) => (index === 1 ? { ...track, title: 'Track 1' } : track)) };
    expect(lofiMixProblems(twin, LOFI_TRACKS)).toContain('two tracks share a title');
    const fast = { ...base, tracks: base.tracks.map((track, index) => (index === 2 ? { ...track, bpm: 88 } : track)) };
    expect(lofiMixProblems(fast, LOFI_TRACKS).join()).toMatch(/track 3 is 88 BPM/);
    const voiced = { ...base, tracks: base.tracks.map((track, index) => (index === 0 ? { ...track, prompt: track.prompt.replace(/Strictly instrumental: no vocals, no singing\./, 'A soft female voice hums along.') } : track)) };
    expect(lofiMixProblems(voiced, LOFI_TRACKS).join()).toMatch(/track 1's prompt does not rule out vocals/);
    const samey = { ...base, tracks: base.tracks.map((track) => ({ ...track, lead: 'Rhodes piano' })) };
    expect(lofiMixProblems(samey, LOFI_TRACKS).join()).toMatch(/one lead instrument carries too many/);
    expect(lofiMixProblems(base, 8)).toContain('7 tracks, not 8');
  });
});

describe('chapters', () => {
  it('stamps each track at its real start, the crossfades taken off', () => {
    // Two 3-minute tracks with a 3 s overlap: the second starts at 2:57.
    expect(chapterLines([{ title: 'Rain', seconds: 180 }, { title: 'Tea', seconds: 175 }, { title: 'Dawn', seconds: 170 }], 3)).toEqual([
      '00:00 Rain',
      '02:57 Tea',
      '05:49 Dawn',
    ]);
    expect(chapterStamp(3725)).toBe('1:02:05');
  });
});
