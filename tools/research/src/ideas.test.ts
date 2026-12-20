import { describe, expect, it } from 'vitest';
import { ideasPrompt, ideasSystem, parseIdeas } from './ideas.js';

/**
 * The daily ideas list: fresh concepts for one niche, researched with web
 * search on and read back as a list. The parser is what matters — a reply is
 * typed text from a model, and a list of objects each carrying `title` and
 * `hook` is exactly the shape `extractJson` would mis-pick one of.
 */

const reply = `Here are today's concepts:
{
  "researched": ["miniature ASMR cooking is up this week", "strawberry season"],
  "ideas": [
    {"title": "The Chocolate Fountain Heist", "hook": "A strawberry taller than her, and a fountain of liquid gold", "story": "Pip drags a giant strawberry to a sparkling chocolate fountain, dips it, and the chocolate hardens into edible diamonds.", "emotion": "satisfying", "food": "strawberry, chocolate", "payoff": "the bite shatters into glitter", "loop": "she reaches for a second strawberry", "videoPrompt": "Macro 9:16 …"},
    {"title": "Pearl Pancakes", "hook": "Pancakes the size of a bed", "story": "She flips one and it lands perfectly.", "emotion": "cute", "payoff": "syrup like liquid pearls", "loop": "the pan tilts back", "videoPrompt": "…"},
    {"title": "Ramen in a Crystal Bowl", "hook": "Steam full of sparkles", "story": "…", "emotion": "cozy", "payoff": "…", "loop": "…", "videoPrompt": "…"}
  ]
}
Hope these help!`;

describe('parseIdeas', () => {
  it('reads every idea in the list, in order, with what the model researched', () => {
    const parsed = parseIdeas(reply)!;
    expect(parsed.ideas.map((idea) => idea.title)).toEqual(['The Chocolate Fountain Heist', 'Pearl Pancakes', 'Ramen in a Crystal Bowl']);
    expect(parsed.ideas[0]!.food).toBe('strawberry, chocolate');
    expect(parsed.ideas[1]!.food).toBe('');
    expect(parsed.researched).toEqual(['miniature ASMR cooking is up this week', 'strawberry season']);
  });

  it('reads a bare list of objects, and one with a literal line break inside a value', () => {
    const bare = `[{"title": "A", "hook": "h", "story": "line one
line two", "emotion": "funny", "payoff": "p", "loop": "l", "videoPrompt": "v"}, {"title": "B", "hook": "h2", "story": "s", "emotion": "cute", "payoff": "p", "loop": "l", "videoPrompt": "v"}]`;
    const parsed = parseIdeas(bare)!;
    expect(parsed.ideas.map((idea) => idea.title)).toEqual(['A', 'B']);
    expect(parsed.ideas[0]!.story).toBe('line one\nline two');
    expect(parsed.researched).toEqual([]);
  });

  it('drops an idea without a title or a hook, and duplicates by title', () => {
    const parsed = parseIdeas(`{"ideas": [{"title": "A", "hook": "h", "story": "s"}, {"title": "", "hook": "h"}, {"hook": "only"}, {"title": "a", "hook": "again", "story": "s2"}]}`)!;
    expect(parsed.ideas.map((idea) => idea.title)).toEqual(['A']);
  });

  it('returns null for prose', () => {
    expect(parseIdeas('Sorry, something went wrong. Please try again.')).toBeNull();
  });
});

describe('the ideas prompt', () => {
  it("shows the operator's example ideas, to follow and not to repeat", () => {
    const prompt = ideasPrompt({ niche: 'cute animals', count: 5, region: 'IN', language: 'English', examples: 'Capybara Spa — a capybara smooths cucumber onto a jaguar' });
    expect(prompt).toContain('Capybara Spa — a capybara smooths cucumber onto a jaguar');
    expect(prompt).toMatch(/match their kind, tone and format/);
    expect(prompt).toMatch(/never repeat them/);
    expect(ideasPrompt({ niche: 'cute animals', count: 5, region: 'IN', language: 'English' })).not.toMatch(/own examples/);
  });


  it('asks for original, researched, count-many concepts in the channel\'s direction', () => {
    const prompt = ideasPrompt({ niche: 'cute miniature sparkle food', direction: 'MACRO BOKEH', count: 10, region: 'IN', language: 'English', avoid: 'donuts' });
    expect(prompt).toMatch(/10 /);
    expect(prompt).toContain('cute miniature sparkle food');
    expect(prompt).toContain('MACRO BOKEH');
    expect(prompt).toMatch(/donuts/);
    expect(prompt).toMatch(/"ideas"/);
    expect(prompt).toMatch(/"researched"/);
    expect(prompt).toMatch(/visually different/i);
    expect(ideasSystem).toMatch(/creative director/i);
    expect(ideasSystem).toMatch(/never copy/i);
  });
});
