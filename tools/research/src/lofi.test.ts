import { describe, expect, it } from 'vitest';
import { lofiKit, lofiPrompt, parseLofiMix } from './lofi.js';

const leads = ['Rhodes piano', 'nylon guitar', 'muted trumpet', 'kalimba', 'vibraphone', 'flute', 'cello'];
const reply = (over: Record<string, unknown> = {}) =>
  'Here is the mix:\n```json\n' +
  JSON.stringify({
    mood: 'rainy night study',
    scene: 'a desk by a rain-streaked window',
    bpmLow: 72,
    bpmHigh: 78,
    keys: 'D-flat major and B-flat minor',
    ambience: 'soft rain',
    tracks: leads.map((lead, index) => ({
      title: `Window Light ${index + 1}`,
      key: 'Db',
      bpm: 74 + (index % 3),
      lead,
      texture: 'warm tape',
      energy: 2,
      prompt: `A peaceful lofi hip hop instrumental, 74 BPM in D-flat: ${lead} over jazzy maj7 chords, dusty drums, warm bass, vinyl crackle and soft rain. Strictly instrumental: no vocals, no singing, no humming, no spoken words.`,
    })),
    scenePrompt: 'A wide 16:9 illustration of the lofi listener at her desk by a rain-streaked window at night, warm lamp light, the cat asleep.',
    loopPrompt: 'Rain trickles down the window glass; the camera does not move.',
    thumbnailText: 'rainy night',
    title: 'rainy night lofi — beats to study and relax (20 min)',
    description: 'Warm keys and soft rain for a long night of study. Settle in, the tea is still warm.',
    tags: ['rainy lofi', 'study music', 'chill beats'],
    ...over,
  }) +
  '\n```';

describe('lofi.plan', () => {
  it('reads a sound plan out of a fenced reply', () => {
    const read = parseLofiMix(reply(), 7);
    expect('mix' in read && read.mix.tracks.map((track) => track.lead)).toEqual(leads);
  });

  it('asks again when the plan would sound careless', () => {
    expect(parseLofiMix(reply({ bpmHigh: 95 }), 7)).toMatchObject({ problem: expect.stringMatching(/bpmHigh/) });
    expect(parseLofiMix(reply(), 8)).toMatchObject({ problem: '7 tracks, not 8' });
    expect(parseLofiMix('no plan today', 7)).toEqual({ problem: 'no mix in the reply' });
  });

  it("names the channel's past mixes so a mood does not come round again", () => {
    const prompt = lofiPrompt({ trackCount: 7, character: 'A lofi listener.' }, [{ title: 'autumn library lofi', mood: 'autumn library', leads: ['cello'] }]);
    expect(prompt).toMatch(/choose a different mood and scene[\s\S]*autumn library lofi/);
    expect(prompt).toMatch(/no lead on more than 3 tracks/);
    expect(prompt).toMatch(/Strictly instrumental/);
  });

  it('discloses the AI on the post, and leaves the chapters to the real tracks', () => {
    const read = parseLofiMix(reply(), 7);
    if (!('mix' in read)) throw new Error('unreadable');
    const [youtube] = lofiKit(read.mix);
    expect(youtube?.description).toMatch(/generated with AI/);
    expect(youtube?.settings?.['Altered content']).toMatch(/Yes/);
  });
});
