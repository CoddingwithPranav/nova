import { describe, expect, it } from 'vitest';
import { ToolTransientError } from '@homelab/tool-sdk';
import { IDEA_FIELDS, parseIdea, promptFor } from './idea.js';

const complete = Object.fromEntries(IDEA_FIELDS.map((field) => [field, `a ${field}`]));

describe('promptFor', () => {
  it('asks for one idea rather than a genre or a list', () => {
    // "Give me a video idea" reliably returns a category. The pipeline needs a
    // subject it can actually generate from.
    const prompt = promptFor({ theme: 'deep sea', tone: 'curious', durationSeconds: 30, aspect: '9:16' });
    expect(prompt).toMatch(/one specific, concrete idea/i);
    expect(prompt).toMatch(/not a genre/i);
  });

  it('carries the shape into every prompt it asks for', () => {
    // The aspect ratio has to reach the image and video prompts, or the
    // thumbnail comes back landscape for a portrait Short.
    const prompt = promptFor({ theme: 't', tone: 'calm', durationSeconds: 45, aspect: '9:16' });
    expect(prompt.match(/9:16/g)?.length).toBeGreaterThanOrEqual(3);
    expect(prompt).toMatch(/45 seconds/);
  });

  it('includes the exclusions only when there are some', () => {
    const without = promptFor({ theme: 't', tone: 'calm', durationSeconds: 30, aspect: '1:1' });
    expect(without).not.toMatch(/must NOT be about/i);
    const with_ = promptFor({
      theme: 't',
      tone: 'calm',
      durationSeconds: 30,
      aspect: '1:1',
      avoid: 'sharks',
    });
    expect(with_).toMatch(/sharks/);
  });
});

describe('parseIdea', () => {
  it('reads a bare JSON object', () => {
    expect(parseIdea(JSON.stringify(complete)).title).toBe('a title');
  });

  it('reads it out of a fenced block, and out of prose', () => {
    // Both are what a driven web app actually returns. Refusing them would make
    // the node feel broken rather than strict.
    expect(parseIdea('```json\n' + JSON.stringify(complete) + '\n```').hook).toBe('a hook');
    expect(parseIdea(`Here's the idea:\n${JSON.stringify(complete)}\nHope that helps!`).hook).toBe(
      'a hook',
    );
  });

  it('survives braces inside the script', () => {
    // A brace-counting scan, not a regex: a greedy one swallows trailing prose
    // and a lazy one stops at the first nested close.
    const idea = { ...complete, script: 'It looks like {this} up close.' };
    expect(parseIdea(`Sure!\n${JSON.stringify(idea)}\n`).script).toBe('It looks like {this} up close.');
  });

  it('survives a literal line break inside a string value', () => {
    // The regression: a web-app model's reply is typed text, not an API's
    // JSON encoder, and "script" reliably comes back with a real newline
    // instead of an escaped `\n` — which JSON.parse rejects outright. The
    // failure used to read as unexplainable, because the error message's
    // `excerpt()` collapses whitespace for display, so the very reply it
    // quoted as "not JSON" looked like valid JSON.
    const raw =
      '{"title":"a title","hook":"a hook","script":"line one\nline two",' +
      '"caption":"a caption","tags":"a tags","thumbnailPrompt":"a thumbnailPrompt",' +
      '"videoPrompt":"a videoPrompt","negativePrompt":"a negativePrompt","musicPrompt":"a musicPrompt"}';
    expect(parseIdea(raw).script).toBe('line one\nline two');
  });

  it('survives an unescaped quotation mark inside a string value', () => {
    // The other reliable regression: a model writes `the "eyes" glow` instead
    // of the escaped `the \"eyes\" glow`, and a plain JSON.parse reads the
    // string as ending right after `the `, leaving `eyes` dangling where a
    // comma or brace was expected.
    const raw =
      '{"title":"a title","hook":"Those green "eyes" aren\'t its brain.",' +
      '"script":"a script","caption":"a caption","tags":"a tags",' +
      '"thumbnailPrompt":"a thumbnailPrompt","videoPrompt":"a videoPrompt",' +
      '"negativePrompt":"a negativePrompt","musicPrompt":"a musicPrompt"}';
    expect(parseIdea(raw).hook).toBe('Those green "eyes" aren\'t its brain.');
  });

  it('does not swallow the object past a value that legitimately ends after a quote', () => {
    // The repair must not eat the real closing quote of the *last* field, or
    // every other field that follows it. Guards against the heuristic being
    // too eager to keep a string open.
    const idea = { ...complete, script: 'A "striking" reveal.' };
    const parsed = parseIdea(JSON.stringify(idea));
    expect(parsed.script).toBe('A "striking" reveal.');
    expect(parsed.musicPrompt).toBe('a musicPrompt');
  });

  it('survives values written with no quotes at all', () => {
    // The regression: `"title": The Fish That Looks Through Its Own Skull,`
    // — the model dropped the JSON string quotes around the value entirely,
    // for every field, not just one. Neither the newline repair nor the
    // stray-quote repair applies, because there is no real string here for
    // either to fix; this is the field-boundary fallback instead.
    const raw =
      '{ "title": The Fish That Looks Through Its Own Skull, ' +
      "\"hook\": Those aren't eyes on its face. Its real eyes are inside its head., " +
      '"script": Meet the barreleye fish., ' +
      '"caption": A deep-sea wonder., ' +
      '"tags": barreleye, deep sea, marine biology, ' +
      '"thumbnailPrompt": A glowing dome in the dark., ' +
      '"videoPrompt": Slow push in on the dome., ' +
      '"negativePrompt": text, watermark, cartoon, ' +
      '"musicPrompt": ambient drone, slow tempo }';
    const idea = parseIdea(raw);
    expect(idea.title).toBe('The Fish That Looks Through Its Own Skull');
    expect(idea.hook).toBe("Those aren't eyes on its face. Its real eyes are inside its head.");
    expect(idea.musicPrompt).toBe('ambient drone, slow tempo');
  });

  it('accepts tags as an array, because that is how models answer it', () => {
    const idea = { ...complete, tags: ['deep sea', 'biology'] };
    expect(parseIdea(JSON.stringify(idea)).tags).toBe('deep sea, biology');
  });

  it('refuses an answer that is prose, and quotes what it got', () => {
    // The message has to carry the reply: "the model did not answer with JSON"
    // alone leaves nobody able to tell whether the account is signed out.
    const error = (() => {
      try {
        parseIdea('I would suggest a video about the anglerfish.');
      } catch (caught) {
        return caught as Error;
      }
      return null;
    })();
    expect(error?.message).toMatch(/did not answer with JSON/);
    expect(error?.message).toMatch(/anglerfish/);
  });

  it('retries rather than fails outright — the model may just not have answered', () => {
    // Transient, not permanent: a driven web app's own hiccup answers with
    // "Sorry, something went wrong. Please try your request again." — there
    // was no attempt at the idea at all, so a `ToolPermanentError` here meant
    // the tool's own retry budget was never used and a plainly retryable
    // failure ended the run outright.
    expect(() => parseIdea('Sorry, something went wrong. Please try your request again.')).toThrow(
      ToolTransientError,
    );
  });

  it('refuses a partial answer, and names the fields that are missing', () => {
    // The failure this whole module exists for. An empty `videoPrompt` reaches
    // a generator, generates *something*, and the run goes green having made
    // the wrong video — far worse than a failure that says why.
    const partial = { ...complete, videoPrompt: '', musicPrompt: '   ' };
    expect(() => parseIdea(JSON.stringify(partial))).toThrow(/videoPrompt, musicPrompt/);
  });

  it('takes the first idea when the model answers with a list of them', () => {
    // Asked for one and given several. Taking the first is the same
    // forgiveness as accepting a fence — the answer is there, only the
    // container is wrong, and refusing it would fail a run over packaging.
    const second = { ...complete, title: 'the second one' };
    expect(parseIdea(JSON.stringify([complete, second])).title).toBe('a title');
  });

  it('trims, so a padded field is not mistaken for a real one', () => {
    expect(parseIdea(JSON.stringify({ ...complete, title: '  Padded  ' })).title).toBe('Padded');
  });
});

describe('song and story formats', () => {
  const base = {
    title: 'T',
    hook: 'H',
    script: 'S',
    caption: 'C',
    tags: 'a, b, c, d, e',
    thumbnailPrompt: 'thumb',
    videoPrompt: 'video',
    negativePrompt: 'neg',
    musicPrompt: 'music',
  };

  it('asks for lyrics on a song, and a style guide plus scenes on a story', () => {
    const song = promptFor({ theme: 't', tone: 'calm', durationSeconds: 120, aspect: '16:9', format: 'song' });
    expect(song).toMatch(/"lyrics"/);
    expect(song).not.toMatch(/"scenes"/);
    expect(song).toMatch(/loop for the whole track/);

    const story = promptFor({ theme: 't', tone: 'funny', durationSeconds: 32, aspect: '9:16', format: 'story', sceneCount: 3 });
    expect(story).toMatch(/exactly 3 objects/);
    expect(story).toMatch(/"styleGuide"/);
    expect(story).toMatch(/3 verses/);
    // Each scene after the first is animated from the previous scene's last
    // frame, so its prompt has to continue the action, not re-establish it.
    expect(story).toMatch(/opens on the exact closing frame of the previous scene/);

    // A plain video asks for none of it, so nothing downstream changes.
    expect(promptFor({ theme: 't', tone: 'calm', durationSeconds: 30, aspect: '9:16' })).not.toMatch(/"lyrics"/);
  });

  it('keeps a story gentle for children and lets a sketch for adults land a punchline', () => {
    const kids = promptFor({ theme: 't', tone: 'funny', durationSeconds: 32, aspect: '9:16', format: 'story', audience: 'children aged three to six' });
    expect(kids).toMatch(/Gentle, safe for young children/);
    expect(kids).toMatch(/simple children's song/);

    const unstated = promptFor({ theme: 't', tone: 'funny', durationSeconds: 32, aspect: '9:16', format: 'story' });
    expect(unstated).toMatch(/Gentle, safe for young children/);

    const adults = promptFor({ theme: 't', tone: 'funny', durationSeconds: 32, aspect: '9:16', format: 'story', audience: 'adults who like absurd comedy' });
    expect(adults).not.toMatch(/safe for young children/);
    expect(adults).toMatch(/set-up, escalation, twist, punchline/);
    expect(adults).toMatch(/a short funny song/);
  });

  it('writes the words in the language asked for, and keeps the generator prompts in English', () => {
    const hindi = promptFor({ theme: 't', tone: 'calm', durationSeconds: 120, aspect: '16:9', format: 'song', language: 'Hindi' });
    expect(hindi).toMatch(/complete lyrics in Hindi/);
    expect(hindi).toMatch(/"lyrics" and "title" and "caption" are written in Hindi|are written in Hindi, in its own script/);
    expect(hindi).toMatch(/"videoPrompt", "musicPrompt".*stay in English/);

    // Unset, or blank, is English — and says nothing about language at all.
    const english = promptFor({ theme: 't', tone: 'calm', durationSeconds: 120, aspect: '16:9', format: 'song', language: ' ' });
    expect(english).toMatch(/complete lyrics in English/);
    expect(english).not.toMatch(/^Language:/m);
  });

  it('returns lyrics for a song and refuses a song without them', () => {
    const idea = parseIdea(JSON.stringify({ ...base, lyrics: '[Verse 1]\nline' }), { format: 'song' });
    expect(idea.lyrics).toBe('[Verse 1]\nline');
    expect(idea.scenes).toEqual([]);
    expect(() => parseIdea(JSON.stringify(base), { format: 'song' })).toThrow(/without: lyrics/);
    // And a plain video ignores lyrics the model volunteered.
    expect(parseIdea(JSON.stringify({ ...base, lyrics: 'x' })).lyrics).toBe('');
  });

  it('returns exactly the scenes asked for, each with the style guide prepended', () => {
    const reply = JSON.stringify({
      ...base,
      lyrics: 'v1\nv2',
      styleGuide: '2D cartoon, flat colours. Pip is a small orange fox in a blue scarf.',
      scenes: [
        { prompt: 'Pip wakes up in a burrow, camera pushes in', line: 'Pip woke up.' },
        { prompt: '2D cartoon, flat colours. Pip is a small orange fox in a blue scarf. Pip runs out', line: 'Off he went.' },
      ],
    });
    const idea = parseIdea(reply, { format: 'story', sceneCount: 2 });
    expect(idea.scenes).toHaveLength(2);
    expect(idea.scenes[0]).toEqual({
      prompt: '2D cartoon, flat colours. Pip is a small orange fox in a blue scarf. Pip wakes up in a burrow, camera pushes in',
      line: 'Pip woke up.',
      durationSeconds: 15,
      frame: '',
    });
    // Already guided: not doubled.
    expect(idea.scenes[1]!.prompt.match(/2D cartoon/g)).toHaveLength(1);
  });

  it('refuses the wrong number of scenes, and a scene missing its prompt or line', () => {
    const story = (scenes: unknown) =>
      JSON.stringify({ ...base, lyrics: 'l', styleGuide: 'style', scenes });
    expect(() => parseIdea(story([{ prompt: 'a', line: 'b' }]), { format: 'story', sceneCount: 2 })).toThrow(
      /1 scene, not 2/,
    );
    expect(() =>
      parseIdea(story([{ prompt: 'a', line: 'b' }, { prompt: '', line: 'c' }]), { format: 'story', sceneCount: 2 }),
    ).toThrow(/Scene 2 came back without a prompt/);
    expect(() =>
      parseIdea(story([{ prompt: 'a', line: 'b' }, { prompt: 'c' }]), { format: 'story', sceneCount: 2 }),
    ).toThrow(/Scene 2 came back without a line/);
  });

  it('unwraps scenes the model nested one level too deep', () => {
    const reply = JSON.stringify({
      ...base,
      lyrics: 'l',
      styleGuide: 'style',
      scenes: [[{ prompt: 'a', line: 'b' }, { prompt: 'c', line: 'd' }]],
    });
    expect(parseIdea(reply, { format: 'story', sceneCount: 2 }).scenes.map((scene) => scene.line)).toEqual(['b', 'd']);
  });

  it('accepts the field spellings a model drifts to', () => {
    const reply = JSON.stringify({
      ...base,
      lyrics: 'l',
      styleGuide: 'style',
      scenes: [
        { videoPrompt: 'a', narration: 'b' },
        { prompt: 'c', text: 'd' },
      ],
    });
    const idea = parseIdea(reply, { format: 'story', sceneCount: 2 });
    expect(idea.scenes.map((scene) => scene.line)).toEqual(['b', 'd']);
  });
});

describe('a series: fixed cast, spoken dialogue, longer scenes', () => {
  const base = {
    title: 'T',
    hook: 'H',
    script: 'Aloo: Bhai, mere bina kuch nahi banta!',
    caption: 'C',
    tags: 'a, b, c, d, e',
    thumbnailPrompt: 'thumb',
    videoPrompt: 'video',
    negativePrompt: 'neg',
    musicPrompt: 'music',
  };
  const CAST = 'Glossy 3D cartoon. Aloo is a round golden potato with a tiny moustache.';
  const series = {
    theme: 'Aloo ki shaadi',
    tone: 'funny',
    durationSeconds: 30,
    aspect: '9:16',
    format: 'story' as const,
    sceneCount: 3,
    language: 'Hinglish (Roman-script Hindi)',
    cast: CAST,
    speech: 'dialogue' as const,
    sceneSeconds: 10,
  };

  it('asks for the lines inside each scene prompt, in the language, and no song', () => {
    const prompt = promptFor(series);
    expect(prompt).toMatch(/ending with what is said in it/);
    expect(prompt).toMatch(/spoken lines per scene in Hinglish/);
    expect(prompt).toMatch(/no narrator, no singing/);
    expect(prompt).not.toMatch(/^"lyrics" —/m);
    expect(prompt).toMatch(/15 seconds/);
    expect(prompt).not.toMatch(/\b(8|10) seconds/);
    // Hinglish is typed in Latin letters, not Devanagari.
    expect(prompt).toMatch(/in Latin letters/);
    expect(prompt).not.toMatch(/not transliterated/);
    expect(prompt).toMatch(/except the words a character speaks/);
  });

  it('holds the model to the fixed cast', () => {
    const prompt = promptFor(series);
    expect(prompt).toContain(CAST);
    expect(prompt).toMatch(/no other main characters/);
    expect(prompt).toMatch(/"styleGuide" — the fixed cast and style above, repeated word for word/);
  });

  it('leaves a sung story exactly as it was', () => {
    const sung = promptFor({ ...series, cast: undefined, speech: undefined, sceneSeconds: undefined, language: undefined });
    expect(sung).toMatch(/"lyrics"/);
    expect(sung).toMatch(/one sentence of the story told over it/);
    expect(sung).toMatch(/15 seconds/);
  });

  it('uses the cast as the style guide, needs no lyrics, and times every scene at 15 s whatever the graph asked', () => {
    const reply = JSON.stringify({
      ...base,
      styleGuide: 'A paraphrase of the cast that drifted.',
      scenes: [
        { prompt: 'Aloo walks in. Aloo says: "Main aa gaya!"', line: 'Aloo: Main aa gaya!' },
        { prompt: 'Mirchi glares. Mirchi says: "Zyada hero mat ban!"', line: 'Mirchi: Zyada hero mat ban!' },
        { prompt: 'The bride is Samosa.', line: 'Aloo: Samosa.' },
      ],
    });
    const idea = parseIdea(reply, { format: 'story', sceneCount: 3, cast: CAST, speech: 'dialogue', sceneSeconds: 10 });
    expect(idea.styleGuide).toBe(CAST);
    expect(idea.lyrics).toBe('');
    expect(idea.scenes.every((scene) => scene.prompt.startsWith(CAST))).toBe(true);
    expect(idea.scenes.map((scene) => scene.durationSeconds)).toEqual([15, 15, 15]);
  });

  it('still demands lyrics from a sung story', () => {
    const reply = JSON.stringify({
      ...base,
      styleGuide: 's',
      scenes: [
        { prompt: 'a', line: 'b' },
        { prompt: 'c', line: 'd' },
      ],
    });
    expect(() => parseIdea(reply, { format: 'story', sceneCount: 2 })).toThrow(/without: lyrics/);
  });
});

describe('a reply with a second object pasted into the first', () => {
  it('reads the complete object rather than failing on the broken one', () => {
    // Seen live from the Gemini web app: the first object's `script` string
    // is cut off by a second, complete reply — `…turning{\n  "title": …`.
    const complete = JSON.stringify({
      title: 'The Cloud Who Sneezed a Rainbow',
      hook: 'h',
      script: 's',
      caption: 'c',
      tags: 'a, b, c, d, e',
      thumbnailPrompt: 't',
      videoPrompt: 'v',
      negativePrompt: 'n',
      musicPrompt: 'm',
      lyrics: 'l1\nl2',
      styleGuide: 'style',
      scenes: [
        { prompt: 'p1', line: 'l1' },
        { prompt: 'p2', line: 'l2' },
      ],
    }, null, 2);
    const garbled = `{\n  "title": "Broken",\n  "hook": "h",\n  "script": "Big thunderheads laughed, turning${complete}`;
    const idea = parseIdea(garbled, { format: 'story', sceneCount: 2 });
    expect(idea.title).toBe('The Cloud Who Sneezed a Rainbow');
    expect(idea.scenes).toHaveLength(2);
  });

  it('is transient when the model miscounts scenes or leaves a field out — the next attempt is a new draw', () => {
    const base = { title: 'T', hook: 'H', script: 'S', caption: 'C', tags: 't', thumbnailPrompt: 'a', videoPrompt: 'b', negativePrompt: 'c', musicPrompt: 'd' };
    expect(() => parseIdea(JSON.stringify({ ...base, lyrics: 'l', styleGuide: 's', scenes: [] }), { format: 'story', sceneCount: 2 })).toThrow(ToolTransientError);
    expect(() => parseIdea(JSON.stringify({ ...base, title: '' }))).toThrow(ToolTransientError);
  });
});

describe('platform captions', () => {
  it('asks for a caption per platform and a hook in the first two seconds', () => {
    const prompt = promptFor({ theme: 't', tone: 'curious', durationSeconds: 30, aspect: '9:16' });
    expect(prompt).toContain('"captionInstagram"');
    expect(prompt).toContain('"captionFacebook"');
    expect(prompt).toContain('first two seconds');
    expect(prompt).toContain('inviting a comment');
  });

  it('takes the captions the model wrote, each ending with the disclosure', () => {
    const idea = parseIdea(
      JSON.stringify({ ...complete, captionInstagram: 'Reel words #a #b', captionFacebook: 'Would you?', captionTiktok: 'tt #x', captionYoutube: 'Line one.\nMore.' }),
    );
    expect(idea.captions.instagram).toBe('Reel words #a #b\n\nMade with AI.');
    expect(idea.captions.facebook).toBe('Would you?\n\nMade with AI.');
    expect(idea.captions.youtube).toBe('Line one.\nMore.\n\nMade with AI.');
  });

  it('builds them from the caption and tags when the model left them out, and never repeats the disclosure', () => {
    const idea = parseIdea(JSON.stringify({ ...complete, caption: 'A fact. And more.', tags: 'honey, bees, science', captionTiktok: 'Already AI-generated stuff' }));
    expect(idea.captions.instagram).toBe('A fact. And more.\n\n#honey #bees #science\n\nMade with AI.');
    expect(idea.captions.facebook).toBe('A fact. What do you think?\n\nMade with AI.');
    expect(idea.captions.tiktok).toBe('Already AI-generated stuff');
    expect(idea.captions.youtube).toContain('#honey');
  });
});

describe('arcs: four parts that close, then a fresh situation', () => {
  const base = {
    theme: 'Pip finds a giant strawberry',
    tone: 'curious',
    durationSeconds: 30,
    aspect: '9:16',
    format: 'story' as const,
    sceneCount: 3,
    sceneSeconds: 10,
    cast: 'Pip: a tiny girl with pearl hair clips.',
    speech: 'silent' as const,
  };
  const remembered = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ episode: index + 1, title: `E${index + 1}`, recap: `what happened in ${index + 1}`, arcTitle: 'The Strawberry Heist' }));
  const arc = (episode: number) => ({ name: 'Shiny', episode, previously: remembered(episode - 1), mode: 'arcs' as const, arcLength: 4 });

  it('opens a new arc on part 1 and asks for its title', () => {
    const prompt = promptFor({ ...base, series: arc(1) });
    expect(prompt).toMatch(/part 1 of 4 of a NEW arc/i);
    expect(prompt).toMatch(/"arcTitle"/);
    expect(prompt).toMatch(/end on a small hook/i);
  });

  it('continues the arc in the middle, and closes it on the last part', () => {
    expect(promptFor({ ...base, series: arc(2) })).toMatch(/part 2 of 4 of the arc "The Strawberry Heist"/);
    expect(promptFor({ ...base, series: arc(2) })).toMatch(/pick up where part 1 ended/i);
    const last = promptFor({ ...base, series: arc(4) });
    expect(last).toMatch(/part 4 of 4/);
    expect(last).toMatch(/close it cleanly/i);
    expect(last).toMatch(/no cliffhanger/i);
    expect(last).toMatch(/watched back to back/i);
  });

  it('starts a fresh arc after the last one closed, with the same cast', () => {
    const prompt = promptFor({ ...base, series: arc(5) });
    expect(prompt).toMatch(/part 1 of 4 of a NEW arc/i);
    expect(prompt).toMatch(/none of the episodes above used/i);
    expect(prompt).toMatch(/cast, the world/i);
    // The earlier arc is still remembered — a callback is welcome.
    expect(prompt).toMatch(/Episode 4, "E4"/);
  });

  it('keeps the episode number out of the title in arc mode too', () => {
    expect(promptFor({ ...base, series: arc(3) })).toMatch(/does NOT contain "Part 3"/);
  });

  it('follows a creative direction when one is given, and writes a silent story with sound design', () => {
    const prompt = promptFor({ ...base, direction: 'MACRO BOKEH EVERYWHERE. Loop the ending.' });
    expect(prompt).toContain('MACRO BOKEH EVERYWHERE');
    expect(prompt).toMatch(/creative direction/i);
    expect(prompt).toMatch(/no dialogue, no narration/i);
    expect(prompt).toMatch(/sound design/i);
    expect(prompt).not.toMatch(/^"lyrics" —/m);
    expect(prompt).not.toMatch(/ending with what is said in it/);
  });

  it('asks every scene for an opening still, and shapes three scenes as hook, escalation, payoff', () => {
    const prompt = promptFor(base);
    expect(prompt).toMatch(/"frame"/);
    expect(prompt).toMatch(/opening still/i);
    expect(prompt).toMatch(/scene 1 .*hook/i);
    expect(prompt).toMatch(/scene 3 .*payoff/i);
  });
});

describe('parsing an arc episode', () => {
  const reply = JSON.stringify({
    title: 'T', hook: 'H', script: 'S', caption: 'C', tags: 'a, b', thumbnailPrompt: 't', videoPrompt: 'v', negativePrompt: 'n', musicPrompt: 'm',
    styleGuide: 'Pip: a tiny girl.',
    arcTitle: 'The Strawberry Heist',
    scenes: [
      { prompt: 'Pip sees the berry.', line: 'Pip sees it.', frame: 'Pip at the edge of a giant strawberry, macro.' },
      { prompt: 'Pip climbs.', line: 'She climbs.', frame: 'Pip halfway up.' },
      { prompt: 'Pip bites.', line: 'She bites.' },
    ],
  });

  it('keeps each scene\'s frame prompt with the style guide in front, and an empty one when the model left it out', () => {
    const idea = parseIdea(reply, { format: 'story', sceneCount: 3, cast: 'Pip: a tiny girl.', speech: 'silent', sceneSeconds: 10 });
    expect(idea.scenes[0]!.frame).toBe('Pip: a tiny girl. Pip at the edge of a giant strawberry, macro.');
    expect(idea.scenes[2]!.frame).toBe('');
    expect(idea.lyrics).toBe('');
    expect(idea.arcTitle).toBe('The Strawberry Heist');
  });
});
