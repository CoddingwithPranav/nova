import { z } from 'zod';
import type { TopicCadence, TopicFormat, TopicOriginality } from './lab-settings.js';
import { TOPIC_SCENE_SECONDS, TOPIC_SCENES, type ParticlePreset, type TopicVisual } from './topic-video.js';

/**
 * Built-in topic packs (docs/ideas-studio.md, Topic packs): a set of research
 * topics, each seeded with one example idea — the operator's own prompt — that
 * research follows and varies. Importing a pack adds the topics that are not
 * there yet and files each example as an own, saved example idea.
 */

export interface TopicPackTopic {
  key: string;
  label: string;
  /** What research looks into. */
  niche: string;
  /** The standing brief: what stays, and what each new idea may change. */
  direction: string;
  /** Story (four beats, each scene carrying on), showcase (four variations) or set (four variations on one fixed set). */
  format: TopicFormat;
  /** The Flow model its scenes render with; Omni when unset. */
  videoModel?: string;
  /** `fan-art` lets the topic name existing characters (the safety rules still apply). */
  originality?: TopicOriginality;
  /** What the titles, hooks and dialogue are written in; English when unset. */
  language?: string;
  /** A recurring cast, word for word — the character sheet is drawn from it and every scene restates it. */
  cast?: string;
  /** A generated instrumental under every video, described as a style. */
  musicBed?: string;
  /** Each scene animated from a still drawn first — what the subject is made of holds. */
  stills?: boolean;
  /** A narrator's voice (Kokoro id) telling the story over silent scenes, captioned. */
  narrator?: string;
  /** Flow, or a still per scene with particles and no Flow at all; Flow when unset. */
  visual?: TopicVisual;
  /** The particle look when the scene writer's pick is not one. */
  particles?: ParticlePreset;
  example: { title: string; prompt: string };
}

export interface TopicPack {
  id: string;
  name: string;
  summary: string;
  /** How often each imported topic is researched, and how many ideas each pass asks for. */
  cadence: TopicCadence;
  count: number;
  topics: TopicPackTopic[];
}

export const importTopicPackSchema = z.object({ confirm: z.literal('IMPORT') });

/** "Update channels from the pack" (`IdeasService.refreshPack`): rewrites briefs and re-versions automations — the body must say `REFRESH`. */
export const refreshTopicPackSchema = z.object({ confirm: z.literal('REFRESH') });

/**
 * "Replace everything with this pack": every saved workflow, every topic and
 * its ideas deleted, then the pack imported and each topic automated. The body
 * must say `REPLACE` — it deletes run history too.
 */
export const replaceWithPackSchema = z.object({ confirm: z.literal('REPLACE') });

export interface ReplaceWithPackResult {
  workflowsDeleted: number;
  topicsDeleted: string[];
  added: string[];
  automated: Array<{ key: string; workflowId: string; hour: number | null }>;
  researchQueued: string[];
}

/** "Automate it": when the topic's daily video runs, in the Ideas section's time zone. Staggered by topic when unset. */
export const automateTopicSchema = z.object({
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
});

const SECONDS = TOPIC_SCENE_SECONDS;
const SCENES = TOPIC_SCENES;
const TOTAL = SCENES * SECONDS - 2;

/** What every channel's prompts share, whatever the format. */
const COMMON = [
  `Write the videoPrompt as one complete, self-contained prompt for scene 1 — a ${SECONDS}-second vertical 9:16 shot — in the same style, detail and length as the example: photorealistic unless the example says otherwise, no text, captions or logos on screen. Action starts in the first second: no slow fade-in, no empty establishing beat.`,
  'Title: short and curiosity-driven, naming what is new in this one (the food, the material, the animal, the place…).',
  // "Time gap shouldn't be much between clips" (operator, 2026-10-18): a clip
  // that settles and holds at its end reads as a pause at every cut.
  'Motion carries through to the very last frame of every scene — no settling, no pause, no held pose, no slow ending — so each cut lands mid-movement and the scenes flow straight into each other.',
];

/**
 * A showcase channel: four scenes, each a different subject of the formula,
 * joined by tight cuts (about thirty seconds). The idea names all four; the
 * scene writer (`ideas.package`) writes scenes 2–4.
 */
const showcase = (varies: string, extra: string[] = []) =>
  [
    "Every idea keeps the example's formula — concept, camera framing, lens, lighting, mood, sound and background — and is one fresh set of variations of it.",
    `Change only: ${varies}. Each idea picks a different combination from the others and from every title already made.`,
    `The video is ${SCENES} scenes of ${SECONDS} seconds (about ${TOTAL} seconds) joined by tight cuts, each showing a DIFFERENT subject — no subject repeats inside a video. In "story", list the ${SCENES} subjects, numbered 1–${SCENES}; write subject 1 as the videoPrompt and name the set in the title (e.g. "Four crystal cakes, four worlds").`,
    ...extra,
    ...COMMON,
  ].join('\n');

/**
 * A showcase on one fixed set: the set (the jar and plate, the studio
 * surface) is drawn once and every scene is animated from that picture, so
 * only the subject changes between scenes.
 */
const onSet = (set: string, varies: string, extra: string[] = []) =>
  showcase(varies, [
    `The set never changes inside a video: ${set}. Describe it identically in every scene; only the subject changes.`,
    ...extra,
  ]);

/**
 * A story channel: one complete little story in four beats, each scene
 * carrying on from the last one's final frame. It must resolve on screen —
 * an unfinished story is the failure the operator saw most.
 */
const story = (varies: string, extra: string[] = []) =>
  [
    "Every idea keeps the example's world, characters or subject, camera language, lighting and mood, and tells a new little story in it.",
    `Change: ${varies}. Each idea is a different situation from the others and from every title already made.`,
    'A story people want to watch to the end, not random events: a character the viewer instantly likes, a want or problem they recognise, an obstacle that makes it hard, and a clever, kind or funny solution that pays off emotionally — the shapes that travel: the underdog wins, a kindness is repaid, a funny reversal, a satisfying transformation. Nothing happens without a reason.',
    'Continuity is part of the story: the same characters with the same look, in the same place, from the first beat to the last — no one appears or changes without the story saying why.',
    `The video is ${SCENES} beats of ${SECONDS} seconds (about ${TOTAL} seconds), each scene carrying on from the exact last frame of the one before. In "story", write the ${SCENES} beats, numbered 1–${SCENES}: 1 HOOK — a striking image and the problem or goal, clear in the first second; 2 BUILD — the attempt; 3 TURN — a complication or surprise that follows from beat 2; 4 PAYOFF — the problem solved or the goal reached, visibly, on screen. Every beat is caused by the one before it, the whole story makes sense with the sound off, and it ends resolved — never on a cliffhanger, never "to be continued".`,
    "End on an image that echoes the opening — the same framing, the problem now solved — so the Short reads as one satisfying loop and invites a replay.",
    'The videoPrompt is beat 1 only.',
    ...extra,
    ...COMMON,
  ].join('\n');

/** The rule for any channel whose characters speak: one voice per scene, named by look, because a video model gives a line to whoever it likes when two could say it. */
/**
 * The operator's YouTube channels, 2026-09-28 — one topic each, researched
 * daily, each with its own daily video (docs/ideas-studio.md, Channels).
 *
 * The examples are the operator's prompts, cleaned for Flow's filters
 * (`screenPrompt`, `content-safety.ts`): a "young girl" is a woman seen from
 * behind, a creature "shaped like a baby" is a chubby egg creature, the anime
 * channel's named characters are original ones, and "Pixar-style" is described
 * in plain words — Flow refuses third-party characters and studio looks.
 */
/**
 * The operator's YouTube channels, 2026-09-28 — one topic each, researched
 * daily, each with its own daily video (docs/ideas-studio.md, Channels).
 * Rewritten 2026-10-02 from the operator's review of a week of them: every
 * video is four scenes and about thirty seconds, a showcase shows four
 * *different* subjects, a story resolves on screen, and the channels marked
 * "quality important" render with Veo.
 *
 * The examples are the operator's prompts, cleaned for Flow's filters
 * (`screenPrompt`, `content-safety.ts`): a "young girl" is a woman seen from
 * behind, a creature "shaped like a baby" is a chubby egg creature, and
 * "Pixar-style" is described in plain words — Flow refuses studio looks.
 * AnimeDrift is the one fan-art topic: its characters are named, existing ones,
 * at the price of refusals (the operator's call, 2026-10-02).
 */
export const YOUTUBE_CHANNELS_PACK: TopicPack = {
  id: 'youtube-channels-15',
  name: 'My YouTube channels — 15 channels, a video a day each',
  summary:
    'One topic per channel — LittleFeast, GeleeMagic, CrystalCut, TinyMunchies, WildVista, Demo Kitchen, SnackGroove, AnimeDrift, OddlyReal, PawPop, WildyPop, LittHam, BuildBig, FoodFlow, VeggieTale — researched daily, each making a 40-second, four-scene video for the phone.',
  cadence: 'daily',
  count: 3,
  topics: [
    {
      key: 'littlefeast',
      label: 'LittleFeast',
      format: 'showcase',
      niche: 'hyper-realistic macro ASMR of a hand cooking miniature food in a tiny kitchen made entirely of one precious material',
      direction: showcase('the miniature food being prepared and the one material the whole kitchen and its cookware are made of (crystal, gold, jade, rose quartz, amber, glass, marble, pearl, obsidian…) — four different dishes, each in a different material'),
      example: {
        title: 'Miniature pancakes in a kitchen made of crystal',
        prompt:
          'A hyper-realistic cinematic macro shot of a human hand preparing miniature fluffy pancakes inside an exquisite miniature kitchen crafted entirely from clear crystal. The hand carefully handles miniature crystal cookware and utensils with steady, delicate precision. Natural sunbeams stream across the tiny setup, casting brilliant prismatic light leaks, vivid caustic reflections, and a soft, dreamy bokeh in the background. Ultra-detailed close-up, flawless fluid and material physics, realistic gentle sizzle, photorealistic, luxury craftsmanship aesthetic, soothing ASMR mood, 8K resolution.',
      },
    },
    {
      key: 'geleemagic',
      label: 'GeleeMagic',
      format: 'showcase',
      niche: 'a silver fork cleanly slicing glowing crystal-clear jellies shaped like fruits, sea creatures and animals, on a pitch-black void',
      // More variety (operator, 2026-10-18): "apple jelly, fish jelly, ocean
      // creature, cat jelly" — not only round cakes with a diorama on top.
      direction: showcase("the jelly: its SHAPE — a glossy apple, a fish, an octopus, a jellyfish, a sea turtle, a seashell, a cat, a bunny, a strawberry, a swan, a round cake with a crystal diorama on top… — its colours, and what glows or floats inside it (bubbles, tiny fish, flowers, stars, fruit pieces, sparkles) — four different jellies, ONE per scene, each sliced once", [
        'Every jelly is ultra-clear, glossy and wobbly, shaped exactly like its subject with crisp recognisable features (the fish has fins and a tail, the cat has ears and whiskers), glowing softly from inside.',
        'Every scene is the same framing: one whole jelly centred on the black void, the fork entering from the right and lifting a clean piece away so the inside shows, the jelly wobbling as it is cut.',
        'Four DIFFERENT shapes in one video, mixing kinds — for example a fruit, a sea creature, an animal and a cake — never the same shape or colour twice.',
      ]),
      example: {
        title: 'Slicing a glowing crystal fish jelly',
        prompt:
          'A cinematic medium shot, wide and pulled back, of an elegant hand slicing a glossy, ultra-clear aqua-blue jelly shaped exactly like a fish — fins, tail and scales moulded in crisp detail, tiny bubbles and golden flecks glowing inside — with a polished silver fork, on a pitch-black void. The jelly wobbles as the fork lifts a clean piece away, light refracting into rainbow caustics. Magical realism, slow motion, photorealistic, 8k.',
      },
    },
    {
      key: 'crystalcut',
      label: 'CrystalCut',
      format: 'showcase',
      // From a still, not text: a "frosted glass orange" from text came out an
      // ordinary orange on nova (2026-10-03). Gemini draws the glass subject
      // first and Flow animates the cut from that picture.
      stills: true,
      niche: "macro ASMR of hands slicing fruits and animal figures made entirely of clear crystal glass with a glitter-filled glass chef's knife, revealing luminous cores",
      // Animals too (operator, 2026-10-18): "the crystal cut will also contain animal crystal".
      direction: showcase("the crystal subject — a fruit (an apple, a pear, a peach, a lemon, a plum, a strawberry…) or an animal figure (a cat, a fox, an owl, a rabbit, a turtle, a fish, a bear cub…) — what glows inside it (a galaxy, an aurora, a lava core, an ocean, a nebula, amber stardust…), and the colour of the knife's floating glitter — four different subjects, usually two fruits and two animals", [
        'Every subject is made ENTIRELY of clear, transparent crystal glass — a cut-glass sculpture in its shape: you can see through it, light bends through it, sharp glassy highlights and rainbow refractions on its edges, the glowing core visible inside before the cut. A fruit is never a real fruit (no peel, no skin texture, no pulp, no juice) and an animal is a still glass figure, never alive, never moving on its own. Never "frosted". Write "made entirely of clear crystal glass" in every scene.',
        'Four DIFFERENT subjects in one video, mixing fruits and animal figures — never the same subject twice — each with a different glowing core.',
        'The cut is ONE single downward slice through the centre, and the subject falls open into EXACTLY TWO glass halves that rock apart — never three pieces, never slices, never a wedge cut out. Say "falls open into exactly two halves" in every scene.',
      ]),
      example: {
        title: 'Slicing a crystal fox with a galaxy inside',
        prompt:
          "Macro ASMR close-up of hands using a transparent glass chef's knife filled with floating stardust glitter to make one single smooth slice straight down through the centre of a sitting fox figure made entirely of clear crystal glass — transparent like a cut-glass sculpture, light bending through it, sharp glassy highlights, a glowing violet galaxy core visible inside — and the fox falls open into exactly two halves that rock apart on a dark reflective surface. Moody dark background, crisp macro focus, photorealistic 8k.",
      },
    },
    {
      key: 'tinymunchies',
      label: 'TinyMunchies',
      format: 'story',
      niche: 'cute stop-motion claymation where anthropomorphic baking ingredients make a sweet treat together on a rustic kitchen counter',
      direction: story('the treat being made (donuts, cupcakes, cookies, a pie, macarons, a cake…) and which little ingredient characters make it — the payoff is the finished treat, shown whole'),
      example: {
        title: 'Flour and butter make strawberry donuts',
        prompt:
          'Cinematic stop-motion macro animation on a rustic wooden kitchen counter. Adorable anthropomorphic baking ingredients — a fluffy flour ball and a smooth butter drop with tiny stick legs and black beady eyes — happily jump into a ceramic mixing bowl. Puffs of flour burst out, transforming into a cheerful, soft dough creature that stretches and begins rolling itself flat with a wooden rolling pin, little ring shapes starting to press out of it. Warm cosy farmhouse lighting, playful claymation movement, photorealistic tactile textures, 8k.',
      },
    },
    {
      key: 'wildvista',
      label: 'WildVista',
      format: 'showcase',
      niche: 'breathtaking cinematic fantasy landscapes — surreal glowing worlds under giant moons, planets and auroras — with slow ambient motion and no people',
      direction: showcase(
        'the world: its colour, ground (flowers, ice, moss forest, golden dunes, crystal plains…), sky (blood moon, gas giant, nebula, auroras, giant sun) and one striking element (a frozen waterfall, floating islands, a glowing tree, a volcano) — four different worlds',
        [
          'Pure landscape: NO person, figure, silhouette, rider, traveller, animal, bird, creature or character of any kind, not even far away. Say "an empty landscape with no people or animals" in every scene.',
          'Four completely DIFFERENT worlds: a different ground, sky and colour palette in every scene — four scenes, never one world seen four times.',
        ],
      ),
      example: {
        title: 'Crimson flower field under a blood moon',
        prompt:
          'A breathtaking cinematic vertical 9:16 shot in 8k with cinematic lighting and slow ambient motion of an empty landscape with no people: a vast field of glowing red flowers sways under a dark crimson sky dominated by a massive blood moon, a distant volcano softly erupting on the horizon, embers drifting through the air, the camera gliding slowly forward over the petals.',
      },
    },
    {
      key: 'foodzoo',
      label: 'Demo Kitchen',
      format: 'set',
      niche: 'hands tipping a glass container from which dozens of palm-sized fluffy animals tumble out onto a plate',
      direction: onSet(
        'one clear glass mason jar held by a pair of adult hands above one round white ceramic plate on a dark rustic wooden table, warm side light',
        'the tiny animal (pandas, bunnies, kittens, ducklings, hedgehogs, otters, penguins…) — four different animals, one per scene, tumbling out of the same jar onto the same plate',
        [
          'The jar and the plate are IDENTICAL in every scene — the same size, shape, glass and rim, the same plate in the same spot on the same table, the hands tilting the jar the same way. Only the animal changes.',
          'Four DIFFERENT animals, one kind per scene — never the same animal twice in one video.',
        ],
      ),
      example: {
        title: 'Tiny pandas tumble out of a mason jar',
        prompt:
          'A close-up shot of a pair of adult hands gently tilting one clear glass mason jar over one round white ceramic plate on a dark rustic wooden table. Dozens of miniature, palm-sized, fluffy baby pandas tumble and spill out of the jar onto the plate. The tiny pandas have soft, detailed fur, round bodies and cute expressive faces. Warm natural side lighting, shallow depth of field, macro photography, hyper-realistic, 8k, cinematic quality.',
      },
    },
    {
      key: 'snackgroove',
      label: 'SnackGroove',
      format: 'showcase',
      niche: 'a cute, funny surreal miniature creature made entirely of one cooked food, dancing with real energy, shot like food photography',
      musicBed:
        'A bouncy, playful, funny instrumental dance beat: plucky bass, bright marimba or synth hook, snappy claps, cartoon-comedy accents, about 115 BPM, energetic from the first second. Strictly instrumental — no vocals, no singing, no lyrics.',
      direction: showcase('the food the creature is made of (a pancake, a dumpling, a croissant, a sushi roll, a waffle, a bao…), how its face, hood, belly and limbs are formed from it, and its dance move — four different creatures', [
        'Always call it "a chubby little creature made of …" — never "baby", "infant" or "child": the video model refuses those words.',
        'Every creature DANCES with real energy for the whole scene — bouncing on the beat, hip shakes, spins, a little jump — and does one funny thing (a wobble that nearly topples it, a wink to camera, a proud pose at the end). Cute AND funny, never still.',
        'The dance starts in the first frame and never stops: a real, rhythmic, full-body dance with big energetic moves, not a wiggle or a pose.',
      ]),
      example: {
        title: 'A chubby little fried-egg creature busts a move',
        prompt:
          'A full-body macro shot of a cute, surreal chubby little creature made entirely out of a cooked sunny-side-up fried egg, dancing with real energy on a light wooden table: it bounces on the beat, shakes its hips, spins once so its crispy lace-edged egg-white hood flaps, wobbles comically as if about to topple, then strikes a proud pose and winks at the camera. Its round face has plump translucent golden yolk cheeks and tiny glossy black bead eyes, its round belly is a bright, glossy, runny yolk, its stubby arms and legs are textured egg white with golden crispy bubble edges. Upbeat bouncy music, soft warm studio lighting, shallow depth of field, photorealistic food photography, 8k, vertical 9:16.',
      },
    },
    {
      key: 'animedrift',
      label: 'AnimeDrift',
      // A story, not a gallery (operator, 2026-10-18): "story based with few
      // characters which make a realistic engaging story that people will watch
      // with suspense". Fan art: famous characters by name, always as adults.
      format: 'story',
      originality: 'fan-art',
      niche: 'suspenseful hyper-realistic live-action short stories starring two or three famous anime characters in their grown-adult forms',
      direction: story('the two or three famous characters (from one or two series — e.g. a Naruto ninja, a One Piece pirate, a Demon Slayer swordsman, a Jujutsu Kaisen sorcerer, a Dragon Ball fighter), the danger or mystery they face (a collapsing bridge, a monster in the fog, a trap, a rival who is not what he seems, a race against time) and the place', [
        'SUSPENSE is the point: scene 1 opens on a real threat or mystery in the very first second; every scene raises the stakes; scene 3 is a twist the viewer did not see coming; scene 4 is the release — the characters win, escape or uncover the truth, shown plainly. The viewer must want to know what happens next at every cut.',
        'Realistic and grounded: a hyper-realistic live-action look, real physics, real places, cinematic lighting; powers are used sparingly and only when the story needs them.',
        'Two or three characters at most, the same ones from the first frame to the last. Name each character AND describe them in full — hair, eyes, outfit, signature mark — so the picture is right even if the name is not read; recognisable by their signature hair, outfit, colours and marks, but always drawn as grown adults in their mid-twenties or older, with adult faces and builds (many of these heroes are teenagers in their series: show the adult version).',
        'Dialogue makes it gripping: one short, tense line in a scene where it matters, spoken by one character, attached to how they look.',
      ]),
      example: {
        title: 'Zoro and Tanjiro trapped on a collapsing bridge',
        prompt:
          'Cinematic vertical 9:16 hyper-realistic live-action shot at night, heavy rain: Roronoa Zoro as a grown adult — short green hair, a scar over his left eye, a green haramaki and three katanas at his hip — and Tanjiro Kamado as a grown adult — dark burgundy hair, a scar on his forehead, a green-and-black checkered haori — sprint across an old rope bridge over a deep gorge as the planks behind them snap and fall away into the dark; Zoro shouts "Don\'t look down!" while lightning lights the gorge. Real rain and wind physics, dramatic rim light, shallow depth of field, 8k.',
      },
    },
    {
      key: 'oddlyreal',
      label: 'OddlyReal',
      format: 'story',
      niche: 'surreal photorealistic time-lapse where an everyday object is lost, buried, sprouts like a seed and grows into a real tree bearing that object as fruit',
      direction: story('the object (a phone, a sneaker, a headphone, a camera, a teapot, a watch…), where it falls from, and the landscape', [
        'The four beats are fixed: 1 the object falls to the ground and heavy rain hits it, with visible water splashing off the object itself; 2 it sinks into the mud and, in a soil cross-section, sprouts white roots and a green shoot; 3 the shoot grows in time-lapse into a REAL tree — a woody trunk, branches and green leaves, a believable plant, nothing mechanical; 4 the full-grown tree, seen whole, bears many copies of the object hanging evenly from its branches like ripe fruit, and an adult hand picks one.',
        'It is a PLANT from beat 2 on: roots, a green stem, then a woody trunk with bark, branches and real leaves. The fruit in beat 4 are exact copies of the beat-1 object — the same colour, shape and size, each one whole, upright and neatly aligned, hanging by a short green stem — never broken, tilted, jumbled or merged into the leaves.',
        'Describe the object identically, word for word (colour, material, shape), in every beat — the same object from first frame to last.',
      ]),
      example: {
        title: 'A lost phone grows a phone tree',
        prompt:
          'Cinematic vertical 9:16 time-lapse, surreal photorealistic style. A deep plum-purple smartphone tumbles off the open rear of a truck on a desert highway and lands face-up on the roadside dirt; storm clouds roll in and heavy rain pours down, fat drops hitting the phone and splashing water off its glass in bright bursts as muddy puddles spread around it. High-detail textures, natural time-lapse motion, realistic water and soil simulation.',
      },
    },
    {
      key: 'pawpop',
      label: 'PawPop',
      format: 'story',
      niche: 'macro ASMR of glossy jelly-like animals slowly emerging from squeezed paint tubes and lining up in a row on a clean studio surface',
      direction: story('the four jelly animals (mouse, cat, frog, bunny, octopus, duckling, fox…), their colours, and the tubes they come from', [
        'The same row of four paint tubes lies on the grey surface in every beat. Each beat a hand squeezes the NEXT tube, left to right, and a new, different jelly animal slides out and stands beside the ones already out — so beat 1 ends with one animal, beat 4 with all four standing in a neat row, side by side, facing the camera. Restate the animals already standing in every beat.',
        'Four DIFFERENT animals in four different colours — never the same animal twice — and each one stands upright in the row, aligned one after another, the same height off the surface.',
      ]),
      example: {
        title: 'Four jelly animals squeeze out of paint tubes',
        prompt:
          'A macro close-up ASMR video on a clean neutral grey studio surface with a neat row of four vibrant paint tubes lying side by side. A hand gently squeezes the first tube on the left, and from its open nozzle a glossy, semi-translucent, neon-pink jelly mouse slowly emerges, stretching and sliding out smoothly until it stands on the surface in front of its tube, blinking its tiny bead-like eyes. Satisfying fluid motion, hyper-detailed textures, soft studio lighting, clean minimalist background, gentle stop-motion aesthetic.',
      },
    },
    {
      key: 'wildypop',
      label: 'WildyPop',
      format: 'showcase',
      niche: 'photorealistic 3D baby animals dressed in vibrant traditional folk costumes, dancing with high energy in beautiful heritage settings',
      musicBed:
        'A high-energy instrumental dance track in a style trending on Shorts right now: punchy drums, a catchy synth or brass hook, driving bass, 120–128 BPM, builds fast and never drops the energy. Strictly instrumental — no vocals, no singing, no lyrics.',
      direction: showcase('the animal (monkey, panda, elephant calf, bunny, goat, bear cub…), the regional folk costume and dance, and the heritage setting — four different animals, each in a different costume', [
        'High-energy choreography for the whole scene — jumps, fast spins, stomping footwork and arm swings on a driving beat; never a slow sway.',
        'Four DIFFERENT animals in four different costumes — never the same animal twice. Party energy from the first frame to the last: big jumps, fast spins, stomps, arms up, moving with the beat.',
        'Sound: an upbeat instrumental dance beat with drums, no singing.',
      ]),
      example: {
        title: 'A baby monkey dances in Rajasthani folk attire',
        prompt:
          'Cinematic full-body eye-level vertical 9:16 video, photorealistic 3D render, warm outdoor lighting. A cute baby monkey in vibrant traditional Rajasthani folk attire — an ornate red-and-gold turban with golden beads, a colourful embroidered open vest, beaded necklaces and bracelets, a flared pleated skirt with bright red, orange and blue patches and golden tassels, and ghungroo bell anklets — dances with high energy on a sun-warmed stone courtyard before blurred ancient temple ruins: it jumps, stomps fast footwork on the beat, swings its arms and spins so the skirt flares out in a wide swirl. Driving instrumental drum beat, no singing. Ultra-fine fur, natural cloth physics, realistic tassel and bell movement, shallow depth of field, 8K.',
      },
    },
    {
      key: 'litham',
      label: 'LittHam',
      format: 'story',
      niche: 'a tiny ultra-fluffy hamster office worker living funny, relatable everyday moments in a big human world',
      cast: 'Stylised 3D animation with ultra-detailed fur and warm cinematic light. The hamster office worker: a tiny, chubby, ultra-fluffy golden-and-white hamster with big glossy dark eyes, wearing a pink polka-dot bow headband, white over-ear headphones, a tiny pink backpack and a blue ID-badge lanyard. People appear only as feet, legs and hands.',
      direction: story("the everyday situation (the commute, a lift, a coffee queue, a rainy walk, a meeting, grocery shopping…) and how the hamster wins in the end", [
        'Keep the hamster the same every time, restated in every beat: chubby, ultra-fluffy, pink polka-dot bow headband, white over-ear headphones, tiny pink backpack, ID-badge lanyard. People appear only as feet, legs and hands.',
        'One clear, relatable situation, readable with the sound off, solved on screen by beat 4.',
      ]),
      example: {
        title: 'A tiny hamster survives the rush-hour metro',
        prompt:
          'Cinematic macro low-angle vertical 9:16 video, 3D animation style. A tiny, chubby, ultra-fluffy hamster wearing a pink polka-dot bow headband, white over-ear headphones, a tiny pink backpack and an ID-badge lanyard stands squished on the floor of a crowded subway train between the giant shoes and trouser legs of standing commuters, looking up with huge teary eyes; then it clings nervously to a vertical metal pole as the carriage sways, wipes its brow and lets out an exhausted sigh. Ultra-detailed fur, shallow depth of field, warm cinematic lighting.',
      },
    },
    {
      key: 'buildbig',
      label: 'BuildBig',
      format: 'story',
      niche: 'macro magical-realism shots of tiny miniature workers in hats and overalls reviving or building something at giant scale',
      direction: story('what the tiny workers care for or build (a withered sapling, a cracked egg, a broken teacup, a sand castle, a melting ice sculpture…) and the landscape', [
        'The story must make physical sense: 1 the problem shown plainly (what is broken and why it matters); 2 the workers bring the right tools and start; 3 a setback that fits the job (the crack spreads, the water runs off); 4 they fix it and the FINISHED result is shown whole, clearly working, the workers celebrating. Each beat states what the workers are doing and why.',
        'A viewer with the sound off understands what is wrong, what the workers do about it and that it worked — no magic, no unexplained jumps, the same object and workers from first frame to last.',
      ]),
      example: {
        title: 'Tiny workers revive a withered sapling',
        prompt:
          'A macro close-up vertical 9:16 shot on dry, cracked desert earth. A tiny withered plant sapling droops, its last leaves brown, and miniature workers in hard hats and overalls gather round it, pointing at the dry cracks around its roots and unrolling a tiny blueprint of an irrigation channel. Photorealistic 8k, magical realism, cinematic macro lighting, shallow depth of field, smooth satisfying motion.',
      },
    },
    {
      key: 'foodflow',
      label: 'FoodFlow',
      format: 'story',
      niche: 'hyper-realistic tilt-shift miniature dioramas where tiny figurines explore and build a civilisation around a giant Indian street food',
      direction: story('the street food (pani puri, samosa, vada pav, jalebi, pav bhaji, dosa, momos…) and what the miniature people build and do around it'),
      example: {
        title: 'A miniature village built on pani puri',
        prompt:
          'A hyper-realistic miniature diorama in tilt-shift macro, centred on Indian pani puri. Tiny detailed figurines explore giant crispy golden spherical puris on a bed of cumin seeds and fresh coriander sprigs. A miniature explorer climbs a giant hollow puri with a rope while rivers of vibrant green mint-coriander water flow through crevices; a tiny chef pours spiced water and a boatman rows an empty puri shell like a coracle towards a village built on a flat papdi base, where a towering central puri starts to rumble. Macro lens, shallow depth of field, warm cinematic natural light, intricate textures, 8k, photorealistic stop-motion miniature aesthetic.',
      },
    },
    {
      key: 'veggietale',
      label: 'VeggieTale',
      format: 'story',
      language: 'Hindi',
      // The video model's Hindi was poor and four lines in thirty seconds told
      // no story (operator, 2026-10-03): silent scenes, a Hindi narrator.
      narrator: 'hm_omega',
      niche: 'an emotional 3D-animated comedy-drama series about Aalu, a humble potato mechanic, and his grumpy onion boss Pyaaz Seth, in a small South Asian town',
      cast: 'Original stylised 3D animation with soft realistic textures. Aalu Mechanic: an adult anthropomorphic potato with expressive eyes and a kind face, a worn green-blue denim mechanic jumpsuit, brown work boots and a leather cross-body tool bag. Pyaaz Seth: an adult anthropomorphic red onion with a stern face and thick eyebrows, in a white kurta and a black embroidered waistcoat. The garage: a small roadside auto repair garage on a dusty South Asian town street, a heavy metal rolling shutter, tools on a pegboard, oil cans and spare parts.',
      direction: story("one everyday problem at the garage that ANYONE can see at a glance — a flat tyre, a snapped bicycle chain, a car that will not start in the rain, a leaking radiator, a wobbly cart wheel — and the one clever fix Aalu finds with something already in the garage", [
        'The cast never changes, restated in every beat. Aalu Mechanic: an adult anthropomorphic potato with expressive eyes, a worn green-blue denim mechanic jumpsuit, brown work boots and a leather cross-body tool bag. Pyaaz Seth: an adult anthropomorphic red onion, grumpy and stern, in a white kurta and a black embroidered waistcoat.',
        'A story a child understands in forty seconds: ONE problem, shown plainly in beat 1 (the flat tyre, the steam, the snapped chain — big and obvious in frame); beat 2 Aalu tries the obvious fix; beat 3 it is not enough and Pyaaz Seth gets impatient; beat 4 Aalu\'s clever fix works, shown working (the car drives off, the wheel spins true), and Pyaaz Seth smiles. One clear action per beat, nothing else happening, no extra characters.',
        'NOBODY SPEAKS ON SCREEN: the characters act everything out with big, clear gestures and expressions, mouths closed — a narrator tells the story in Hindi over the scenes. Never write dialogue or a spoken line into a scene. Style: original stylised 3D animation with soft realistic textures — never name a studio.',
        'The problem and the fix make plain physical sense: from the pictures alone a viewer sees what broke, what Aalu uses and how it fixes it. No magic, no coincidence, nothing that only the narration explains.',
      ]),
      example: {
        title: 'Aalu fixes the car that would not start',
        prompt:
          'Cinematic original stylised 3D animation, vertical 9:16. In a dusty South Asian town garage at morning, an old blue car sits with its bonnet up and a thin plume of steam rising from it; an adult anthropomorphic red onion boss in a white kurta and black embroidered waistcoat stands beside it, arms folded, frowning and tapping his wristwatch. An adult anthropomorphic potato mechanic with expressive eyes, wearing a worn green-blue denim jumpsuit, brown work boots and a leather cross-body tool bag, peers under the bonnet, waves the steam away and rolls up his sleeves. Nobody speaks; mouths closed; ambient garage sounds only. Soft realistic textures, cinematic lighting, expressive character animation.',
      },
    },
  ],
};

export const TOPIC_PACKS: readonly TopicPack[] = [YOUTUBE_CHANNELS_PACK];
