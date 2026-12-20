import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { postTitle, critiquePrompt, extrasOf, ideasNextTool, kitOf, packagePrompt, packageSystem, parseCritique, parsePackage, scenesOf, silenced, withContinuity, beatSecondsOf, BEAT_MIN_SECONDS, lengthRangeOf, captionLinesOf } from './automation.js';

/**
 * A reply in the shape models answer this with — a line of preamble and a
 * fenced block. Not yet a capture from a real run: replace it with the first
 * `ideas.package` output from nova (CLAUDE.md: test a parser against a
 * captured response).
 */
const REPLY = `Here is the continuation and the post:
\`\`\`json
{
  "continuationPrompt": "Continuing the same hyper-realistic macro shot: the hand lifts the tiny crystal pan and tilts the golden miniature omelette onto a crystal plate, prismatic light leaks and caustic reflections dancing across the glass kitchen, soft bokeh, gentle sizzle fading, photorealistic, 8K.",
  "title": "Cooking a Tiny Omelette in a Kitchen Made of Crystal",
  "description": "A hand cooks a miniature omelette in a kitchen carved from crystal, sunlight throwing rainbows across every tiny pan.\\n#asmr #miniature #crystal",
  "caption": "The tiniest breakfast, in the shiniest kitchen ✨🍳",
  "hashtags": ["#ASMR", "miniature cooking", "crystal", "satisfying", "tinyfood"]
}
\`\`\``;

const scene = (subject: string) => `A close-up of adult hands tipping a clear mason jar over a white plate as tiny ${subject} tumble out, warm side light, 8k.`;

const FOUR = JSON.stringify({
  scenes: [scene('bunnies'), scene('kittens'), scene('ducklings')],
  subjects: ['pandas', 'bunnies', 'kittens', 'ducklings'],
  title: 'Four tiny animals, one jar',
  description: 'Tiny animals tumble out of a jar.',
  caption: 'Which one is cutest? 🐼',
  hashtags: ['asmr', 'cute'],
});

describe('ideas.package', () => {
  const input = { videoPrompt: scene('pandas'), sceneSeconds: 8, sceneCount: 4 };

  it('reads the scenes and the post out of a fenced reply, cleaning the tags', () => {
    const packaged = parsePackage(REPLY, 'fallback');
    expect(packaged?.scenes[0]).toMatch(/^Continuing the same hyper-realistic macro shot/);
    expect(packaged?.title).toBe('Cooking a Tiny Omelette in a Kitchen Made of Crystal');
    expect(packaged?.hashtags).toEqual(['asmr', 'miniaturecooking', 'crystal', 'satisfying', 'tinyfood']);
  });

  it('refuses a reply with no usable scene', () => {
    expect(parsePackage('{"title": "x", "continuationPrompt": ""}', 'fallback')).toBeNull();
    expect(parsePackage('{"title": "x", "scenes": ["too short"]}', 'fallback')).toBeNull();
    expect(parsePackage('I cannot help with that.', 'fallback')).toBeNull();
  });

  it('makes a YouTube and a Facebook entry, with the hashtags on the caption', () => {
    const kit = kitOf(parsePackage(REPLY, 'fallback')!);
    expect(kit.map((entry) => entry.platform)).toEqual(['youtube', 'facebook']);
    expect(kit[0]).toMatchObject({ title: 'Cooking a Tiny Omelette in a Kitchen Made of Crystal', tags: expect.arrayContaining(['asmr']) });
    expect(kit[1]?.caption).toMatch(/#asmr #miniaturecooking/);
  });

  it('asks a story for every beat, each from the last frame, ending resolved', () => {
    const prompt = packagePrompt({ ...input, videoPrompt: 'A macro shot of a glass fruit.' });
    expect(prompt).toContain('A macro shot of a glass fruit.');
    expect(prompt).toMatch(/all 4 scenes/);
    expect(prompt).toMatch(/last frame/);
    expect(prompt).toMatch(/RESOLVES the story/);
    expect(prompt).toMatch(/At most one character speaks/);
    expect(prompt).toMatch(/3 broad .* 3 niche .* 2 that are trending this week/);
  });

  it('asks a showcase for three more subjects, each different, rendered from text', () => {
    const prompt = packagePrompt({ ...input, format: 'showcase' });
    expect(prompt).toMatch(/scenes 2 to 4/);
    expect(prompt).toMatch(/DIFFERENT subject/);
    expect(prompt).toMatch(/rendered from text alone/);
    expect(prompt).not.toMatch(/last frame/);
  });

  it('asks a set topic for the empty set as a still, then every scene on it', () => {
    const prompt = packagePrompt({ ...input, format: 'set' });
    expect(prompt).toMatch(/"setPrompt"/);
    expect(prompt).toMatch(/NO subject/);
  });

  it('writes the post in the topic\'s language, and dialogue in its own script', () => {
    const prompt = packagePrompt({ ...input, language: 'Hindi' });
    expect(prompt).toMatch(/spoken line is in Hindi/);
    expect(prompt).toMatch(/post it, in Hindi/);
  });

  it('lifts the existing-character rule only for a fan-art topic', () => {
    expect(packageSystem({ sceneCount: 4, sceneSeconds: 8 })).toMatch(/or an existing character/);
    const fanArt = packageSystem({ sceneCount: 4, sceneSeconds: 8, originality: 'fan-art' });
    expect(fanArt).toMatch(/existing characters may be named/);
    expect(fanArt).not.toMatch(/Original only/);
  });

  it('puts a showcase\'s own scene 1 first and keeps four different subjects', () => {
    const written = scenesOf(parsePackage(FOUR, 'f')!, { ...input, format: 'showcase' });
    expect(written).toEqual({ scenes: [scene('pandas'), scene('bunnies'), scene('kittens'), scene('ducklings')] });
  });

  it('does not count a showcase\'s scene 1 twice when the model hands it back', () => {
    const echoed = parsePackage(
      JSON.stringify({ scenes: [`  ${scene('pandas').toUpperCase()} `, scene('bunnies'), scene('kittens'), scene('ducklings')], subjects: ['pandas', 'bunnies', 'kittens', 'ducklings'], title: 't' }),
      'f',
    )!;
    expect(scenesOf(echoed, { ...input, format: 'showcase', videoPrompt: scene('pandas') })).toEqual({
      scenes: [scene('pandas'), scene('bunnies'), scene('kittens'), scene('ducklings')],
    });
  });

  it('refuses a showcase that repeats a subject, or comes back short', () => {
    const repeated = parsePackage(FOUR.replace('"ducklings"]', '"Pandas"]'), 'f')!;
    expect(scenesOf(repeated, { ...input, format: 'showcase' })).toMatchObject({ problem: expect.stringMatching(/repeats/) });
    const short = parsePackage(JSON.stringify({ scenes: [scene('bunnies')], title: 't' }), 'f')!;
    expect(scenesOf(short, { ...input, format: 'showcase' })).toMatchObject({ problem: '2 of the 4 scenes came back' });
  });

  it('refuses a set topic with no still of the set', () => {
    const set = parsePackage(JSON.stringify({ scenes: [scene('a'), scene('b'), scene('c'), scene('d')], subjects: ['a', 'b', 'c', 'd'] }), 'f')!;
    expect(scenesOf(set, { ...input, format: 'set' })).toMatchObject({ problem: expect.stringMatching(/still of the set/) });
  });

  it('reads the story check: a pass, a full rewrite, and a rewrite that came back short', () => {
    expect(parseCritique('{"ok": true, "problems": []}', 4)).toEqual({ problems: [], scenes: null });
    const rewrite = JSON.stringify({ ok: false, problems: ['Scene 4 never fixes the car.'], scenes: [scene('a'), scene('b'), scene('c'), scene('d')] });
    expect(parseCritique(rewrite, 4)).toEqual({ problems: ['Scene 4 never fixes the car.'], scenes: [scene('a'), scene('b'), scene('c'), scene('d')] });
    expect(parseCritique('{"ok": false, "problems": ["x"], "scenes": ["only one scene, long enough to count"]}', 4)).toEqual({ problems: ['x'], scenes: null });
    expect(parseCritique('no verdict', 4)).toBeNull();
    expect(critiquePrompt(['one', 'two'], 'a story')).toMatch(/does the last scene resolve it/);
  });

  it('fixes a story\'s cast and place first — the channel\'s own cast word for word when it has one', () => {
    expect(packagePrompt(input)).toMatch(/"cast": every character and key object/);
    const recurring = packagePrompt({ ...input, cast: 'Aalu Mechanic: an adult potato in a denim jumpsuit.' });
    expect(recurring).toMatch(/exactly this text, unchanged — the channel's recurring cast: Aalu Mechanic/);
    expect(recurring).toMatch(/"firstFrame"/);
  });

  it('refuses a story with no cast or opening frame to draw', () => {
    const story = parsePackage(JSON.stringify({ scenes: [scene('a'), scene('b'), scene('c'), scene('d')] }), 'f')!;
    expect(scenesOf(story, { ...input, format: 'story' })).toMatchObject({ problem: expect.stringMatching(/cast or the opening frame/) });
  });

  it('says the cast and place again at the end of every story scene', () => {
    expect(withContinuity('The potato fixes the car.', 'Aalu: a potato.', 'A dusty garage.')).toBe(
      'The potato fixes the car.\nCharacters, exactly as before: Aalu: a potato.\nPlace, exactly as before: A dusty garage.\nEvery character and object appears exactly once (or exactly as many times as listed) — never a second copy, nothing new appears, nothing vanishes.',
    );
    expect(withContinuity('A shot.', '', '')).toBe('A shot.');
  });

  it('cuts each beat to its own length, inside the total asked for', () => {
    const range = { min: 30, max: 40 };
    const asked = beatSecondsOf([7, 9, 8, 10], 4, 10, range);
    expect(asked).toEqual([7, 9, 8, 10]);
    const tooShort = beatSecondsOf([6, 6, 6, 6], 4, 10, range);
    expect(tooShort.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(29.9);
    expect(tooShort.every((n) => n >= BEAT_MIN_SECONDS && n <= 10)).toBe(true);
    // No beats from the model: an even split at a total that varies.
    const low = beatSecondsOf([], 4, 10, range, () => 0);
    const high = beatSecondsOf([], 4, 10, range, () => 1);
    expect(low.reduce((a, b) => a + b, 0)).toBeCloseTo(30);
    expect(high.reduce((a, b) => a + b, 0)).toBeCloseTo(40);
    expect(lengthRangeOf({})).toBeNull();
  });

  it('judges whether a viewer would care, and whether the looks hold', () => {
    const prompt = critiquePrompt(['one', 'two'], 'a story', { cast: 'Aalu', location: 'garage' });
    expect(prompt).toMatch(/The fixed cast: Aalu/);
    expect(prompt).toMatch(/nothing random/);
    expect(prompt).toMatch(/keep the fixed cast and location exactly/);
  });

  it('hands the channel brief to every scene, and lets it win over the idea', () => {
    const prompt = packagePrompt({ ...input, format: 'showcase', direction: 'Four different glass fruits, each cut into exactly two halves.' });
    expect(prompt).toMatch(/the brief wins:\nFour different glass fruits/);
    expect(packagePrompt(input)).not.toMatch(/standing brief/);
  });

  it('still reads a reply in the two-scene shape', () => {
    expect(parsePackage('{"secondPrompt": "A second variation: tiny bunnies tumble out of a teapot onto a plate.", "title": "x"}', 'f')?.scenes).toEqual([
      'A second variation: tiny bunnies tumble out of a teapot onto a plate.',
    ]);
  });
});

describe('ideas.next', () => {
  const ctx = (claimNext: () => Promise<unknown>) =>
    ({ jobId: 'j', reportProgress: vi.fn(async () => undefined), ideas: { claimNext } }) as unknown as ToolContext;

  it('hands the claimed idea on', async () => {
    const idea = { id: 'i', topicKey: 'glass', topicLabel: 'Glass fruit', title: 'T', hook: '', story: '', videoPrompt: 'a prompt long enough', format: 'showcase', videoModel: 'Omni 1.1 Flash', originality: 'original', language: 'English', cast: '', musicBed: '', stills: false, narrator: '', direction: '' };
    const result = await ideasNextTool.execute({ topicKey: 'glass' }, ctx(async () => idea));
    expect(JSON.stringify(result)).toContain('Glass fruit');
  });

  it('fails plainly, and permanently, when the topic has run dry', async () => {
    await expect(ideasNextTool.execute({ topicKey: 'glass' }, ctx(async () => null))).rejects.toBeInstanceOf(ToolPermanentError);
  });
});

describe('stills and a narrator', () => {
  const base = { videoPrompt: 'scene one, long enough to be a prompt', sceneSeconds: 8, sceneCount: 4 };

  it('asks for a still per scene, and for narration with silent scenes, only when the topic says so', () => {
    expect(packagePrompt({ ...base, format: 'showcase' })).not.toMatch(/"stills"|"narration"/);
    const glass = packagePrompt({ ...base, format: 'showcase', stills: true });
    expect(glass).toMatch(/"stills": exactly 4 still-image prompts/);
    expect(glass).toMatch(/"stills": \[string\]/);
    const told = packagePrompt({ ...base, format: 'story', language: 'Hindi', narrator: 'hm_omega' });
    expect(told).toMatch(/NOBODY SPEAKS/);
    expect(told).toMatch(/"narration": exactly 4 lines in Hindi, in its own script/);
    // No line of dialogue is asked for inside a scene when a narrator tells it.
    expect(told).not.toMatch(/Any spoken line is in Hindi/);
  });

  it('refuses a short set of stills or narration, and a line too long for its scene', () => {
    const lines = ['एक', 'दो', 'तीन', 'चार'];
    expect(extrasOf({ stills: ['a', 'b'], narration: [] }, { stills: true, narrator: '', sceneCount: 4 })).toEqual({ problem: '2 of the 4 stills came back' });
    expect(extrasOf({ stills: [], narration: lines.slice(0, 3) }, { stills: false, narrator: 'hm_omega', sceneCount: 4 })).toEqual({ problem: '3 of the 4 narration lines came back' });
    const long = [...lines.slice(0, 3), Array.from({ length: 25 }, () => 'शब्द').join(' ')];
    expect(extrasOf({ stills: [], narration: long }, { stills: false, narrator: 'hm_omega', sceneCount: 4 })).toEqual({ problem: 'narration line 4 is too long to say inside its scene' });
    expect(extrasOf({ stills: ['a', 'b', 'c', 'd', 'e'], narration: lines }, { stills: true, narrator: 'hm_omega', sceneCount: 4 })).toEqual({ stills: ['a', 'b', 'c', 'd'], narration: lines });
  });

  it('keeps every narrated scene silent', () => {
    expect(silenced('Aalu fixes the tyre.')).toBe('Aalu fixes the tyre. Nobody speaks; no dialogue; ambient sound only.');
    expect(silenced('Nobody speaks. Aalu fixes the tyre.')).toBe('Nobody speaks. Aalu fixes the tyre.');
  });

  it('asks a particle topic for full stills and a particle look that suits it', () => {
    const prompt = packagePrompt({ videoPrompt: scene('pandas'), sceneSeconds: 10, sceneCount: 4, format: 'showcase', visual: 'particles', narrator: 'af_heart' });
    expect(prompt).toMatch(/Nothing is animated: each scene IS its still/);
    expect(prompt).toMatch(/"particles": one|Pick "particles"/);
    expect(prompt).toContain('fireflies (night, forest, nature, wonder)');
    expect(prompt).toContain('"particles": string');
  });

  it('reads the particle pick, and keeps it to a known look', () => {
    const packaged = parsePackage('{"scenes": ["A long enough scene prompt, number one."], "particles": "Fireflies", "title": "t"}', 'f');
    expect(packaged?.particles).toBe('Fireflies');
  });
});

describe("a showcase's post title", () => {
  // LittleFeast posted three different videos, three days running, all as
  // "Four Gemstone Kitchens, Four Tiny Feasts": the writer was never shown
  // the idea's own title and named every set from the shared brief.
  it("is the idea's own title — research already keeps those unique per topic", () => {
    expect(postTitle('showcase', 'Four Gemstone Kitchens, Four Tiny Feasts', 'Four amethyst macarons, four violet moods')).toBe('Four amethyst macarons, four violet moods');
    expect(postTitle('set', 'Generic', 'Four jade dumplings')).toBe('Four jade dumplings');
  });

  it("keeps the writer's title for a story, and when the idea has none", () => {
    expect(postTitle('story', 'The kettle that fell into the snow', 'Copper kettle idea')).toBe('The kettle that fell into the snow');
    expect(postTitle('showcase', 'Written title', '   ')).toBe('Written title');
  });

  it("shows the writer the idea's title", () => {
    const prompt = packagePrompt({ videoPrompt: 'A macro shot of four amethyst macarons on a violet tray, steam rising.', sceneSeconds: 10, sceneCount: 4, format: 'showcase', title: 'Four amethyst macarons, four violet moods' });
    expect(prompt).toContain('Four amethyst macarons, four violet moods');
  });
});

describe('captions', () => {
  it('captions each scene with the line its prompt quotes, else the writer\'s line', () => {
    const scenes = ['The monkey lifts his cup and says "चाय पियोगे?" with a grin.', 'The langur sips, eyes wide.', 'They clink cups.'];
    expect(captionLinesOf(scenes, ['ignored', 'First sip', 'Cheers!'], false)).toEqual(['चाय पियोगे?', 'First sip', 'Cheers!']);
  });

  it('drops the writer\'s line for a scene the story check rewrote, keeping a quoted one', () => {
    const scenes = ['He says “Wait for it” and points.', 'A new silent beat.'];
    expect(captionLinesOf(scenes, ['old', 'old caption'], true)).toEqual(['Wait for it', '']);
  });

  it('asks for quoted lines and one caption per scene only when captions are on', () => {
    const base = { videoPrompt: 'A monkey at a tea stall lifts a clay cup.', format: 'story' as const, sceneSeconds: 10, sceneCount: 3, language: 'Hindi' };
    expect(packagePrompt({ ...base, captions: true })).toMatch(/"lines": exactly 3 captions/);
    expect(packagePrompt({ ...base, captions: true })).toContain('"lines": [string]');
    expect(packagePrompt(base)).not.toContain('"lines"');
    expect(packagePrompt({ ...base, captions: true, narrator: 'af_heart' })).not.toContain('"lines"');
  });

  it('holds the payoff to the reference video\'s point', () => {
    const prompt = packagePrompt({ videoPrompt: 'A monkey at a tea stall lifts a clay cup.', format: 'story', sceneSeconds: 10, sceneCount: 4, point: 'the quiet one wins the argument' });
    expect(prompt).toContain('the quiet one wins the argument');
  });
});
