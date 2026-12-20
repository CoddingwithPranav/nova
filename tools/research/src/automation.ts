import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  contentSafetyRules,
  IDEAS_NEXT_TOOL_ID,
  IDEAS_PACKAGE_TOOL_ID,
  NARRATION_MAX_WORDS,
  narrationSrt,
  CAPTION_STYLES,
  captionStyleOf,
  sceneCaptionsSrt,
  PARTICLE_PRESET_HINTS,
  PARTICLE_PRESETS,
  particlePresetOf,
  screenPrompt,
  TOPIC_FORMATS,
  TOPIC_ORIGINALITY,
  TOPIC_SCENE_SECONDS,
  TOPIC_SCENES,
  TOPIC_VISUALS,
  toolResult,
  uploadKitSchema,
  type TopicFormat,
  type UploadKit,
} from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, extractJsonBy } from '@homelab/antigravity';

/**
 * An automated topic's two steps before any rendering (docs/ideas-studio.md,
 * Automation): take the topic's next unused idea, then write what the video
 * needs besides it — every scene's prompt, and the words the operator pastes
 * when they post it from the phone.
 */

// ---------------------------------------------------------------- ideas.next

const claimedSchema = z.object({
  id: z.string(),
  topicKey: z.string(),
  topicLabel: z.string().describe("The topic's name — the phone groups reviews by it."),
  title: z.string(),
  hook: z.string(),
  story: z.string(),
  videoPrompt: z.string().describe('The prompt for the first scene.'),
  format: z.enum(TOPIC_FORMATS).describe("The topic's format: story carries each scene on from the last one's final frame, showcase cuts between variations, set does so on one fixed set."),
  videoModel: z.string().describe('The Flow model the topic renders with.'),
  originality: z.enum(TOPIC_ORIGINALITY).describe('fan-art: the topic may name existing characters.'),
  language: z.string().describe("What the topic's titles and dialogue are written in."),
  cast: z.string().describe("The topic's recurring cast, word for word; empty when each video fixes its own."),
  musicBed: z.string().describe("The style of the topic's generated soundtrack; empty for none."),
  stills: z.boolean().describe('Each scene is animated from a still drawn first — bind into the scene writer.'),
  narrator: z.string().describe("The narrator's voice; empty when the scenes speak for themselves — bind into the scene writer and the voice."),
  visual: z.enum(TOPIC_VISUALS).describe('flow: the scenes render on Flow. particles: each scene is a still, animated locally with particles.'),
  particles: z.string().describe("The topic's particle look, when the scene writer's own pick is not one."),
  direction: z.string().describe("The topic's standing brief — bind into the scene writer, so every scene follows it."),
});

export const ideasNextTool = defineTool({
  id: IDEAS_NEXT_TOOL_ID,
  name: 'Next idea from a topic',
  version: '1.0.0',
  description: "Takes the topic's oldest unused idea from the Ideas page and marks it Used — one per run, never an example. A retry gets the same idea back.",
  category: 'ai',
  inputSchema: z.object({
    topicKey: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,59}$/, 'A topic key is lower-case letters, digits and dashes')
      .describe('The topic on the Ideas page whose ideas this automation makes into videos.'),
  }),
  outputSchema: claimedSchema,
  timeoutMs: 30_000,
  retry: { attempts: 2, backoffMs: 5_000 },
  idempotent: true,
  node: { icon: 'Lightbulb' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  async execute(input, ctx) {
    if (!ctx.ideas) throw new ToolPermanentError('This context has no Ideas queue to take from.');
    await ctx.reportProgress(20, `Taking the next idea from ${input.topicKey}`);
    const idea = await ctx.ideas.claimNext(input.topicKey);
    if (!idea) {
      throw new ToolPermanentError(`No unused idea in "${input.topicKey}" — research adds more on the topic's schedule.`, undefined, {
        remediation: 'Research the topic now on the Ideas page, or add an idea by hand, then retry the run.',
      });
    }
    if (!idea.videoPrompt.trim()) {
      throw new ToolPermanentError(`"${idea.title}" has no video prompt to render.`, undefined, { remediation: 'Give the idea a prompt on the Ideas page and retry.' });
    }
    await ctx.reportProgress(100, idea.title);
    return toolResult(idea, { metadata: { ideaId: idea.id, topic: idea.topicKey } });
  },
});

// ------------------------------------------------------------- ideas.package

const packageInput = z.object({
  title: z.string().trim().min(1).max(300).describe("The idea's title."),
  videoPrompt: ui(z.string().trim().min(10).max(6000).describe('The first scene, as the idea wrote it.'), { control: 'textarea' }),
  hook: ui(z.string().max(1000).optional().describe('What the viewer sees first.'), { control: 'textarea' }),
  story: ui(z.string().max(4000).optional().describe("What happens — a story's numbered beats, or a showcase's numbered subjects."), { control: 'textarea' }),
  topicLabel: z.string().max(120).optional().describe('The topic, for the hashtags and the tone.'),
  sceneSeconds: z.number().int().min(4).max(15).default(TOPIC_SCENE_SECONDS).describe('How long each scene runs.'),
  sceneCount: z.number().int().min(2).max(6).default(TOPIC_SCENES).describe('How many scenes the video has.'),
  format: z
    .enum(TOPIC_FORMATS)
    .optional()
    .describe("story: one story told across the scenes, each from the last one's final frame. showcase: a different variation per scene, each from text. set: a showcase on one fixed set drawn once. Story when unset."),
  originality: z.enum(TOPIC_ORIGINALITY).optional().describe('fan-art: existing characters may be named. Original when unset.'),
  language: z.string().max(40).optional().describe("The topic's language, for the post and any dialogue. English when unset."),
  cast: ui(
    z.string().max(2000).optional().describe("A story's recurring cast, word for word — kept exactly. Empty: the video fixes its own cast before its scenes."),
    { control: 'textarea' },
  ),
  direction: ui(
    z.string().max(6000).optional().describe("The channel's standing brief. Every scene and subject follows it, and it wins over the idea where they disagree."),
    { control: 'textarea' },
  ),
  stills: z.boolean().optional().describe('Also write a still per scene, which the scene is animated from — what a subject is made of holds from a picture.'),
  narrator: z.string().max(40).optional().describe('A narrator voice: nobody speaks in the scenes, and a narration line is written per scene. Empty: the scenes speak for themselves.'),
  visual: z.enum(TOPIC_VISUALS).optional().describe('particles: every scene is shown as its still, animated with a particle effect — the stills are the whole picture, and a particle look is picked to suit them. Flow when unset.'),
  particles: z.string().max(20).optional().describe("The topic's particle look, used when the pick is not one of the known looks."),
  motion: ui(
    z.string().max(2000).optional().describe("Movement and comic timing to stage — read off a reference clip. The cast performs the same kinds of movement; empty when there is none."),
    { control: 'textarea' },
  ),
  genre: z.string().max(40).optional().describe('The feeling the video pays off — funny, satisfying, scary, cute or meaningful. Empty: the idea decides.'),
  point: z.string().max(400).optional().describe("The reference clip's point — the kind of payoff this video lands as clearly. Empty: the idea decides."),
  captions: z.boolean().nullable().optional().describe('Burn each scene\'s spoken line, or a short caption, into the video. Off when empty.'),
  captionLook: z.string().max(200).optional().describe('How the reference drew its captions, in words — picks the caption style.'),
  minTotalSeconds: z.number().int().min(10).max(120).optional().describe('With maxTotalSeconds: each scene gets its own length so the video runs between the two. Empty: every scene runs whole.'),
  maxTotalSeconds: z.number().int().min(10).max(120).optional().describe('The longest the whole video may run, when scene lengths are chosen.'),
  model: ui(z.string().min(1).optional().describe('Leave empty for the account default.'), { control: 'searchable-select', optionsSource: 'antigravity-models' }),
  credentialId: antigravityCredentialField,
});

const packageOutput = z.object({
  scenePrompts: z.array(z.string()).describe('Every scene, in order — bind scene N to `scenePrompts.N-1`.'),
  subjects: z.array(z.string()).describe("A showcase's subject per scene; empty for a story."),
  setPrompt: z.string().describe("A set topic's still of the empty set, which every scene is animated from; empty otherwise."),
  stillPrompts: z.array(z.string()).describe('A still per scene, which scene N is animated from — bind still N to `stillPrompts.N-1`. Empty unless stills were asked for.'),
  narration: z.array(z.string()).describe("The narrator's line per scene, in the topic's language — bind line N to the voice. Empty unless a narrator was named."),
  narrationSrt: z.string().describe("The narration as SRT captions, each line over its own scene — bind to the captions. Empty unless a narrator was named."),
  captionsSrt: z.string().describe("Each scene's spoken line, or a short caption, as SRT over its own scene — bind to the captions step. Empty unless captions were asked for."),
  captionStyle: z.enum(CAPTION_STYLES).describe("The caption style, from the reference's look — bind to the captions step's subtitleStyle."),
  particles: z.string().describe('The particle look drawn over every still — bind to the ffmpeg particles node. Always one of the known looks.'),
  critique: z.array(z.string()).describe('What the story check found and fixed; empty when it passed or for a showcase.'),
  cast: z.string().describe("A story's characters and key objects with their fixed looks, and the art style — bind into the character sheet. Empty for a showcase."),
  location: z.string().describe("Where a story happens, with its fixed details and light. Empty for a showcase."),
  firstFrame: z.string().describe("A story's opening still, drawn from the character sheet and animated as scene 1. Empty for a showcase."),
  beatSeconds: z.array(z.number()).describe("Seconds of each scene to keep, in order — bind to the stitch's keepSeconds. Empty unless scene lengths were asked for."),
  secondPrompt: z.string().describe('Scene 2 — the name graphs saved before four scenes bind.'),
  continuationPrompt: z.string().describe('The same text as secondPrompt; the name graphs saved before formats bind.'),
  title: z.string(),
  description: z.string(),
  caption: z.string(),
  hashtags: z.array(z.string()),
  kit: uploadKitSchema.describe('What to paste on YouTube and Facebook — bind it to the review.'),
  model: z.string().nullable(),
});

type PackageInput = z.infer<typeof packageInput>;

export function packageSystem(input: Pick<PackageInput, 'sceneCount' | 'sceneSeconds' | 'originality'>): string {
  const names =
    input.originality === 'fan-art'
      ? 'Never name a film studio, an artist, a brand or a real person; existing characters may be named, always in their adult form.'
      : 'Never name a film studio, an artist, a brand, a real person or an existing character.';
  return [
    'You write for short vertical videos made by an AI video model, and for the person who posts them.',
    `The video is ${input.sceneCount} scenes of ${input.sceneSeconds} seconds, cut tight. ${names} Answer with one JSON object and nothing else.`,
    contentSafetyRules(input.originality),
  ].join('\n');
}

/** What the scenes are, per format. Every scene is restated in full: the video model sees only its own text (and, for a story, the frame). */
function scenesLine(format: TopicFormat, count: number, seconds: number): string {
  const later = count - 1;
  const opening = 'Every scene opens on action in its first second — no fade-in, no empty establishing beat — and ends on its strongest moment, so the cuts between scenes are tight.';
  // The operator, 2026-10-04: "consistent, good choreography like a movie, without missing or random things".
  const film = [
    'Shoot it like a film, not a slideshow: each scene is ONE continuous shot with ONE clear action that a viewer can follow, staged so the subject is always readable — say where it is in frame (centre, left third…), which way it moves, and where the camera is and how it moves (a slow push-in, a gentle pan following the action, a locked-off wide); never a jump, a whip, a sudden zoom or a cut inside a scene.',
    'Nothing appears, disappears or changes that the scene does not show happening: every object, prop, food, animal and person in a scene is either already there from the scene before or arrives on screen; nothing is left half-done or unexplained, and nothing random fills the background.',
    'Keep the light, time of day, weather, colour grade and lens the same from scene to scene unless the story moves on.',
  ].join(' ');
  if (format === 'showcase') {
    return [
      `Write scenes 2 to ${count} as "scenes" — ${later} prompts, each ${seconds} seconds — and the subject of every scene as "subjects" (${count} short names, scene 1's first).`,
      `Each scene is a DIFFERENT subject of the same formula — a different animal, food, fruit, cake, world or character than every other scene; no subject may repeat. Keep scene 1's setting type, camera framing, lens, lighting, mood and level of detail so the ${count} sit together as one set.`,
      'Each is rendered from text alone, so write each as one complete, self-contained paragraph in the same style and length as scene 1. No text on screen.',
      opening,
      film,
    ].join(' ');
  }
  if (format === 'set') {
    return [
      'The set never changes: it is drawn once as a still and every scene is animated from that still.',
      `Write "setPrompt": a prompt for that still — the set exactly as scene 1 describes it (containers, surfaces, hands, lighting, framing), vertical 9:16, photorealistic, with NO subject in it yet.`,
      `Then write all ${count} scenes as "scenes" — scene 1 rewritten to start from the still, then scenes 2 to ${count} — and their subjects as "subjects" (${count} short names). Each scene starts from the set exactly as pictured, restated word for word, and shows a DIFFERENT subject; no subject may repeat.`,
      opening,
      film,
    ].join(' ');
  }
  return [
    `Write all ${count} scenes as "scenes", one per beat of the story, each ${seconds} seconds. Scene 1 is the prompt above — keep it, fixing it only if it does not set up the story clearly.`,
    'Every scene names the characters and the place in the very words of "cast" and "location" — never a new look, outfit, colour, size or place unless the story says why.',
    `Each later scene starts from the previous scene's exact last frame and continues the same shot, so restate every character, material, setting, camera, lens and lighting in full — the model sees only the frame and this text — and move the story on by one beat.`,
    `Every scene is caused by the one before it. The last scene RESOLVES the story on screen — the problem solved, the goal reached, the payoff shown — never a cliffhanger.`,
    'The video must MEAN something: a clear setup, a turn and a punchline or payoff that a viewer could explain in one sentence — a joke that lands, a twist, a satisfying result. A string of pleasant actions with no reason is a failure.',
    'At most one character speaks in a scene, the line attached to how they look, never to a name alone; the others react with their mouths closed. No cuts inside a scene, no new characters that the story did not set up, no text on screen.',
    'Match the action across the cut: each scene begins exactly where the last one\'s action ended — the same pose, the same position in frame, the same objects in hand — and carries that movement on.',
    'Keep the set physical, never magic: every scene says where in the location the camera stands and which way it faces, and every object stays in its spot from "location" unless a character is shown moving it. Nothing appears out of nowhere, nothing vanishes, nothing teleports — a new object enters only carried in on screen, and a camera move only reveals what the place already holds.',
    opening,
    film,
  ].join(' ');
}

/**
 * A still per scene, drawn before the scene is animated (`apiwrapper.image`,
 * then Flow image-to-video). What a subject is made of holds from a picture:
 * from text, CrystalCut's "frosted glass orange" came out an orange.
 */
function stillsLine(format: TopicFormat, count: number, particles = false): string {
  if (particles) {
    return [
      `Also write "stills": exactly ${count} still-image prompts, one per scene and in the same order — scene 1 first.`,
      'Nothing is animated: each scene IS its still, shown for the whole scene with a slow drift and particles over it. So each still is the scene\'s key moment, fully composed — ' +
        (format === 'story' ? 'the cast exactly as in "cast", in the location, doing what the scene is about, with clear faces and gestures that tell the beat on their own — ' : 'its subject exactly as the scene and the brief describe it — its material, colours, size and setting — ') +
        'framed vertically for 9:16, rich in detail, cinematic light, with clean space in the lower third for captions. No text in the picture.',
    ].join(' ');
  }
  return [
    `Also write "stills": exactly ${count} still-image prompts, one per scene and in the same order — scene ${format === 'showcase' ? '1 included' : '1 first'}.`,
    'Each still is the first frame of its scene: the subject exactly as the scene and the brief describe it — its material, colours, size and setting — framed vertically for 9:16, photorealistic, the moment just before the scene\'s action starts, with nothing moving yet.',
    'Each scene is animated from its still, so begin the scene prompt from that picture and describe only what happens next.',
  ].join(' ');
}

/**
 * A narrated topic: nobody speaks on screen and a narrator tells the story,
 * one line per scene, captioned (the operator's VeggieTale, 2026-10-03).
 */
function narrationLine(language: string, count: number, seconds: number): string {
  return [
    'NOBODY SPEAKS in any scene: the characters act everything out with big, clear gestures and expressions, mouths closed. Every scene prompt ends "Nobody speaks; no dialogue; ambient sound only."',
    `Write "narration": exactly ${count} lines in ${language}${language === 'English' ? '' : ', in its own script'}, one per scene and in order, each at most ${NARRATION_MAX_WORDS} words so it is said inside its ${seconds}-second scene.`,
    'A narrator reads them over the video, so together they tell the whole story to someone watching once: line 1 who it is and the problem, then what they try, what goes wrong, and how it is solved — the last line a warm or funny ending. Simple everyday words a child knows; each line describes what its own scene shows.',
  ].join(' ');
}

/**
 * A story's continuity, fixed before a scene is written: the operator's ask
 * was the same characters in the same place from first frame to last. The
 * cast is drawn as a character sheet (`apiwrapper.character`), the opening
 * frame is drawn from that sheet, and every scene restates both locks.
 */
function continuityLine(cast: string | undefined): string {
  return [
    cast?.trim()
      ? `"cast": exactly this text, unchanged — the channel's recurring cast: ${cast.trim()}`
      : '"cast": every character and key object in the story, one sentence each with a name and a fixed look — species or material, size, body shape, colours, face, clothing, accessories — and then the art style. Grown adults only if any people; these looks never change.',
    // Industry practice for multi-shot AI video: the same identity *and* the
    // same look descriptors — lens, grade — repeated on every shot.
    '"location": the one place the story happens (or each place, if the story moves, labelled), with its fixed details, time of day and light; then every object the story uses, each with how many there are ("exactly one iced coffee cup") and where it is; then the look every shot shares: lens, depth of field and colour grade.',
    '"firstFrame": a still-image prompt for the first frame of scene 1 — the cast exactly as described, placed in the location, composed vertically for 9:16, the moment just before scene 1\'s action starts.',
  ].join('\n');
}

/** The particle look, picked to suit this video from the known ones. */
function particlesLine(): string {
  return `Pick "particles": the one particle effect drawn over every still that best suits this video's theme and mood — exactly one of ${PARTICLE_PRESETS.map((preset) => `${preset} (${PARTICLE_PRESET_HINTS[preset]})`).join(', ')}.`;
}

/** Lengths per scene, when the video's length should follow its story (reel imports, operator 2026-10-17). */
function beatsLine(count: number, seconds: number, min: number, max: number): string {
  return `Also write "beats": exactly ${count} numbers, the seconds each scene runs, each between ${BEAT_MIN_SECONDS} and ${seconds}, adding up to between ${min} and ${max} — longer for the beats the story needs to breathe, shorter for quick ones. Each scene's action is complete within its own seconds.`;
}

/** What each genre's payoff is — the video must actually deliver it. */
const GENRE_PAYOFF: Record<string, string> = {
  funny: 'it must be genuinely funny — a setup, comic timing and a punchline that lands in the last scene',
  satisfying: 'it must be satisfying to watch — a process shown step by step that visibly completes, perfectly, in the last scene',
  scary: 'it must build real tension to a fright or a creepy reveal in the last scene — suspense, never gore or harm',
  cute: 'it must be adorable — warmth, small gestures and an aww moment in the last scene',
  meaningful: 'it must leave a heartfelt or thought-provoking payoff — a small truth the viewer feels in the last scene',
};

function genreLine(genre: string): string {
  const key = genre.trim().toLowerCase();
  return `The video's genre is ${key}: ${GENRE_PAYOFF[key] ?? 'its payoff must be clear and land in the last scene'}.`;
}

/** The reference clip's movement, for the cast to perform. */
function motionLine(motion: string): string {
  return `The movement and comic timing to stage, read off a reference clip — the cast performs the same kinds of movement with the same rhythm, in this story's own situation: ${motion.trim()}`;
}

/** The reference clip's point, as the bar this video's payoff has to clear. */
function pointLine(point: string): string {
  return `The reference video's point was: ${point.trim()} — this video's own payoff is of the same kind and lands as clearly in the last scene: a setup in scene 1, a turn, and a payoff a viewer could explain in one sentence.`;
}

/** Captions burned in: the lines quoted in the scene prompts, and a caption for a silent scene. */
function captionsLine(language: string, count: number): string {
  return `Captions are burned into this video. Put every spoken line inside double quotes in its scene prompt, word for word. "lines": exactly ${count} captions, one per scene — the words spoken in that scene in ${language}, in its own script, or, when nobody speaks, 2–6 words that tell the beat. Each under 12 words.`;
}

export function packagePrompt(input: Pick<PackageInput, 'videoPrompt' | 'hook' | 'story' | 'topicLabel' | 'format' | 'language' | 'cast' | 'direction' | 'stills' | 'narrator' | 'visual' | 'motion' | 'genre' | 'point' | 'captions' | 'minTotalSeconds' | 'maxTotalSeconds'> & { sceneSeconds: number; sceneCount: number; title?: string }): string {
  const format = input.format ?? 'story';
  const language = input.language?.trim() || 'English';
  const narrated = Boolean(input.narrator?.trim());
  const particled = input.visual === 'particles';
  const beats = lengthRangeOf(input);
  const captioned = input.captions === true && !narrated;
  const extra = [input.stills || particled ? '"stills": [string], ' : '', narrated ? '"narration": [string], ' : '', particled ? '"particles": string, ' : '', beats ? '"beats": [number], ' : '', captioned ? '"lines": [string], ' : ''].join('');
  return [
    input.title?.trim() ? `The idea: ${input.title.trim()}` : '',
    `Scene 1 (${input.sceneSeconds} seconds), as the idea wrote it:`,
    input.videoPrompt,
    input.hook ? `Hook: ${input.hook}` : '',
    input.story ? (format === 'story' ? `The story's beats: ${input.story}` : `The subjects: ${input.story}`) : '',
    input.topicLabel ? `Topic: ${input.topicLabel}` : '',
    // The channel's own rules reach every scene — not only the idea it was
    // researched from. Without them CrystalCut's scenes 2–4 drifted from "four
    // glass fruits" to a cake and a panda (nova, 2026-10-03), following an
    // idea written under an older brief.
    input.direction?.trim()
      ? `The channel's standing brief — every scene and every subject follows it, and where the idea above disagrees, the brief wins:\n${input.direction.trim()}`
      : '',
    '',
    format === 'story' ? `First fix the story's continuity:\n${continuityLine(input.cast)}` : '',
    input.genre?.trim() ? genreLine(input.genre) : '',
    input.motion?.trim() ? motionLine(input.motion) : '',
    input.point?.trim() ? pointLine(input.point) : '',
    scenesLine(format, input.sceneCount, input.sceneSeconds),
    beats ? beatsLine(input.sceneCount, input.sceneSeconds, beats.min, beats.max) : '',
    input.stills || particled ? stillsLine(format, input.sceneCount, particled) : '',
    particled ? particlesLine() : '',
    narrated ? narrationLine(language, input.sceneCount, input.sceneSeconds) : '',
    captioned ? captionsLine(language, input.sceneCount) : '',
    language === 'English' || narrated ? '' : `Any spoken line is in ${language}, written in its own script inside the scene prompt; the scene prompts themselves stay in English.`,
    `Then write what the person pastes when they post it, in ${language}:`,
    '"title": under 90 characters, curiosity-driven, no hashtags, no quotes.',
    '"description": two or three sentences for YouTube — what happens, the mood — then a line of 3–5 hashtags.',
    '"caption": one or two short lines for Facebook, with an emoji or two.',
    '"hashtags": 8 tags without the # sign, lower case, no spaces, in this order — 3 broad ones with big audiences (e.g. asmr, satisfying, shorts), 3 niche ones specific to this video\'s subject, and 2 that are trending this week for this kind of short (look them up). No brand names, no tags unrelated to the video.',
    format === 'story'
      ? `Answer as {"cast": string, "location": string, "firstFrame": string, "scenes": [string], ${extra}"title": string, "description": string, "caption": string, "hashtags": [string]}.`
      : `${input.title?.trim() ? `The title is the idea's own: ${input.title.trim()}.` : `The title names the set of ${input.sceneCount}.`} Answer as {${format === 'set' ? '"setPrompt": string, ' : ''}"scenes": [string], ${extra}"subjects": [string], "title": string, "description": string, "caption": string, "hashtags": [string]}.`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * The story check: a second reading of the scenes as a viewer would see them.
 * The operator's verdict on a week of story videos was "the story does not
 * make sense at all" — beats that did not follow, endings that never came —
 * so a story is judged against the questions a viewer asks, and rewritten
 * once when it fails.
 */
export const critiqueSystem = 'You are a demanding story editor for 40-second animated shorts that compete for attention on YouTube Shorts. You judge whether a viewer, watching with the sound off, would understand the story, care about it and watch it to the end. Random events, unexplained characters and endings that go nowhere fail. Answer with one JSON object and nothing else.';

export function critiquePrompt(scenes: readonly string[], story: string | undefined, continuity: { cast?: string; location?: string } = {}): string {
  return [
    story?.trim() ? `The intended story: ${story.trim()}` : '',
    continuity.cast?.trim() ? `The fixed cast: ${continuity.cast.trim()}` : '',
    continuity.location?.trim() ? `The fixed location: ${continuity.location.trim()}` : '',
    'The scenes, each rendered as one shot, in order:',
    ...scenes.map((scene, index) => `${index + 1}. ${scene}`),
    '',
    'Check: (1) is the problem or goal clear from scene 1, with a character the viewer likes at once? (2) is every scene caused by the one before it — nothing random? (3) does the turn add a surprise or raise the stakes? (4) does the last scene resolve it, visibly, with an emotional or funny payoff worth the wait? (5) does it make sense with no sound? (6) does at most one character speak per scene, the line attached to how they look? (7) does every scene keep the fixed cast and location exactly — same looks, same outfits, same place? (8) is each scene one continuous, clearly staged shot with a stated camera position and move, whose action picks up exactly where the scene before ended? (9) does anything appear, vanish or change without the scene showing it, or any random object, creature or person turn up that the story does not need? (10) does any character or object appear twice — a second cup, a duplicate of a character — or change in number? (11) does the video have a clear point — a punchline or payoff a viewer could explain in one sentence?',
    `If every answer is yes, reply {"ok": true, "problems": []}. Otherwise reply {"ok": false, "problems": [each problem in one short sentence], "scenes": [all ${scenes.length} scenes rewritten to fix them, same style and length, each still a complete self-contained prompt]}.`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const texts = (value: unknown, max: number): string[] => (Array.isArray(value) ? value.map((entry) => text(entry, max)) : []);

export interface Packaged {
  scenes: string[];
  stills: string[];
  narration: string[];
  particles: string;
  subjects: string[];
  setPrompt: string;
  cast: string;
  location: string;
  firstFrame: string;
  title: string;
  description: string;
  caption: string;
  hashtags: string[];
  /** The seconds per scene the reply asked for, unchecked — `beatSecondsOf` fits them. */
  beats: number[];
  /** A caption per scene, as the writer gave them — `captionLinesOf` prefers the quoted line. */
  lines: string[];
}

/** The shortest a story beat may be cut to: under this a clip's action is never finished. */
export const BEAT_MIN_SECONDS = 6;

/** The total length asked for, or null when every scene runs whole. */
export function lengthRangeOf(input: Pick<PackageInput, 'minTotalSeconds' | 'maxTotalSeconds'>): { min: number; max: number } | null {
  const { minTotalSeconds: min, maxTotalSeconds: max } = input;
  if (!min || !max || min > max) return null;
  return { min, max };
}

/**
 * Each scene's kept seconds, inside the range: the model's own beats when it
 * gave them, clamped per scene and scaled to land in the total; an even
 * split at a random total in the range when it did not — so two videos are
 * not both 38 s (operator, 2026-10-17).
 */
export function beatSecondsOf(asked: readonly number[], count: number, seconds: number, range: { min: number; max: number }, random: () => number = Math.random): number[] {
  const clamp = (value: number) => Math.min(seconds, Math.max(BEAT_MIN_SECONDS, value));
  const lo = Math.max(range.min, count * BEAT_MIN_SECONDS);
  const hi = Math.min(range.max, count * seconds);
  if (lo > hi) return Array.from({ length: count }, () => seconds);
  let beats = asked.length >= count && asked.slice(0, count).every((n) => Number.isFinite(n) && n > 0)
    ? asked.slice(0, count).map(clamp)
    : Array.from({ length: count }, () => clamp((lo + random() * (hi - lo)) / count));
  const total = (list: number[]) => list.reduce((sum, n) => sum + n, 0);
  for (let pass = 0; pass < 4 && (total(beats) < lo || total(beats) > hi); pass += 1) {
    const target = total(beats) < lo ? lo : hi;
    beats = beats.map((n) => clamp((n * target) / total(beats)));
  }
  return beats.map((n) => Math.round(n * 10) / 10);
}

/**
 * What a video is posted as. A showcase or set posts under its idea's own
 * title: research keeps those unique per topic, and the writer, naming the
 * set from the shared brief, gave LittleFeast three different videos one
 * title three days running (nova, 2026-10-18…20). A story keeps the title
 * the writer gave its story.
 */
export function postTitle(format: PackageInput['format'], written: string, ideaTitle: string | undefined): string {
  const idea = ideaTitle?.trim();
  return format !== 'story' && idea ? idea.slice(0, 100) : written;
}

/**
 * The reply's JSON, tolerating a model's usual drift: `#` on the tags, a
 * comma string, a missing caption, and the two-scene shape (`secondPrompt`)
 * a reply may still fall back to.
 */
export function parsePackage(reply: string, fallbackTitle: string): Packaged | null {
  const found = extractJsonBy(reply, ['scenes', 'stills', 'narration', 'particles', 'subjects', 'setPrompt', 'cast', 'location', 'firstFrame', 'secondPrompt', 'continuationPrompt', 'title', 'description', 'caption', 'hashtags', 'beats', 'lines']);
  if (!found) return null;
  let scenes = texts(found['scenes'], 6000);
  if (!scenes.length) {
    const second = text(found['secondPrompt'] ?? found['continuationPrompt'] ?? found['scene2'], 6000);
    if (second) scenes = [second];
  }
  if (!scenes.length || scenes.some((scene) => scene.length < 20)) return null;
  const raw = found['hashtags'];
  const tags = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [])
    .map((tag) => String(tag).trim().replace(/^#+/, '').replace(/\s+/g, '').toLowerCase())
    .filter((tag) => tag.length > 1 && tag.length <= 60);
  const title = text(found['title'], 100).replace(/^["']|["']$/g, '') || fallbackTitle.slice(0, 100);
  const description = text(found['description'], 5000);
  const caption = text(found['caption'], 2200) || description.split('\n')[0] || title;
  return {
    scenes,
    stills: texts(found['stills'], 4000).filter(Boolean),
    narration: texts(found['narration'], 400).filter(Boolean),
    particles: text(found['particles'], 40),
    subjects: texts(found['subjects'], 120).filter(Boolean),
    setPrompt: text(found['setPrompt'], 4000),
    cast: text(found['cast'], 3000),
    location: text(found['location'], 3000),
    firstFrame: text(found['firstFrame'], 4000),
    title,
    description,
    caption,
    hashtags: [...new Set(tags)].slice(0, 10),
    beats: Array.isArray(found['beats']) ? (found['beats'] as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [],
    lines: Array.isArray(found['lines']) ? (found['lines'] as unknown[]).map((line) => text(line, 200)) : [],
  };
}

/**
 * Each scene's caption: the line its prompt quotes, which is what the video
 * model is asked to say — so a scene the story check rewrote is captioned
 * with its new words — else the writer's own line, unless that scene was
 * rewritten and the old caption no longer describes it.
 */
export function captionLinesOf(scenes: readonly string[], lines: readonly string[], rewritten: boolean): string[] {
  return scenes.map((scene, index) => {
    const quoted = /[“"«]([^”"»]{2,200})[”"»]/.exec(scene)?.[1]?.trim();
    if (quoted) return quoted;
    return rewritten ? '' : (lines[index] ?? '').trim();
  });
}

/** The story check's verdict: the rewritten scenes when it found problems and gave a full set back, else null. */
export function parseCritique(reply: string, count: number): { problems: string[]; scenes: string[] | null } | null {
  const found = extractJsonBy(reply, ['ok', 'problems', 'scenes']);
  if (!found || typeof found['ok'] !== 'boolean') return null;
  const problems = texts(found['problems'], 300).filter(Boolean).slice(0, 8);
  if (found['ok']) return { problems: [], scenes: null };
  const scenes = texts(found['scenes'], 6000);
  return { problems, scenes: scenes.length === count && scenes.every((scene) => scene.length >= 20) ? scenes : null };
}

/**
 * The stills and the narration a topic asked for, or why they cannot be used.
 * A narration line has to be said inside its scene, so a long one is refused
 * rather than cut off mid-word by the next scene's voice.
 */
export function extrasOf(packaged: Pick<Packaged, 'stills' | 'narration'>, input: { stills: boolean; narrator: string; sceneCount: number }): { stills: string[]; narration: string[] } | { problem: string } {
  const stills = input.stills ? packaged.stills.slice(0, input.sceneCount) : [];
  if (input.stills && stills.length < input.sceneCount) return { problem: `${stills.length} of the ${input.sceneCount} stills came back` };
  if (!input.narrator.trim()) return { stills, narration: [] };
  const narration = packaged.narration.slice(0, input.sceneCount);
  if (narration.length < input.sceneCount) return { problem: `${narration.length} of the ${input.sceneCount} narration lines came back` };
  const long = narration.findIndex((line) => line.split(/\s+/).filter(Boolean).length > NARRATION_MAX_WORDS + 3);
  if (long >= 0) return { problem: `narration line ${long + 1} is too long to say inside its scene` };
  return { stills, narration };
}

/** A narrated topic's scene: the video model must not put words in anyone's mouth. */
export function silenced(scene: string): string {
  return /nobody speaks/i.test(scene) ? scene : `${scene.trim()} Nobody speaks; no dialogue; ambient sound only.`;
}

/**
 * The full list of scene prompts, or why it is not one. A showcase's scene 1
 * is the idea's own prompt; a story and a set write all of theirs.
 */
export function scenesOf(packaged: Packaged, input: { videoPrompt: string; format: TopicFormat; sceneCount: number }): { scenes: string[] } | { problem: string } {
  // A showcase's model is asked for scenes 2 onwards and sometimes hands
  // scene 1 back at the head of its list — counted twice, that read as "two
  // scenes are the same prompt" on every attempt (CrystalCut, 2026-10-03).
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const scenes =
    input.format === 'showcase'
      ? [input.videoPrompt, ...packaged.scenes.filter((scene) => !same(scene, input.videoPrompt))]
      : packaged.scenes;
  if (scenes.length < input.sceneCount) return { problem: `${scenes.length} of the ${input.sceneCount} scenes came back` };
  const kept = scenes.slice(0, input.sceneCount);
  if (input.format !== 'story') {
    const subjects = packaged.subjects.map((subject) => subject.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean);
    if (subjects.length >= input.sceneCount && new Set(subjects.slice(0, input.sceneCount)).size < input.sceneCount) {
      return { problem: `a subject repeats (${packaged.subjects.slice(0, input.sceneCount).join(', ')}) — every scene must show a different one` };
    }
    if (new Set(kept.map((scene) => scene.trim().toLowerCase())).size < kept.length) return { problem: 'two scenes are the same prompt' };
    if (input.format === 'set' && packaged.setPrompt.length < 20) return { problem: 'the still of the set is missing' };
  } else if (packaged.cast.length < 20 || packaged.firstFrame.length < 20) {
    return { problem: 'the cast or the opening frame is missing' };
  }
  return { scenes: kept };
}

/**
 * A story scene with its continuity said again at the end, word for word —
 * not left to the model to restate, because the operator's complaint was the
 * one thing a model drifts on: a character's look, the place, between scenes.
 */
export function withContinuity(scene: string, cast: string, location: string): string {
  const locks = [
    cast.trim() ? `Characters, exactly as before: ${cast.trim()}` : '',
    location.trim() ? `Place, exactly as before: ${location.trim()}` : '',
    // The operator's report (2026-10-17): a cup became two, a character
    // appeared twice. The count is stated, not left to the model to keep.
    cast.trim() || location.trim() ? 'Every character and object appears exactly once (or exactly as many times as listed) — never a second copy, nothing new appears, nothing vanishes.' : '',
  ].filter(Boolean);
  return locks.length ? `${scene.trim()}\n${locks.join('\n')}` : scene;
}

/** YouTube and Facebook, the two the operator posts to from the phone. The video reaches the card as the review's attachment. */
export function kitOf(packaged: Pick<Packaged, 'title' | 'description' | 'caption' | 'hashtags'>): UploadKit {
  const hashtags = packaged.hashtags;
  return [
    {
      platform: 'youtube',
      title: packaged.title,
      description: packaged.description,
      tags: hashtags,
      settings: { Format: 'Short (vertical, under a minute)', Audience: 'Not made for kids', 'Altered content': 'Yes — AI-generated' },
    },
    {
      platform: 'facebook',
      caption: `${packaged.caption}${hashtags.length ? `\n\n${hashtags.map((tag) => `#${tag}`).join(' ')}` : ''}`,
      hashtags,
      settings: { Post: 'Reel', 'AI label': 'On' },
    },
  ];
}

async function write(input: PackageInput, ctx: ToolContext) {
  const format = input.format ?? 'story';
  const originality = input.originality ?? 'original';
  await ctx.reportProgress(10, format === 'story' ? 'Writing the story, scene by scene, and the post' : `Writing ${input.sceneCount} different variations and the post`);
  const answer = await askAntigravity(ctx, {
    system: packageSystem({ ...input, originality }),
    prompt: packagePrompt({ ...input, format }),
    // On for the trending tier of the hashtags: what is travelling this week
    // is a search, not something the model can know.
    webSearch: true,
    model: input.model,
    credentialId: input.credentialId,
    onProgress: (percent, message) => ctx.reportProgress(10 + Math.round(percent * 0.5), message),
  });
  ctx.logger.debug(`Antigravity's raw reply: ${answer.text}`);
  const parsed = parsePackage(answer.text, input.title);
  const packaged = parsed ? { ...parsed, title: postTitle(format, parsed.title, input.title) } : null;
  if (!packaged) {
    throw new ToolTransientError(`The model did not answer with the scenes and the post. It said: ${answer.text.slice(0, 200)}`, undefined, {
      remediation: 'A retry usually resolves this.',
    });
  }
  const written = scenesOf(packaged, { videoPrompt: input.videoPrompt, format, sceneCount: input.sceneCount });
  if ('problem' in written) {
    throw new ToolTransientError(`The scenes came back unusable: ${written.problem}. Asking again.`, undefined, {
      remediation: 'A retry writes them afresh; if it keeps happening, tighten the topic\'s brief.',
    });
  }
  let scenes = written.scenes;

  // A recurring cast is the channel's, never the model's to rewrite.
  const cast = format === 'story' ? input.cast?.trim() || packaged.cast : '';
  const location = format === 'story' ? packaged.location : '';

  let critique: string[] = [];
  let rewritten = false;
  if (format === 'story') {
    await ctx.reportProgress(65, 'Checking the story makes sense and stays consistent');
    const review = await askAntigravity(ctx, {
      system: critiqueSystem,
      prompt: critiquePrompt(scenes, input.story, { cast, location }),
      model: input.model,
      credentialId: input.credentialId,
    });
    const verdict = parseCritique(review.text, scenes.length);
    // A check that could not be read is not a failed story: the scenes stand.
    if (verdict?.scenes) scenes = verdict.scenes;
    rewritten = Boolean(verdict?.scenes);
    critique = verdict?.problems ?? [];
    if (critique.length) ctx.logger.info(`Story check: ${critique.join(' | ')}${verdict?.scenes ? ' — rewritten' : ' — kept, no rewrite came back'}`);
  }
  // Read before the continuity text is added, so a quote in the cast is never taken for a spoken line.
  const captionLines = captionLinesOf(scenes, packaged.lines, rewritten);
  if (format === 'story') scenes = scenes.map((scene) => withContinuity(scene, cast, location));

  const extras = extrasOf(packaged, { stills: (input.stills ?? false) || input.visual === 'particles', narrator: input.narrator ?? '', sceneCount: input.sceneCount });
  if ('problem' in extras) {
    throw new ToolTransientError(`The scenes came back unusable: ${extras.problem}. Asking again.`, undefined, {
      remediation: 'A retry writes them afresh.',
    });
  }
  if (extras.narration.length) scenes = scenes.map(silenced);

  // A scene the video model would refuse costs a render; the same cue in a
  // rewrite is unlikely, so a retry asks again rather than rendering it.
  const firstFrame = format === 'story' ? withContinuity(packaged.firstFrame, cast, location) : '';
  const cues = [...new Set([...scenes, ...extras.stills, packaged.setPrompt, firstFrame].flatMap((scene) => screenPrompt(scene, { originality })))];
  if (cues.length) {
    throw new ToolTransientError(`A scene carried ${cues.join(', ')} — the video model would refuse it. Asking again.`, undefined, {
      remediation: 'A retry writes it afresh; if it keeps happening, tighten the topic\'s brief.',
    });
  }
  await ctx.reportProgress(100, packaged.title);
  const second = scenes[1] ?? '';
  const range = lengthRangeOf(input);
  const beatSeconds = range ? beatSecondsOf(packaged.beats, scenes.length, input.sceneSeconds, range) : [];
  const captioned = input.captions === true && !extras.narration.length;
  return toolResult(
    {
      scenePrompts: scenes,
      subjects: format === 'story' ? [] : packaged.subjects.slice(0, input.sceneCount),
      setPrompt: format === 'set' ? packaged.setPrompt : '',
      stillPrompts: extras.stills,
      narration: extras.narration,
      narrationSrt: extras.narration.length ? narrationSrt(extras.narration) : '',
      particles: particlePresetOf(packaged.particles, particlePresetOf(input.particles)),
      critique,
      cast,
      location,
      firstFrame,
      beatSeconds,
      captionsSrt: captioned ? sceneCaptionsSrt(captionLines, beatSeconds) : '',
      captionStyle: captionStyleOf(input.captionLook),
      secondPrompt: second,
      continuationPrompt: second,
      title: packaged.title,
      description: packaged.description,
      caption: packaged.caption,
      hashtags: packaged.hashtags,
      kit: kitOf(packaged),
      model: answer.effectiveModel ?? null,
    },
    { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel, format, critique } },
  );
}

export const ideasPackageTool = defineTool({
  id: IDEAS_PACKAGE_TOOL_ID,
  name: 'Scenes and post',
  version: '2.0.0',
  description: "Writes every scene of a topic's video — a story told beat by beat, each from the last scene's final frame and checked that it makes sense; or a different subject per scene for a showcase — and the title, description, caption and hashtags to post it with, as an upload kit for the review.",
  category: 'ai',
  inputSchema: packageInput,
  outputSchema: packageOutput,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 3, backoffMs: 15_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'PenLine', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  // A Flow scene is Omni 1.2's 15 s whatever a saved graph says (operator,
  // 2026-11-07); only a particles video, drawn by ffmpeg, keeps its own length.
  execute: (input, ctx) => write(input.visual === 'particles' ? input : { ...input, sceneSeconds: TOPIC_SCENE_SECONDS }, ctx),
});
