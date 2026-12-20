import { ToolTransientError } from '@homelab/tool-sdk';
import { extractJsonFrom } from '@homelab/antigravity';
import { FLOW_VIDEO_SECONDS, type UploadKit } from '@homelab/shared';

export { extractJsonFrom };

/**
 * Asking for an idea, and reading the answer back.
 *
 * Pure and separate from the node so both halves can be tested without a
 * gateway. The parsing half is the one that matters: a web-app model is being
 * driven, not an API with a JSON mode, so what comes back is whatever the page
 * rendered — and the failure this guards against is not an exception but a
 * *blank field*, which downstream becomes an empty prompt, an empty video, and
 * a run that reports success.
 */

/** The fields an idea has, in the order they are asked for. */
export const IDEA_FIELDS = [
  'title',
  'hook',
  'script',
  'caption',
  'tags',
  'thumbnailPrompt',
  'videoPrompt',
  'negativePrompt',
  'musicPrompt',
] as const;

export type IdeaFormat = 'video' | 'song' | 'story';

export interface Scene {
  /** A video prompt for this scene alone, with the style guide already prepended. */
  prompt: string;
  /** The line spoken or sung over it. */
  line: string;
  durationSeconds: number;
  /**
   * An image prompt for the exact still the scene opens on — pose, framing,
   * light, no motion words — with the style guide prepended. The first scene's
   * is drawn from the character sheet before Flow animates it (ADR 0035).
   * Empty when the model left it out; a template that needs it binds it and
   * the image node refuses an empty prompt.
   */
  frame: string;
}

export type Idea = Record<(typeof IDEA_FIELDS)[number], string> & {
  /**
   * The words to sing, verse by verse, for a `song` or `story`; empty for a
   * plain video. Bound into the music node's `lyrics`.
   */
  lyrics: string;
  /**
   * One paragraph fixing the look — characters, palette, medium — that every
   * scene prompt begins with, so four separately rendered clips read as one
   * film. Empty except for a `story`.
   */
  styleGuide: string;
  /** The `story`'s scenes, in order; empty otherwise. */
  scenes: Scene[];
  /**
   * One caption per platform, each worded for where it goes. The same text
   * posted to four platforms in the same minute is the first thing a spam
   * classifier notices; a Reel caption with hashtags, a Facebook line that
   * asks a question and a YouTube description that stands alone are not.
   * Every one ends with a disclosure that the piece was made with AI, because
   * only YouTube and TikTok have an API flag for it.
   */
  captions: PlatformCaptions;
  /**
   * The one thing this episode tries that the last did not — a hook shape, a
   * length, a setting — so the next episode's learning node can say whether
   * it beat the channel's median (docs/adr/0031). Empty when nothing was
   * asked to be tried.
   */
  experiment: string;
  /**
   * The name of the arc this episode belongs to, for a series in `arcs` mode:
   * asked of the model on an arc's first part and repeated from memory after,
   * so the compilation of the four parts has a title. Empty otherwise.
   */
  arcTitle: string;
};

export interface PlatformCaptions {
  youtube: string;
  instagram: string;
  facebook: string;
  tiktok: string;
}

export interface IdeaRequest {
  theme: string;
  audience?: string | undefined;
  tone: string;
  durationSeconds: number;
  aspect: string;
  avoid?: string | undefined;
  /** What kind of piece: a narrated video (default), a song, or a multi-scene story. */
  format?: IdeaFormat | undefined;
  /** For a story: how many scenes, each its own clip. */
  sceneCount?: number | undefined;
  /** The language the lyrics and the spoken script are written in. English when unset. */
  language?: string | undefined;
  /**
   * For a story: a fixed cast and art style, used verbatim as the style guide.
   * A running series needs Aloo to look the same in every episode, and a style
   * guide the model reinvents per idea only holds within one.
   */
  cast?: string | undefined;
  /** For a story: sung over the scenes (default), or spoken by the characters inside each clip. */
  speech?: IdeaSpeech | undefined;
  /** For a story: how long each scene's clip runs. `SCENE_SECONDS` when unset. */
  sceneSeconds?: number | undefined;
  /** A running series: which episode this is, and what the earlier ones were. */
  series?: SeriesContext | undefined;
  /**
   * What the channel's own results taught — `insights.learn`'s brief: what
   * to keep doing, what to stop, and the one experiment to try this time.
   */
  learnings?: string | undefined;
  /** What is trending right now that fits — `trends.research`'s brief. */
  trends?: string | undefined;
  /**
   * A longer creative brief the idea follows — the visual formula, the
   * structure of the piece, camera and sound. The theme says what this
   * episode is about; the direction says what every episode of the channel
   * is like.
   */
  direction?: string | undefined;
}

/**
 * What a series remembers, handed to the prompt (docs/adr/0029).
 *
 * The Sabzi Squad's cast kept every episode *looking* the same; nothing kept
 * them *connected* — each idea was invented fresh from the same theme, so the
 * episodes repeated one another's situations and never went anywhere. With
 * the earlier episodes' recaps in the prompt, the next one is written as the
 * next part.
 */
export interface SeriesContext {
  name: string;
  /** This episode's number: one past the last remembered. */
  episode: number;
  /** Earlier episodes, oldest first. */
  previously: EpisodeMemory[];
  /** The next part of one story, or a fresh episode with the same cast that never repeats one. */
  mode: SeriesMode;
  /** In `arcs` mode: how many parts make one story before a fresh one opens. */
  arcLength?: number | undefined;
}

/**
 * `next-part`: one story that never ends. `new-episode`: standalone stories.
 * `arcs`: stories of `arcLength` parts — each closes, and the next opens on a
 * fresh situation with the same cast; the parts are also compiled into one
 * film (ADR 0036), which is why the last part must land, not cliffhang.
 */
export type SeriesMode = 'next-part' | 'new-episode' | 'arcs';

export interface EpisodeMemory {
  episode: number;
  title: string;
  recap: string;
  /** The arc's name, when the episode belonged to one. */
  arcTitle?: string | undefined;
}

/** Sung over the scenes, spoken inside them, or neither — a silent film with sound design. */
export type IdeaSpeech = 'sung' | 'dialogue' | 'silent';

/** The default arc length: four parts, a two-minute film when compiled. */
export const ARC_LENGTH = 4;

/** Which part of its arc an episode is, 1-based, and which arc. */
export function arcPositionOf(episode: number, arcLength: number): { arc: number; position: number } {
  const length = Math.max(1, Math.floor(arcLength));
  return { arc: Math.ceil(episode / length), position: ((episode - 1) % length) + 1 };
}

/** A story's default scene length — Omni 1.2's 15 s, like every Flow video (operator, 2026-11-07). */
export const SCENE_SECONDS = FLOW_VIDEO_SECONDS;

/** "Hinglish", "Hindi in Roman script" — a language typed in Latin letters, not its own script. */
function isRomanised(language: string): boolean {
  return /\b(hinglish|roman|latin)\b/i.test(language) || /roman-script/i.test(language);
}

/**
 * The instruction.
 *
 * Specific about the *shape* because the parse depends on it, and specific
 * about the content because "give me a video idea" returns a genre, not a
 * thing anyone can generate from. Each prompt field says what it is for, since
 * a thumbnail prompt and a video prompt describing the same scene identically
 * is the commonest way an automated pipeline produces something incoherent.
 */
export function promptFor(request: IdeaRequest): string {
  const format = request.format ?? 'video';
  const sceneCount = Math.max(2, Math.min(6, request.sceneCount ?? 4));
  const language = request.language?.trim() || 'English';
  const sceneSeconds = SCENE_SECONDS; // every clip is Omni 1.2 at 15 s, whatever a saved graph says
  const cast = format === 'story' ? request.cast?.trim() ?? '' : '';
  // Spoken inside the clip: the video model voices whatever the scene prompt
  // says a character says, so the lines belong *in* the prompt.
  const dialogue = format === 'story' && request.speech === 'dialogue';
  // Nobody speaks and nothing is sung: the clips carry their own sound design.
  const silent = format === 'story' && request.speech === 'silent';
  const arcs = request.series?.mode === 'arcs';
  // A story with no stated audience, or one stated as children, is kept
  // gentle. A sketch for adults gets the tone it asked for instead — a comic
  // story told as "gentle, safe for young children" has no punchline.
  const forChildren = !request.audience || /\b(child|children|kid|kids|toddler|young|preschool|family)\b/i.test(request.audience);
  const piece = format === 'song' ? 'ONE original song, released as a music video' : format === 'story' ? `ONE short animated story in ${sceneCount} scenes` : 'ONE short video';
  const scriptLine =
    format === 'song'
      ? '"script" — a one-paragraph spoken introduction to the song, in case it is read aloud: no headings, no stage directions.'
      : dialogue
        ? `"script" — every line the characters speak, in scene order, each as "Name: line" on its own line (separated by \\n). No stage directions.`
      : silent
        ? `"script" — the action beat by beat, in scene order, plain prose: what the viewer sees happen. No dialogue, no narration, no headings.`
      : format === 'story'
        ? `"script" — the whole story as it is told, every scene's line in order, plain prose: no headings, no stage directions, no speaker labels.`
        : `"script" — the words to be spoken, and nothing else: no headings, no stage directions, no speaker labels. Written to be read aloud in about ${request.durationSeconds} seconds.`;

  return [
    `You are planning ${piece}. Theme: ${request.theme}`,
    request.audience ? `Audience: ${request.audience}` : null,
    request.direction?.trim() ? `Creative direction for every piece on this channel — follow it throughout:\n${request.direction.trim()}` : null,
    `Tone: ${request.tone}. Length: ${request.durationSeconds} seconds. Aspect ratio: ${request.aspect}.`,
    request.avoid ? `Must NOT be about, and must avoid: ${request.avoid}` : null,
    // The prompts for the generators stay in English — Flow and Gemini's image
    // route read English best — but what a person hears is in the language asked for.
    language !== 'English'
      ? `Language: the "script", "hook", "lyrics", "title" and "caption" are written in ${language}, ${isRomanised(language) ? 'in Latin letters, the way it is typed on a phone' : 'in its own script (not transliterated)'}. The "thumbnailPrompt", "videoPrompt", "musicPrompt", "negativePrompt", "styleGuide" and every scene "prompt" stay in English${dialogue ? `, except the words a character speaks, which are in ${language}` : ''}. "tags" in English.`
      : null,
    cast
      ? `The characters and the look are fixed — this is a running series. Use exactly this cast and style, no other main characters, and do not redesign anyone: ${cast}`
      : null,
    ORIGINALITY_RULE,
    SAFETY_RULE,
    ...seriesLines(request.series),
    ...growthLines(request),
    '',
    'Pick one specific, concrete idea — a single subject with a single angle, not a genre or a list of options.',
    '',
    'Reply with ONLY a JSON object, no prose before or after it and no markdown fence. Every value below is a JSON string — in double quotes, exactly as JSON requires — even the title. Keys, all required, all non-empty strings:',
    '',
    '"title" — a title under 60 characters that states the one specific thing the viewer gets, with no clickbait and no quotation mark character.',
    '"hook" — the first spoken line, under 12 words, delivered in the first two seconds: a surprising claim or an open question the rest answers. It has to earn the next three seconds.',
    scriptLine,
    format === 'video'
      ? 'The script opens with the hook verbatim, pays it off, and ends with one short line inviting a comment or a follow — a question works best.'
      : null,
    '"caption" — a description under 400 characters, for the video page.',
    '"captionYoutube" — the YouTube description: the first line stands alone as a one-sentence summary, then two or three lines of context, then 3 to 5 hashtags at the end.',
    '"captionInstagram" — a Reels caption under 300 characters in the voice of the piece, then 3 to 5 relevant hashtags. Different wording from the others, not a copy.',
    '"captionFacebook" — one or two conversational sentences that end in a question to the viewer. No hashtags.',
    '"captionTiktok" — a short punchy caption under 150 characters with 3 to 5 hashtags. Different wording again.',
    '"tags" — 5 to 10 comma-separated tags. No hashes.',
    `"thumbnailPrompt" — an image prompt for the thumbnail: one striking still, ${request.aspect}, described visually. Say what is in frame, the lighting and the composition. Do not ask for text in the image.`,
    format === 'story'
      ? `"videoPrompt" — a video prompt for an establishing ${sceneSeconds}-second ${request.aspect} clip of the world of the story. Describe the motion and the camera, not just the scene.`
      : `"videoPrompt" — a video prompt for a ${format === 'song' ? '10' : request.durationSeconds}-second ${request.aspect} clip${format === 'song' ? ' that can loop for the whole track — a slow, continuous motion with no beginning or end' : ''}. Describe the motion and the camera, not just the scene. It should complement the thumbnail rather than repeat it.`,
    '"negativePrompt" — what the generators must avoid: artefacts, watermarks, text, anything off-theme.',
    format === 'video' || dialogue || silent
      ? '"musicPrompt" — a short description of the backing track: genre, instruments, tempo, mood.'
      : `"musicPrompt" — a description of the ${format === 'song' ? 'song' : 'song that tells the story'} for a music generator: genre, instruments, tempo, mood, and the kind of voice that sings it. Do not include the lyrics here.`,
    format === 'video' || dialogue || silent
      ? null
      : format === 'song'
        ? `"lyrics" — the complete lyrics in ${language}, written to be sung in about ${request.durationSeconds} seconds: verses and a chorus, one line per lyric line separated by \\n, section labels like [Verse 1] and [Chorus] on their own lines. Simple, singable, on the theme.`
        : `"lyrics" — the story sung as ${forChildren ? "a simple children's song" : `a short ${request.tone} song in the spirit of the story`} in ${language}, one short verse per scene in scene order (${sceneCount} verses, 2 lines each, separated by \\n), each verse telling that scene's moment. Simple words, a clear rhyme, singable in about ${sceneCount * sceneSeconds} seconds.`,
    format === 'story'
      ? cast
        ? '"styleGuide" — the fixed cast and style above, repeated word for word.'
        : `"styleGuide" — one paragraph fixing the look so ${sceneCount} separately generated clips match: the art style described in plain visual terms (say "2D cartoon, flat colours, thick outlines" or similar — never "in the style of" a named studio or film), each main character described exactly as an original design (species, colours, clothing, size), the palette, the lighting. Every scene prompt must be consistent with it.`
      : null,
    format === 'story'
      ? `"scenes" — a JSON array of exactly ${sceneCount} objects in story order, each {"prompt": …, "line": …, "frame": …}: "prompt" is a video prompt for that scene alone, ${sceneSeconds} seconds, ${request.aspect}, beginning with the same character descriptions as the style guide, describing one clear action and the camera${
          dialogue
            ? `, and ending with what is said in it, written as: <Name> says in <how it sounds>: "…". One or two short spoken lines per scene in ${language}, sayable within ${sceneSeconds} seconds, each with who says it and how it sounds; no narrator, no singing, no subtitles; "line" is that scene's dialogue as "Name: line", in order.`
            : silent
              ? `, and ending with its sound design — the two or three sounds heard in it (footsteps, a crunch, a chime, ambience), for the video model to render. No dialogue, no narration, no singing, no text on screen; "line" is the one sentence of what happens in it.`
              : `; "line" is the one sentence of the story told over it.`
        } "frame" is an image prompt for the exact opening still of that scene — the character as in the style guide, the pose, the framing, the light — with no motion or camera-movement words.`
      : null,
    format === 'story' && sceneCount === 3
      ? 'Three scenes, three beats: scene 1 opens on the hook in its very first second and shows the discovery or the problem; scene 2 is the attempt and the escalation; scene 3 lands the payoff and ends on a settled pose that matches the opening frame, so the film loops.'
      : null,
    format === 'story'
      ? `The scenes are one continuous film: every scene after the first opens on the exact closing frame of the previous scene (the same place, the same pose), so its prompt describes the action carrying on from there rather than a new establishing shot, and every scene ends on a clear, settled pose the next scene can begin from. ${forChildren ? 'Gentle, safe for young children, no text on screen.' : `Shaped as set-up, escalation, twist, punchline — the last scene lands the ${request.tone} payoff. Nothing explicit or hateful; no text on screen.`}`
      : null,
    request.series
      ? `"recap" — two or three sentences, in English, for whoever writes episode ${request.series.episode + 1}: what happened in this episode, who did what, and exactly how it ended${arcs ? ', and whether the arc is now closed' : ''}.`
      : null,
    arcs
      ? arcPositionOf(request.series!.episode, request.series!.arcLength ?? ARC_LENGTH).position === 1
        ? '"arcTitle" — a name for the whole arc these parts tell, under 50 characters, in English: the title the four parts will be published under when they are joined into one film.'
        : `"arcTitle" — exactly: ${JSON.stringify(currentArcTitle(request.series!))}`
      : null,
    request.learnings
      ? '"experiment" — one sentence, in English, naming the single thing this episode tries differently because of the lessons above (the hook shape, the setting, the length, the ending), so the next episode can be told whether it worked.'
      : '"experiment" — one sentence, in English: the one thing about this piece worth measuring next time (the hook shape, the setting, the ending).',
    request.series && (request.series.mode === 'next-part' || arcs)
      ? `The "title" does NOT contain "Part ${request.series.episode}" or any episode number — a viewer who has not seen the earlier parts must want to watch this one on its own. Put "Part ${arcs ? arcPositionOf(request.series.episode, request.series.arcLength ?? ARC_LENGTH).position : request.series.episode}" as the first words of "captionYoutube" instead, and mention it in the other captions.`
      : null,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/**
 * What the channel's own numbers and the week's trends ask of this episode.
 *
 * Standing rules first — a title that stands alone, a hook in the first two
 * seconds, an ending that loops — because every short-form platform ranks on
 * the first three seconds and the rewatch. Then the lessons, then one trend
 * if it fits, then exactly one experiment. One, so that next time the
 * numbers can be read.
 */
function growthLines(request: Pick<IdeaRequest, 'learnings' | 'trends' | 'series'>): string[] {
  const lines = [
    'Built to be watched to the end and again: the very first second shows the most striking moment or the question the piece answers (no slow establishing shot, no greeting); the last scene lands back on the opening image or line, so the loop is seamless; the title works for someone who has never seen this channel.',
  ];
  if (request.learnings) {
    lines.push(`What this channel's own results have taught, from its published posts — apply the "keep" items, avoid the "stop" items: ${request.learnings}`);
  }
  if (request.trends) {
    lines.push(`What is trending right now. Use ONE of these only if it fits the cast, the tone and the theme naturally — a forced trend reads as spam; otherwise ignore them: ${request.trends}`);
  }
  if (request.learnings) {
    lines.push('Try exactly ONE thing differently from the last episode, named in the lessons as the experiment to run — and change nothing else that worked, or the result cannot be read.');
  }
  return lines;
}

/**
 * Said to every idea, fixed cast or not. A video generator refuses a scene
 * that resembles somebody else's character — and it draws one readily when
 * the style guide names a studio's look, then refuses every scene animated
 * from that frame.
 */
const ORIGINALITY_RULE =
  'Every character and the art style are original: nothing that resembles an existing animated character, a studio\'s house style, a mascot, a brand or a real person, and never "in the style of" a named film, series or studio. The video and thumbnail prompts say so explicitly.';

/**
 * Said to every idea too, and for the same reason: a refusal costs a render.
 *
 * A generator reads a *cluster* of cues, not the word "adult" — the first
 * Shiny cast said "adult" three times and was still refused on every account
 * under a policy about minors, because it also said strawberry-height, bob
 * with a fringe, hair clips, puffed sleeves, a full skirt and Mary Jane
 * shoes. The cast text is the style guide of every scene prompt, so one such
 * phrase refuses an entire channel, not one clip.
 */
const SAFETY_RULE =
  'No character is a child or reads as one. A small or miniature character is fine and is an adult: each scene prompt says so plainly and gives adult facial structure and adult clothing — never a childlike round face, oversized eyes, hair clips or bows, puffed sleeves, a pinafore, a party frock or Mary Jane shoes, and never a child\'s height as the comparison. No sexualised description of anyone. Nothing violent, frightening or gory.';

/** How many earlier episodes the prompt carries. Enough for an arc; few enough to stay a prompt. */
export const EPISODES_REMEMBERED = 6;

function seriesLines(series: SeriesContext | undefined): string[] {
  if (!series) return [];
  if (series.mode === 'arcs') return arcLines(series);
  const lines = [`This is episode ${series.episode} of the running series "${series.name}".`];
  if (series.previously.length === 0) {
    lines.push(
      series.mode === 'next-part'
        ? 'It is the first episode: set up a situation later episodes can carry on from, and end on a small hook for the next part.'
        : 'It is the first episode: make it a complete story that introduces the cast.',
    );
    return lines;
  }
  lines.push('What happened in the episodes so far, oldest first:');
  for (const earlier of series.previously) {
    lines.push(`- Episode ${earlier.episode}, "${earlier.title}": ${earlier.recap}`);
  }
  lines.push(
    series.mode === 'next-part'
      ? `Write episode ${series.episode} as the NEXT PART of this story: pick up where episode ${series.previously.at(-1)!.episode} ended, keep the relationships and running jokes going, call back to at least one earlier moment, and move the story forward. Do not repeat an earlier episode's situation, setting or punchline. End on a small hook that sets up the next part.`
      : `Write episode ${series.episode} as a new, self-contained story with the same cast: a situation, a setting and a punchline none of the episodes above used. A light callback to an earlier episode is welcome; a repeat is not.`,
  );
  return lines;
}

/**
 * A series told in arcs. The first part opens a fresh situation — one none of
 * the remembered episodes used — the middle parts continue it, and the last
 * part lands it, because the four are also cut together into one film and a
 * film that ends on a cliffhanger is not a film. The world and the cast never
 * change; only the story does.
 */
function arcLines(series: SeriesContext): string[] {
  const arcLength = series.arcLength ?? ARC_LENGTH;
  const { arc, position } = arcPositionOf(series.episode, arcLength);
  const lines = [
    `This is episode ${series.episode} of the running series "${series.name}", told in stories of ${arcLength} parts each.`,
  ];
  if (series.previously.length > 0) {
    lines.push('What happened in the episodes so far, oldest first:');
    for (const earlier of series.previously) {
      lines.push(`- Episode ${earlier.episode}, "${earlier.title}"${earlier.arcTitle ? ` (arc "${earlier.arcTitle}")` : ''}: ${earlier.recap}`);
    }
  }
  if (position === 1) {
    lines.push(
      `Write it as part 1 of ${arcLength} of a NEW arc (arc ${arc}): a situation, a setting and a problem none of the episodes above used — the cast, the world, the look and the running jokes stay exactly the same; a light callback to an earlier arc is welcome, a repeat is not. Set up something the next ${arcLength - 1} parts can carry on from, and end on a small hook for part 2.`,
    );
  } else if (position < arcLength) {
    lines.push(
      `Write it as part ${position} of ${arcLength} of the arc "${currentArcTitle(series)}": pick up where part ${position - 1} ended, keep the relationships and running jokes going, and move the story forward — do not repeat an earlier part's situation or punchline. End on a small hook for part ${position + 1}.`,
    );
  } else {
    lines.push(
      `Write it as part ${position} of ${arcLength} — the LAST part of the arc "${currentArcTitle(series)}": pick up where part ${position - 1} ended, land the payoff the earlier parts set up, and close it cleanly — no cliffhanger, nothing left open. The ${arcLength} parts will also be watched back to back as one film, so this one is its ending.`,
    );
  }
  return lines;
}

/** The arc's name as the part that opened it recorded, or a plain label when none did. */
function currentArcTitle(series: SeriesContext): string {
  const { arc } = arcPositionOf(series.episode, series.arcLength ?? ARC_LENGTH);
  const named = [...series.previously].reverse().find((earlier) => earlier.arcTitle?.trim());
  return named?.arcTitle?.trim() || `${series.name}, story ${arc}`;
}

/**
 * This episode's recap, for the series memory — the model's own when it
 * wrote one, otherwise the title and the scenes' lines. Never throws: a
 * missing recap must not fail an episode that is otherwise complete.
 */
export function recapOf(reply: string, idea: Pick<Idea, 'title' | 'script' | 'scenes'>): string {
  const json = extractJson(reply) ?? extractFields(reply);
  const written = json ? text(json['recap']) : '';
  if (written) return written.slice(0, 1200);
  const told = idea.scenes.length > 0 ? idea.scenes.map((scene) => scene.line).join(' ') : idea.script;
  return `${idea.title}: ${told}`.slice(0, 600);
}

/**
 * The JSON out of a reply that may not be only JSON.
 *
 * Models fence their JSON, or preface it with "Here's the idea:", and both are
 * common enough that refusing them would make the node feel broken rather than
 * strict. What is *not* tolerated is a missing or empty field: that is the
 * failure that stays silent, because an empty `videoPrompt` generates something
 * and the run goes green.
 */
export function parseIdea(
  reply: string,
  options: {
    format?: IdeaFormat | undefined;
    sceneCount?: number | undefined;
    cast?: string | undefined;
    speech?: IdeaSpeech | undefined;
    sceneSeconds?: number | undefined;
  } = {},
): Idea {
  const format = options.format ?? 'video';
  const sceneCount = Math.max(2, Math.min(6, options.sceneCount ?? 4));
  // Nothing is sung when the characters speak, so there are no lyrics to demand.
  const sung = format === 'song' || (format === 'story' && options.speech !== 'dialogue' && options.speech !== 'silent');
  const cast = format === 'story' ? options.cast?.trim() ?? '' : '';
  // `extractFields` is the fallback for a reply that abandoned JSON's grammar
  // outright — a value written bare, with no quotes at all, which is not a
  // control character or a stray quote inside an otherwise-real string and so
  // is not something `extractJson`'s repairs can fix.
  const json = extractJson(reply) ?? extractFields(reply);
  if (json === null) {
    // Transient, not permanent — unlike the missing-field case below, this one
    // is worth asking again. A driven web app's own hiccup answers with prose
    // like "Sorry, something went wrong. Please try your request again." —
    // there was no attempt at the idea at all, so retrying is exactly what the
    // reply itself is asking for. And even a genuine formatting slip in an
    // otherwise real answer is a coin flip on the *next* attempt, because the
    // model is not deterministic — where a `ToolPermanentError` here meant the
    // tool's own retry budget (`retry: { attempts: 2, backoffMs: 15_000 }`)
    // was never used at all, and a fixable failure ended the run outright.
    throw new ToolTransientError(
      `The model did not answer with JSON. It said: ${excerpt(reply)}`,
      undefined,
      {
        remediation:
          'A retry usually resolves this on its own. If it keeps happening, try a different Gemini tier on this node — Pro follows the format more reliably than flash-lite — or simplify the theme.',
      },
    );
  }

  const missing = IDEA_FIELDS.filter((field) => text(json[field]) === '');
  if (missing.length > 0) {
    // Named — an empty prompt reaching a generator is a successful run that
    // produced the wrong thing, which is far worse than a failure that says
    // why. Transient, though: the model is not deterministic, and a partial
    // answer on one attempt is routinely a complete one on the next; the
    // tool's three attempts and the account walk bound the retrying.
    throw new ToolTransientError(
      `The idea came back without: ${missing.join(', ')}.`,
      undefined,
      {
        remediation:
          'Try a more capable Gemini tier on this node, or make the theme more concrete — a very broad theme is what usually produces a partial answer.',
      },
    );
  }

  const idea = Object.fromEntries(IDEA_FIELDS.map((field) => [field, text(json[field])])) as unknown as Idea;
  idea.lyrics = sung ? text(json['lyrics']) : '';
  // A fixed cast is the style guide, whatever the model repeated back: a
  // paraphrase is exactly the drift between episodes the cast is there to stop.
  idea.styleGuide = format === 'story' ? cast || text(json['styleGuide']) : '';
  idea.scenes =
    format === 'story'
      ? scenesOf(json['scenes'], idea.styleGuide, sceneCount, SCENE_SECONDS)
      : [];
  idea.captions = platformCaptions(idea, json);
  idea.experiment = text(json['experiment']).slice(0, 300);
  idea.arcTitle = text(json['arcTitle']).slice(0, 80);

  const absent: string[] = [];
  if (sung && idea.lyrics === '') absent.push('lyrics');
  if (format === 'story' && idea.styleGuide === '') absent.push('styleGuide');
  if (absent.length > 0) {
    throw new ToolTransientError(`The idea came back without: ${absent.join(', ')}.`, undefined, {
      remediation:
        'Try a more capable Gemini tier on this node, or make the theme more concrete — a very broad theme is what usually produces a partial answer.',
    });
  }
  return idea;
}

/** The line every caption ends with. Meta has no API flag for it; this is the honest place. */
export const AI_DISCLOSURE = 'Made with AI.';

/**
 * A caption for each platform — the model's when it wrote one, otherwise
 * built from the caption and tags it did write. Never missing: a template
 * binds `captions.instagram`, and an empty caption on a publish node is a
 * run that goes green having posted nothing to read.
 */
/**
 * The episode as an upload kit (docs/upload-kit.md): what to paste on each
 * platform when posting by hand. The same captions the publishers bind, with
 * the switches each platform asks for; the files are the review's own
 * attachments (the video and thumbnail upstream of it).
 */
export function kitFromIdea(idea: Pick<Idea, 'title' | 'tags'> & { captions: PlatformCaptions }): UploadKit {
  const tags = idea.tags
    .split(',')
    .map((tag) => tag.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 30);
  return [
    {
      platform: 'youtube',
      title: idea.title.slice(0, 100),
      description: idea.captions.youtube,
      tags,
      settings: { Privacy: 'Public', 'Made for kids': 'No', 'Altered or synthetic content': 'Yes', Type: 'Short' },
    },
    { platform: 'instagram', caption: idea.captions.instagram, settings: { 'Share to Facebook': 'Optional', 'AI label': 'On' } },
    { platform: 'facebook', caption: idea.captions.facebook, settings: { 'AI label': 'On' } },
    { platform: 'tiktok', caption: idea.captions.tiktok, settings: { 'Who can view': 'Everyone', 'AI-generated content': 'On' } },
  ];
}

export function platformCaptions(
  idea: Pick<Idea, 'title' | 'caption' | 'tags'>,
  json: Record<string, unknown>,
): PlatformCaptions {
  const hashtags = idea.tags
    .split(',')
    .map((tag) => tag.trim().replace(/^#/, '').replace(/[^\p{L}\p{N}]+/gu, ''))
    .filter(Boolean)
    .slice(0, 5)
    .map((tag) => `#${tag}`)
    .join(' ');
  const fallback = {
    youtube: [idea.caption, hashtags].filter(Boolean).join('\n\n'),
    instagram: [idea.caption.slice(0, 300), hashtags].filter(Boolean).join('\n\n'),
    facebook: `${idea.caption.split(/(?<=[.!?।])\s/)[0] ?? idea.caption} What do you think?`,
    tiktok: [idea.title, hashtags].filter(Boolean).join(' '),
  };
  const pick = (key: string, alternative: string) => {
    const written = text(json[key]);
    return disclose(written || alternative);
  };
  return {
    youtube: pick('captionYoutube', fallback.youtube),
    instagram: pick('captionInstagram', fallback.instagram),
    facebook: pick('captionFacebook', fallback.facebook),
    tiktok: pick('captionTiktok', fallback.tiktok),
  };
}

function disclose(caption: string): string {
  return /made with ai|ai[- ]generated/i.test(caption) ? caption : `${caption.trimEnd()}\n\n${AI_DISCLOSURE}`;
}

/**
 * A story's scenes, exactly as many as asked for and every one usable.
 *
 * Strict for the same reason the flat fields are: a scene with an empty
 * prompt reaches a video generator and produces *something*, and the run goes
 * green with a clip that has nothing to do with the story. Fewer scenes than
 * asked would leave a template's `scenes.3.prompt` binding empty — the same
 * silent failure one level down. The style guide is prepended to each prompt
 * here, so the clips match whether or not the model remembered to.
 */
function scenesOf(value: unknown, styleGuide: string, expected: number, seconds: number): Scene[] {
  // Flattened one level: the model has answered `"scenes": [[{…}, {…}]]`,
  // which is the right scenes in the wrong container.
  const raw = Array.isArray(value) ? value : [];
  const entries = raw.length === 1 && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : raw.flat(1);
  const scenes = entries.map((entry, index) => {
    const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const prompt = text(record['prompt'] ?? record['videoPrompt']);
    const line = text(record['line'] ?? record['narration'] ?? record['text']);
    if (prompt === '' || line === '') {
      throw new ToolTransientError(`Scene ${index + 1} came back without a ${prompt === '' ? 'prompt' : 'line'}.`, undefined, {
        remediation: 'Try a more capable Gemini tier on this node, or fewer scenes.',
      });
    }
    const guide = (candidate: string) =>
      styleGuide && !candidate.toLowerCase().startsWith(styleGuide.slice(0, 40).toLowerCase())
        ? `${styleGuide} ${candidate}`
        : candidate;
    // Optional: a scene without one is still a scene. Only the first frame is
    // drawn from it, and the image node says so if it is empty.
    const frame = text(record['frame'] ?? record['framePrompt'] ?? record['openingFrame']);
    return { prompt: guide(prompt), line, durationSeconds: seconds, frame: frame ? guide(frame) : '' };
  });
  if (scenes.length !== expected) {
    throw new ToolTransientError(
      `The story came back with ${scenes.length} scene${scenes.length === 1 ? '' : 's'}, not ${expected}.`,
      undefined,
      { remediation: 'Try a more capable Gemini tier on this node; flash-lite miscounts scenes more often than Pro.' },
    );
  }
  return scenes;
}

/**
 * The first balanced `{…}` in the reply, parsed.
 *
 * Braced-scan rather than a regex, because a script legitimately contains
 * braces and a greedy `\{.*\}` would swallow trailing prose while a lazy one
 * would stop at the first nested close. Strings are tracked so a `}` inside the
 * script does not end the object.
 *
 * The same scan repairs two more things while it is in there, both because a
 * web-app model's reply is typed text, not an API's JSON encoder:
 *
 * - An unescaped control character inside a string — "script" reliably comes
 *   back with a literal line break instead of `\n`.
 * - A literal `"` inside a string that is a quotation mark in the prose, not
 *   the end of the value — `the "eyes" glow` — which a plain `JSON.parse`
 *   reads as the string ending after `the `, leaving `eyes` dangling where a
 *   comma or brace was expected. Whether a `"` closes the string is decided by
 *   what follows it: real JSON only ever has `,`, `}`, `]` or `:` (the last for
 *   a key) directly after a closing quote, once whitespace is skipped —
 *   anything else means the quote was punctuation, not a delimiter, so it is
 *   escaped and the scan stays inside the string.
 *
 * Both failures used to look unexplainable rather than a formatting slip,
 * because `excerpt()` collapses whitespace for the error message and a stray
 * quote mid-sentence does not visually stand out either.
 */
export function extractJson(reply: string): Record<string, unknown> | null {
  // Every place an idea object could start, not only the first brace. Seen
  // live: the web app pasted a second, complete reply into the middle of the
  // first one's `script` string — `…turning{\n  "title": …` — so the first
  // brace opened an object that never closed and the whole reply read as
  // prose, while a complete object with every field sat a few hundred
  // characters further on. The best candidate wins: the one with the most
  // non-empty idea fields, ties to the earliest.
  const starts: number[] = [];
  for (const match of reply.matchAll(/\{\s*"/g)) starts.push(match.index);
  if (starts.length === 0 && reply.includes('{')) starts.push(reply.indexOf('{'));
  let best: Record<string, unknown> | null = null;
  let bestScore = -1;
  for (const start of starts.slice(0, 8)) {
    const candidate = extractJsonFrom(reply, start);
    if (!candidate) continue;
    const score = IDEA_FIELDS.filter((field) => text(candidate[field]) !== '').length;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
    if (score === IDEA_FIELDS.length) break;
  }
  return best;
}

/**
 * A last-resort read for a reply that abandoned JSON's grammar entirely —
 * `"title": The Fish That Looks Through Its Own Skull,` with no quotes around
 * the value at all. `extractJson`'s repairs assume there is a real string to
 * fix; this is for when there is not.
 *
 * The field names and their order are fixed (`IDEA_FIELDS`), so rather than
 * parse JSON at all, this looks for each `"field":` in turn and takes
 * everything up to the next one as its value — forgiving of a missing quote,
 * an extra one, or a stray control character, because none of those change
 * where one field ends and the next begins.
 */
function extractFields(reply: string): Record<string, unknown> | null {
  const found: Record<string, string> = {};

  for (let index = 0; index < IDEA_FIELDS.length; index += 1) {
    const field = IDEA_FIELDS[index]!;
    const key = reply.match(new RegExp(`"${field}"\\s*:\\s*`));
    if (!key || key.index === undefined) continue;

    const rest = reply.slice(key.index + key[0].length);
    const nextField = IDEA_FIELDS[index + 1];
    const boundary = nextField
      ? rest.search(new RegExp(`,?\\s*"${nextField}"\\s*:`))
      : rest.search(/\}\s*$/);
    const raw = boundary === -1 ? rest : rest.slice(0, boundary);

    // A leading or trailing quote is the value's own JSON delimiter if the
    // model wrote one at all — strip it either way, along with a trailing
    // comma, rather than assume it is or is not there.
    found[field] = raw.trim().replace(/^"/, '').replace(/,$/, '').replace(/"$/, '').trim();
  }

  return Object.keys(found).length > 0 ? found : null;
}

/** A field's text, whatever shape the model chose to put it in. */
function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  // Tags are the field a model most often answers as an array despite being
  // asked for a string, and rejecting that would be pedantry — the value is
  // right and only the container is not.
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string').join(', ');
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function excerpt(reply: string): string {
  const collapsed = reply.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 200 ? collapsed : `${collapsed.slice(0, 199)}…`;
}
