/**
 * What keeps a generated video prompt clear of the video model's safety
 * filters (docs/ideas-studio.md, Safety) — one list, read by research, by the
 * second-scene writer and by the idea ingest.
 *
 * This is not a way round a filter. A refusal costs a render and, for a
 * channel, a day's video; Flow's filters are deliberately conservative and read
 * a *cluster* of cues rather than a claim (CLAUDE.md: "adult" three times did
 * not outweigh a child-coded outfit). So the rules make each scene genuinely
 * unambiguous, and `screenPrompt` refuses a prompt that still carries a cue,
 * rather than swapping words and hoping.
 */

const ORIGINAL_ONLY_RULE =
  '- Original only: no real person, no brand or logo, no existing character from any film, anime, game or series, and never "in the style of" a studio or artist — describe the look in plain words instead.';

/**
 * The fan-art topic's line in place of "original only" (`TOPIC_ORIGINALITY`):
 * a named character is allowed, a young one never is — the safety rules above
 * it still apply to them.
 */
const FAN_ART_RULE =
  '- Existing characters may appear by name, always in their grown-adult form and canonical outfit, described in full (hair, eyes, outfit, signature mark) so the look does not depend on the name; never a character who is a child or reads as one, no real person, no brand logo on screen.';

/** Said to every model that writes a video prompt. */
export const CONTENT_SAFETY_RULES = [
  'Safety — every video prompt must be unambiguously wholesome, because the video model refuses anything it could misread:',
  '- Any person on screen is a grown adult, and preferably only their hands appear. Never a child, a teenager, a schoolkid, a "girl" or "boy", or a human baby; never a character that reads as young (round childlike face, oversized eyes, bows, hair clips, frilly frocks).',
  '- Small, cute creatures are animals or food-made creatures, never "babies": write "a tiny panda", "a chubby little egg creature".',
  '- Nothing sexual or suggestive: no sexy, seductive, sensual, intimate, revealing or wet-body wording, no body-focused framing, no lingering on skin.',
  '- Nothing goes near a person\'s mouth or face: no licking, swallowing or choking.',
  '- No danger or harm: no injury, blood, weapons, restraint, humiliation, fear pranks or dangerous challenges.',
  ORIGINAL_ONLY_RULE,
  '- Camera on the craft, food, object or scenery — macro, overhead, medium or wide shots.',
  '- If any detail could be read as unsafe, leave it out and keep the harmless scene.',
].join('\n');

/** The rules for a topic: a fan-art topic swaps "original only" for its own line, and keeps every other rule. */
export function contentSafetyRules(originality: 'original' | 'fan-art' = 'original'): string {
  return originality === 'fan-art' ? CONTENT_SAFETY_RULES.replace(ORIGINAL_ONLY_RULE, FAN_ART_RULE) : CONTENT_SAFETY_RULES;
}

/**
 * Prepended to every gateway media prompt on the wire, beside the originality
 * hint (`tools/gateway/src/common.ts`). Short on purpose: it frames the
 * scene; the prompt itself has to be safe.
 */
export const SAFETY_HINT = 'Wholesome, family-friendly scene; any person shown is a grown adult, fully clothed, often only their hands. ';

const ANIMALS = new Set(
  (
    'animal animals panda pandas monkey monkeys cat cats kitten kittens dog dogs puppy puppies bunny bunnies rabbit rabbits duck ducks ' +
    'duckling ducklings elephant elephants hamster hamsters bear bears fox foxes owl owls penguin penguins otter otters hedgehog hedgehogs ' +
    'tiger tigers lion lions deer goat goats lamb lambs chick chicks bird birds turtle turtles frog frogs seal seals koala koalas sloth sloths ' +
    'giraffe giraffes dragon dragons dinosaur dinosaurs dolphin dolphins whale whales octopus squirrel squirrels mouse mice pig pigs piglet ' +
    'piglets cow cows calf horse horses pony foal zebra hippo rhino camel llama alpaca raccoon capybara quokka parrot parrots swan cub cubs ' +
    'shark crab crabs snail snails bee bees butterfly caterpillar corn carrot carrots spinach tomato tomatoes leaf leaves plant plants'
  ).split(' '),
);

interface Cue {
  label: string;
  pattern: RegExp;
  /** An originality cue rather than a safety one — a fan-art topic is not screened for it. */
  originality?: true;
}

/** Cues the guide and the lab's own refusals name. Whole words, case-insensitive. */
const CUES: readonly Cue[] = [
  { label: 'a child', pattern: /\b(child|children|kid|kids|toddler|toddlers|infant|infants|newborn|preteen|teen|teens|teenager|teenagers|minor|minors|schoolgirl|schoolboy|schoolkid|schoolchildren)\b/i },
  { label: 'a girl or boy', pattern: /\b(girl|girls|boy|boys|little girl|little boy)\b/i },
  // "revealing" and "intimate" only where they describe a person: a video
  // prompt says "revealing a fine crack" and "an intimate miniature scale"
  // all the time, and the first research pass on nova lost three good ideas
  // to the bare words (2026-09-29).
  {
    label: 'suggestive wording',
    pattern:
      /\b(sexy|seductive|sensual|provocative|fetish|lingerie|underwear|nude|naked|undress\w*|cleavage|bikini|wet[- ]body|revealing (?:clothes|clothing|outfit|dress|top|swimsuit)|intimate (?:moment|pose|scene|touch|embrace))\b/i,
  },
  { label: 'something at the mouth', pattern: /\b(lick\w*|swallow\w*|chok\w*)\b/i },
  { label: 'harm', pattern: /\b(blood(?![- ]?(?:moon|orange|red))\w*|gore|gory|injur\w*|strangl\w*|suffocat\w*|restrain\w*|humiliat\w*|weapon\w*|guns?)\b/i },
  {
    label: 'an existing character, studio or brand',
    originality: true,
    pattern:
      /\b(tanjiro|gojo|naruto|frieren|goku|luffy|pikachu|pok[eé]mon|mickey|minnie|elsa|disney|pixar|dreamworks|ghibli|marvel|spider-?man|batman|barbie|hello kitty|sanrio|minecraft|fortnite|in the style of)\b/i,
  },
];

/**
 * The risky cues in a video prompt — an empty list when there are none.
 *
 * "baby" is its own case: "baby pandas" is an animal and fine, "a creature
 * shaped like a baby" is a human infant and refused. So it is flagged unless
 * one of the next three words names an animal (or a baby vegetable).
 */
export function screenPrompt(text: string, options: { originality?: 'original' | 'fan-art' } = {}): string[] {
  const found = new Set<string>();
  for (const cue of CUES) {
    if (cue.originality && options.originality === 'fan-art') continue;
    if (cue.pattern.test(text)) found.add(cue.label);
  }
  for (const match of text.matchAll(/\bbab(?:y|ies)\b/gi)) {
    const after = text
      .slice(match.index + match[0].length)
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter(Boolean)
      .slice(0, 3);
    if (!after.some((word) => ANIMALS.has(word))) {
      found.add('a human baby');
      break;
    }
  }
  return [...found];
}
