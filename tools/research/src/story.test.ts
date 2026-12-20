import { describe, expect, it } from 'vitest';
import { critiqueOutlinePrompt, outlineProblems, outlinePrompt, outlineRepairPrompt, shotsPrompt, silentWhenUnsaid } from './story.js';

const outline = {
  title: 'The Last Repair',
  logline: 'A potato mechanic must fix a stranger’s car before the monsoon floods the road.',
  style: 'Original stylised 3D animation, warm grade, 35 mm.',
  characters: [{ id: 'aalu', name: 'Aalu', title: 'the mechanic', traits: 'patient, kind', want: 'to prove himself', look: 'An adult anthropomorphic potato in a worn green-blue denim jumpsuit and brown work boots.', voice: 'warm' }],
  locations: [{ id: 'garage', name: 'The garage', look: 'A small roadside auto repair garage with a rolling shutter.' }],
  sequences: [
    { name: 'The breakdown', beat: 'A stranger’s car dies outside the garage.', shots: 8 },
    { name: 'The storm', beat: 'Rain comes early and the part is missing.', shots: 8 },
    { name: 'The fix', beat: 'Aalu builds the part from scrap and wins.', shots: 8 },
  ],
  scorePrompt: 'A warm, gentle orchestral and sitar score building to a hopeful finish. Instrumental.',
};

describe('story.bible', () => {
  it('asks for a blockbuster shape, fixed looks, and a new story each episode', () => {
    const prompt = outlinePrompt({ world: 'Aalu the potato mechanic.', language: 'hi', shots: 72 }, [{ title: 'Lost Key', logline: 'Aalu finds a key.' }]);
    expect(prompt).toMatch(/exactly 72 shots/);
    expect(prompt).toMatch(/inciting incident lands inside the first minute/);
    expect(prompt).toMatch(/all-is-lost/);
    expect(prompt).toMatch(/Characters speak Hindi/);
    expect(prompt).toMatch(/tell a new story[\s\S]*Lost Key/);
  });

  it('has the outline read by a story editor', () => {
    expect(critiqueOutlinePrompt(outline)).toMatch(/does every sequence cause the next/);
  });

  it('writes each sequence against the fixed cast, one speaker at most, in the film’s language', () => {
    const prompt = shotsPrompt(outline, 2, 'hi');
    expect(prompt).toMatch(/do not change any character/);
    expect(prompt).toMatch(/Write sequence 2, "The storm", as exactly 8 shots/);
    expect(prompt).toMatch(/at most ONE speaker/);
    expect(prompt).toMatch(/Hindi, written in Devanagari/);
  });
});

describe('outline repair', () => {
  it('names where an outline is wrong, and the repair prompt carries it', () => {
    expect(outlineProblems(null, 72)).toEqual(['no outline object in the reply']);
    const bad = { success: false, error: { issues: [{ path: ['characters', 0, 'voice'], message: 'Invalid input: expected string, received undefined' }] } } as never;
    const problems = outlineProblems(bad, 72);
    expect(problems).toEqual(['characters.0.voice: Invalid input: expected string, received undefined']);
    const repair = outlineRepairPrompt('Outline a film.', { title: 'T' }, problems);
    expect(repair).toMatch(/characters\.0\.voice/);
    expect(repair).toMatch(/"title":"T"/);
  });
});

describe('silentWhenUnsaid', () => {
  it('makes a shot with a speaker and no line a silent shot, and leaves a spoken one alone', () => {
    expect(silentWhenUnsaid({ speakerId: 'aalu', line: '  ' })).toEqual({ speakerId: null, line: '' });
    expect(silentWhenUnsaid({ speakerId: 'aalu', line: 'चलो!' })).toEqual({ speakerId: 'aalu', line: 'चलो!' });
    expect(silentWhenUnsaid({ speakerId: null, line: '' })).toEqual({ speakerId: null, line: '' });
  });
});
