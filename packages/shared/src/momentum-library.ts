/**
 * Momentum's content — what the app offers before anyone has typed anything
 * (docs/momentum.md). Data, not code: every list here is read by the API to
 * seed a person's adventure and by the dashboard to draw it.
 */

export const REGION_IDS = ['MIND', 'KNOWLEDGE', 'STRENGTH', 'CAREER', 'HAPPINESS'] as const;
export type Region = (typeof REGION_IDS)[number];

export interface RegionSpec {
  key: Region;
  name: string;
  short: string;
  blurb: string;
  icon: string;
  /** A theme token; the world scene mixes it with the surfaces. */
  tone: string;
  /** What appears in the scene at each stage, 0 (bare) to 5 (flourishing). */
  stages: readonly [string, string, string, string, string, string];
}

export const REGIONS: Record<Region, RegionSpec> = {
  MIND: {
    key: 'MIND',
    name: 'Mind Valley',
    short: 'Mind',
    blurb: 'Meditation, focus, calm and emotional strength.',
    icon: 'flower-2',
    tone: 'category-ai',
    stages: ['A quiet, empty valley', 'A first lotus pond', 'A stone path and lanterns', 'A peaceful garden', 'A meditation pavilion', 'A valley in full bloom'],
  },
  KNOWLEDGE: {
    key: 'KNOWLEDGE',
    name: 'Knowledge Kingdom',
    short: 'Knowledge',
    blurb: 'English, programming, reading, science and new skills.',
    icon: 'book-open',
    tone: 'category-network',
    stages: ['An open plain', 'A reading tent', 'A small library', 'A school tower', 'An observatory', 'A great kingdom of learning'],
  },
  STRENGTH: {
    key: 'STRENGTH',
    name: 'Strength Mountains',
    short: 'Body',
    blurb: 'Exercise, walking, mobility and energy.',
    icon: 'mountain',
    tone: 'state-completed',
    stages: ['Bare foothills', 'A first trail', 'A training ground', 'A mountain hut', 'A summit path', 'Peaks with a flag on top'],
  },
  CAREER: {
    key: 'CAREER',
    name: 'Career City',
    short: 'Career',
    blurb: 'Technical growth, portfolio, interviews — the remote-job mission.',
    icon: 'building-2',
    tone: 'signal',
    stages: ['An empty lot', 'A small workshop', 'A studio office', 'A street of towers', 'A tech district', 'A skyline that is yours'],
  },
  HAPPINESS: {
    key: 'HAPPINESS',
    name: 'Happiness Island',
    short: 'Happiness',
    blurb: 'Hobbies, people, creativity, adventure and rest.',
    icon: 'palmtree',
    tone: 'state-cancelled',
    stages: ['A small sandbank', 'A palm and a hammock', 'A beach café', 'An art studio', 'A harbour and a lighthouse', 'An island full of life'],
  },
};

export interface QuestOption {
  text: string;
  minutes: number;
}
export interface CommitmentSeed {
  region: Region;
  name: string;
  icon: string;
  easy: QuestOption;
  normal: QuestOption;
  challenge: QuestOption;
  days: number[];
  slot: 'main' | 'side';
}

const WEEKDAYS = [1, 2, 3, 4, 5];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The starting routine: a few commitments, never twenty (spec §15). */
export const STARTING_ROUTINE: readonly CommitmentSeed[] = [
  {
    region: 'CAREER',
    name: 'Technical learning',
    icon: 'laptop',
    easy: { text: 'Read or watch for 10 minutes', minutes: 10 },
    normal: { text: 'One 25-minute focused learning session', minutes: 25 },
    challenge: { text: 'Two sessions and build something small', minutes: 55 },
    days: WEEKDAYS,
    slot: 'main',
  },
  {
    region: 'MIND',
    name: 'Meditation',
    icon: 'flower-2',
    easy: { text: 'Breathe slowly for 1 minute', minutes: 1 },
    normal: { text: 'Meditate for 3 minutes', minutes: 3 },
    challenge: { text: 'Meditate for 7 minutes', minutes: 7 },
    days: EVERY_DAY,
    slot: 'side',
  },
  {
    region: 'KNOWLEDGE',
    name: 'English speaking',
    icon: 'message-circle',
    easy: { text: 'Speak English for 2 minutes', minutes: 2 },
    normal: { text: 'Speak English for 10 minutes', minutes: 10 },
    challenge: { text: 'Speak English for 20 minutes', minutes: 20 },
    days: EVERY_DAY,
    slot: 'side',
  },
  {
    region: 'STRENGTH',
    name: 'Movement',
    icon: 'footprints',
    easy: { text: 'Walk or stretch for 5 minutes', minutes: 5 },
    normal: { text: 'Move for 10 minutes', minutes: 10 },
    challenge: { text: 'A 25-minute workout', minutes: 25 },
    days: EVERY_DAY,
    slot: 'side',
  },
  {
    region: 'HAPPINESS',
    name: 'Something you enjoy',
    icon: 'sun',
    easy: { text: 'Fifteen minutes of something fun', minutes: 15 },
    normal: { text: 'An enjoyable activity for 30 minutes', minutes: 30 },
    challenge: { text: 'A proper little adventure', minutes: 90 },
    days: [6],
    slot: 'side',
  },
];

/** Extra commitments a person can add later — one tap each. */
export const COMMITMENT_IDEAS: readonly CommitmentSeed[] = [
  {
    region: 'KNOWLEDGE',
    name: 'Reading',
    icon: 'book-open',
    easy: { text: 'Read two pages', minutes: 3 },
    normal: { text: 'Read for 15 minutes', minutes: 15 },
    challenge: { text: 'Read a full chapter', minutes: 40 },
    days: EVERY_DAY,
    slot: 'side',
  },
  {
    region: 'CAREER',
    name: 'Portfolio project',
    icon: 'hammer',
    easy: { text: 'Fix one small thing', minutes: 10 },
    normal: { text: 'Build for 45 minutes', minutes: 45 },
    challenge: { text: 'Ship a feature end to end', minutes: 120 },
    days: [2, 4, 6],
    slot: 'side',
  },
  {
    region: 'STRENGTH',
    name: 'Strength training',
    icon: 'dumbbell',
    easy: { text: 'Ten push-ups and ten squats', minutes: 3 },
    normal: { text: 'A 20-minute bodyweight circuit', minutes: 20 },
    challenge: { text: 'A 45-minute strength session', minutes: 45 },
    days: [1, 3, 5],
    slot: 'side',
  },
  {
    region: 'MIND',
    name: 'Journaling',
    icon: 'notebook-pen',
    easy: { text: 'Write one sentence about today', minutes: 1 },
    normal: { text: 'Journal for 5 minutes', minutes: 5 },
    challenge: { text: 'Write a full page', minutes: 15 },
    days: EVERY_DAY,
    slot: 'side',
  },
  {
    region: 'CAREER',
    name: 'Interview practice',
    icon: 'mic',
    easy: { text: 'Answer one interview question aloud', minutes: 3 },
    normal: { text: 'Solve one coding problem', minutes: 30 },
    challenge: { text: 'A full mock interview', minutes: 60 },
    days: [2, 5],
    slot: 'side',
  },
  {
    region: 'HAPPINESS',
    name: 'Call someone',
    icon: 'phone',
    easy: { text: 'Send a kind message', minutes: 2 },
    normal: { text: 'Call a friend or family member', minutes: 15 },
    challenge: { text: 'Meet someone in person', minutes: 90 },
    days: [0],
    slot: 'side',
  },
];

export interface BonusAdventure {
  key: string;
  title: string;
  region: Region;
  minutes: number;
  icon: string;
}

/** The optional, enjoyable third kind of quest (spec §4). */
export const BONUS_ADVENTURES: readonly BonusAdventure[] = [
  { key: 'odd-fact', title: 'Learn one unusual fact about space', region: 'KNOWLEDGE', minutes: 5, icon: 'telescope' },
  { key: 'photo', title: 'Photograph something beautiful', region: 'HAPPINESS', minutes: 10, icon: 'camera' },
  { key: 'recipe', title: 'Try a new recipe', region: 'HAPPINESS', minutes: 45, icon: 'chef-hat' },
  { key: 'puzzle', title: 'Solve a puzzle', region: 'KNOWLEDGE', minutes: 10, icon: 'puzzle' },
  { key: 'new-place', title: 'Explore a place you have never been', region: 'HAPPINESS', minutes: 40, icon: 'map' },
  { key: 'sunrise', title: 'Watch the sunrise or the sunset', region: 'MIND', minutes: 15, icon: 'sunrise' },
  { key: 'doodle', title: 'Draw something without judging it', region: 'HAPPINESS', minutes: 10, icon: 'brush' },
  { key: 'history', title: 'Read about one moment in history', region: 'KNOWLEDGE', minutes: 10, icon: 'landmark' },
  { key: 'stairs', title: 'Take the stairs everywhere today', region: 'STRENGTH', minutes: 5, icon: 'footprints' },
  { key: 'thank', title: 'Thank someone properly', region: 'HAPPINESS', minutes: 5, icon: 'heart' },
  { key: 'no-headphones', title: 'Walk without headphones', region: 'MIND', minutes: 15, icon: 'ear' },
  { key: 'song', title: 'Listen to an album start to finish', region: 'HAPPINESS', minutes: 40, icon: 'music' },
  { key: 'teach', title: 'Explain something you learned to someone', region: 'KNOWLEDGE', minutes: 10, icon: 'presentation' },
  { key: 'tidy', title: 'Make one corner of your room lovely', region: 'MIND', minutes: 15, icon: 'sparkles' },
  { key: 'stretch', title: 'Ten minutes of slow stretching', region: 'STRENGTH', minutes: 10, icon: 'person-standing' },
  { key: 'word', title: 'Use a new English word in a sentence today', region: 'KNOWLEDGE', minutes: 3, icon: 'quote' },
  { key: 'stars', title: 'Find one constellation tonight', region: 'HAPPINESS', minutes: 10, icon: 'star' },
  { key: 'mental-math', title: 'Do five sums in your head', region: 'KNOWLEDGE', minutes: 5, icon: 'calculator' },
  { key: 'plant', title: 'Water or repot a plant', region: 'MIND', minutes: 10, icon: 'sprout' },
  { key: 'dance', title: 'Dance to one song', region: 'STRENGTH', minutes: 4, icon: 'music-2' },
];

export interface HappinessActivity {
  key: string;
  title: string;
  category: 'creative' | 'adventure' | 'social' | 'relaxation';
  minutes: number;
  budget: 'free' | 'low' | 'medium';
  energy: 'low' | 'medium' | 'high';
  where: 'home' | 'outside' | 'anywhere';
}

export const HAPPINESS_CATEGORIES = {
  creative: { label: 'Creative', icon: 'palette' },
  adventure: { label: 'Adventure', icon: 'compass' },
  social: { label: 'Social', icon: 'users' },
  relaxation: { label: 'Relaxation', icon: 'coffee' },
} as const;

export const HAPPINESS_ACTIVITIES: readonly HappinessActivity[] = [
  { key: 'draw', title: 'Draw what is in front of you', category: 'creative', minutes: 15, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'photo-walk', title: 'A photo walk: five pictures of one colour', category: 'creative', minutes: 30, budget: 'free', energy: 'medium', where: 'outside' },
  { key: 'play-music', title: 'Learn a few bars of a song', category: 'creative', minutes: 20, budget: 'free', energy: 'low', where: 'home' },
  { key: 'short-story', title: 'Write a hundred-word story', category: 'creative', minutes: 15, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'cook', title: 'Cook something you have never made', category: 'creative', minutes: 60, budget: 'low', energy: 'medium', where: 'home' },
  { key: 'make', title: 'Make something with your hands', category: 'creative', minutes: 45, budget: 'low', energy: 'medium', where: 'home' },
  { key: 'space-fact', title: 'Learn an unusual fact about space', category: 'relaxation', minutes: 5, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'new-route', title: 'Walk a route you have never taken', category: 'adventure', minutes: 30, budget: 'free', energy: 'medium', where: 'outside' },
  { key: 'cafe', title: 'Visit a café you have not tried', category: 'adventure', minutes: 60, budget: 'low', energy: 'low', where: 'outside' },
  { key: 'hike', title: 'Go for a hike', category: 'adventure', minutes: 180, budget: 'free', energy: 'high', where: 'outside' },
  { key: 'museum', title: 'Visit a museum or gallery', category: 'adventure', minutes: 120, budget: 'medium', energy: 'medium', where: 'outside' },
  { key: 'sunrise', title: 'Watch a sunrise', category: 'adventure', minutes: 30, budget: 'free', energy: 'low', where: 'outside' },
  { key: 'market', title: 'Wander a local market', category: 'adventure', minutes: 60, budget: 'low', energy: 'medium', where: 'outside' },
  { key: 'meet-friend', title: 'Meet a friend', category: 'social', minutes: 90, budget: 'low', energy: 'medium', where: 'outside' },
  { key: 'call', title: 'Call someone you miss', category: 'social', minutes: 20, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'family', title: 'Spend an hour with family, phones away', category: 'social', minutes: 60, budget: 'free', energy: 'low', where: 'home' },
  { key: 'learn-together', title: 'Learn something with another person', category: 'social', minutes: 45, budget: 'free', energy: 'medium', where: 'anywhere' },
  { key: 'board-game', title: 'Play a board game', category: 'social', minutes: 60, budget: 'free', energy: 'low', where: 'home' },
  { key: 'read-pleasure', title: 'Read for pleasure', category: 'relaxation', minutes: 30, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'music', title: 'Listen to music, doing nothing else', category: 'relaxation', minutes: 20, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'outside', title: 'Sit outside for a while', category: 'relaxation', minutes: 15, budget: 'free', energy: 'low', where: 'outside' },
  { key: 'favourite-meal', title: 'Enjoy a favourite meal slowly', category: 'relaxation', minutes: 45, budget: 'low', energy: 'low', where: 'anywhere' },
  { key: 'proper-break', title: 'Take a proper break — no screens', category: 'relaxation', minutes: 15, budget: 'free', energy: 'low', where: 'anywhere' },
  { key: 'bath', title: 'A long shower or bath with music', category: 'relaxation', minutes: 30, budget: 'free', energy: 'low', where: 'home' },
  { key: 'stargaze', title: 'Lie down and look at the sky', category: 'relaxation', minutes: 15, budget: 'free', energy: 'low', where: 'outside' },
  { key: 'cycle', title: 'Ride a bicycle somewhere new', category: 'adventure', minutes: 60, budget: 'free', energy: 'high', where: 'outside' },
];

export const MIND_CHALLENGES: readonly { key: string; title: string; detail: string; icon: string }[] = [
  { key: 'sit-quiet', title: 'Sit quietly for five minutes', detail: 'No phone, no music. Just notice what comes up.', icon: 'armchair' },
  { key: 'no-phone-task', title: 'Finish one task without checking your phone', detail: 'Put it in another room until you are done.', icon: 'smartphone' },
  { key: 'walk-silent', title: 'Walk without headphones', detail: 'Listen to the world for ten minutes.', icon: 'ear' },
  { key: 'nature', title: 'Spend time in nature', detail: 'A park counts. A single tree counts.', icon: 'trees' },
  { key: 'hard-first', title: 'Do the difficult task before social media', detail: 'One hard thing first, then anything you like.', icon: 'mountain' },
  { key: 'examine-thought', title: 'Write down a difficult thought and look at it calmly', detail: 'Is it true? Is it helpful? What would you tell a friend?', icon: 'notebook-pen' },
  { key: 'patience', title: 'Practise patience once today', detail: 'In a queue, in traffic, in a conversation — breathe, then respond.', icon: 'hourglass' },
  { key: 'single-task', title: 'Eat one meal with no screen', detail: 'Taste it.', icon: 'utensils' },
];

export const PAUSE_FEELINGS = ['Bored', 'Lonely', 'Stressed', 'Tired', 'Restless', 'Overwhelmed', 'Uncomfortable'] as const;
export type PauseFeeling = (typeof PAUSE_FEELINGS)[number];

/** Step 3 of Pause & Choose: change the environment, suggested by feeling. */
export const PAUSE_ENVIRONMENT: Record<PauseFeeling | 'default', readonly string[]> = {
  Bored: ['Leave the current room', 'Start a short activity', 'Step outside for two minutes'],
  Lonely: ['Move to a public area', 'Message someone you like', 'Go for a walk where people are'],
  Stressed: ['Drink a glass of water', 'Take a walk', 'Put the phone away for ten minutes'],
  Tired: ['Drink water', 'Wash your face', 'Lie down for ten minutes, phone in another room'],
  Restless: ['Take a walk', 'Leave the current room', 'Do ten squats'],
  Overwhelmed: ['Put the phone away', 'Write down the one next step', 'Step outside'],
  Uncomfortable: ['Move to a public area', 'Leave the current room', 'Take a walk'],
  default: ['Leave the current room', 'Take a walk', 'Put the phone away', 'Drink water'],
};

/** Step 4: ride the wave — observe the feeling without acting on it. */
export const RIDE_THE_WAVE: readonly string[] = [
  'Notice where you feel it in your body. Chest, stomach, hands?',
  'Give it a size and a shape. Is it heavy, buzzing, tight?',
  'Breathe into that place. You do not have to change it.',
  'Watch it like a wave: it rises, it peaks, and it passes.',
  'It is a feeling, not an instruction. You get to choose what comes next.',
];

/** Step 5: something else to do, by how long you have. */
export const PAUSE_ALTERNATIVES: Record<3 | 5 | 10, readonly string[]> = {
  3: ['Stretch your shoulders and neck', 'Drink a glass of water slowly', 'Write down three things you can see'],
  5: ['Walk around the block', 'Tidy one small surface', 'Listen to one song with your eyes closed'],
  10: ['Start the smallest piece of your main quest', 'Call or message a friend', 'A short guided meditation'],
};

export const PAUSE_RETURN_MESSAGE = 'You are here. You have another opportunity to choose what matters to you.';

export const FOCUS_SHIELD_PRESETS: readonly { kind: string; name: string; start: string; end: string; days: number[]; steps: string[] }[] = [
  { kind: 'morning', name: 'Distraction-free morning', start: '06:00', end: '09:00', days: [1, 2, 3, 4, 5], steps: ['Phone stays on airplane mode until 9', 'No social media before the main quest'] },
  { kind: 'evening', name: 'Phone-free evening', start: '21:00', end: '23:00', days: [0, 1, 2, 3, 4, 5, 6], steps: ['Phone charges outside the bedroom', 'Read or talk instead'] },
  { kind: 'quiet', name: 'Quiet hours', start: '14:00', end: '16:00', days: [1, 2, 3, 4, 5], steps: ['Notifications off', 'One task, one window'] },
  { kind: 'environment', name: 'Focus environment', start: '10:00', end: '12:00', days: [1, 2, 3, 4, 5], steps: ['Clear desk', 'Water nearby', 'Headphones with no lyrics'] },
  { kind: 'limits', name: 'App usage limits', start: '00:00', end: '23:59', days: [0, 1, 2, 3, 4, 5, 6], steps: ['Set a daily limit in Digital Wellbeing for the apps that pull you in'] },
  { kind: 'bedtime', name: 'Bedtime device routine', start: '22:30', end: '06:30', days: [0, 1, 2, 3, 4, 5, 6], steps: ['Bedtime mode on', 'Greyscale screen', 'Alarm clock, not the phone'] },
];

export interface MeditationSpec {
  key: string;
  title: string;
  blurb: string;
  minutes: number;
  /** Lines the guide shows (and speaks, when a voice is on) through the session. */
  script: readonly string[];
  /** Inhale, hold, exhale, hold — seconds, for the breathing circle. */
  breath: readonly [number, number, number, number];
}

export const MEDITATIONS: readonly MeditationSpec[] = [
  {
    key: 'morning',
    title: 'Morning mindfulness',
    blurb: 'Arrive in the day before it starts asking things of you.',
    minutes: 5,
    breath: [4, 1, 6, 1],
    script: ['Sit comfortably and let your eyes soften.', 'Feel the weight of your body.', 'Notice the breath without changing it.', 'Ask: what matters most today?', 'Let the answer come, then return to the breath.'],
  },
  {
    key: 'breathing',
    title: 'Breathing meditation',
    blurb: 'Follow the circle. In as it grows, out as it shrinks.',
    minutes: 3,
    breath: [4, 4, 4, 4],
    script: ['Breathe in as the circle grows.', 'Hold, gently.', 'Breathe out as it shrinks.', 'If your mind wanders, that is fine. Come back.'],
  },
  {
    key: 'focus',
    title: 'Focus meditation',
    blurb: 'Train attention by returning to one point, again and again.',
    minutes: 7,
    breath: [4, 0, 6, 0],
    script: ['Choose one point — the breath at your nostrils.', 'Rest attention there.', 'When it drifts, notice where it went.', 'Return, kindly. Each return is one repetition.'],
  },
  {
    key: 'body',
    title: 'Body awareness',
    blurb: 'A slow scan from feet to head.',
    minutes: 10,
    breath: [4, 1, 6, 1],
    script: ['Bring attention to your feet.', 'Move slowly up through the legs.', 'The belly, the chest, the shoulders.', 'The arms and hands.', 'The neck, the face, the top of the head.', 'Feel the whole body breathing.'],
  },
  {
    key: 'kindness',
    title: 'Loving-kindness',
    blurb: 'Wish yourself and others well.',
    minutes: 7,
    breath: [4, 1, 6, 1],
    script: ['May I be well. May I be at ease.', 'Picture someone you love. May you be well.', 'Picture someone neutral. May you be well.', 'Picture everyone. May all beings be at ease.'],
  },
  {
    key: 'gratitude',
    title: 'Gratitude',
    blurb: 'Three small good things, felt rather than listed.',
    minutes: 5,
    breath: [4, 1, 5, 1],
    script: ['Bring to mind one good thing from today.', 'Feel it again, not just remember it.', 'A second good thing.', 'A third, however small.'],
  },
  {
    key: 'evening',
    title: 'Evening relaxation',
    blurb: 'Set the day down.',
    minutes: 8,
    breath: [4, 2, 7, 1],
    script: ['Let the shoulders drop.', 'Name one thing you are proud of today.', 'Let the rest of the day go — it is done.', 'Long, slow breaths out.'],
  },
  {
    key: 'sleep',
    title: 'Sleep preparation',
    blurb: 'Slow breathing for the last minutes before sleep.',
    minutes: 10,
    breath: [4, 7, 8, 0],
    script: ['Lie down, arms by your side.', 'In for four, hold for seven, out for eight.', 'Let each breath out be heavier.', 'Nothing to do now. Rest.'],
  },
  {
    key: 'reset',
    title: 'One-minute reset',
    blurb: 'For when the day is too loud.',
    minutes: 1,
    breath: [4, 4, 4, 4],
    script: ['Stop.', 'Three slow breaths.', 'Feel your feet on the floor.', 'Choose your next action.'],
  },
];

export interface KnowledgeChallenge {
  key: string;
  kind: 'javascript' | 'english' | 'science' | 'logic' | 'reading' | 'history' | 'math';
  prompt: string;
  choices?: readonly string[];
  answer: string;
  explanation: string;
}

/** One a day, in rotation (`dailyChallenge`). Answers are checked loosely. */
export const KNOWLEDGE_CHALLENGES: readonly KnowledgeChallenge[] = [
  { key: 'js-typeof-null', kind: 'javascript', prompt: 'What does `typeof null` return in JavaScript?', choices: ['"null"', '"object"', '"undefined"', '"number"'], answer: '"object"', explanation: 'A historical bug kept for compatibility: null is reported as "object".' },
  { key: 'en-affect', kind: 'english', prompt: 'Which is correct? "The weather will ___ our plans."', choices: ['affect', 'effect'], answer: 'affect', explanation: '"Affect" is usually the verb; "effect" is usually the noun.' },
  { key: 'sci-sky', kind: 'science', prompt: 'Why is the sky blue?', choices: ['It reflects the ocean', 'Air scatters short (blue) wavelengths more', 'Ozone is blue', 'The sun is blue'], answer: 'Air scatters short (blue) wavelengths more', explanation: 'Rayleigh scattering is stronger for shorter wavelengths.' },
  { key: 'logic-bat', kind: 'logic', prompt: 'A bat and a ball cost 110 in total. The bat costs 100 more than the ball. How much is the ball?', answer: '5', explanation: 'Ball = x, bat = x + 100, so 2x + 100 = 110 and x = 5.' },
  { key: 'js-array-eq', kind: 'javascript', prompt: 'What is `[1,2] === [1,2]`?', choices: ['true', 'false'], answer: 'false', explanation: 'Arrays are compared by reference, and these are two different objects.' },
  { key: 'math-15pct', kind: 'math', prompt: 'What is 15% of 240, in your head?', answer: '36', explanation: '10% is 24, 5% is 12, so 36.' },
  { key: 'hist-printing', kind: 'history', prompt: 'Roughly when did Gutenberg build his printing press?', choices: ['1050', '1450', '1750', '1850'], answer: '1450', explanation: 'Around 1440–1450 in Mainz.' },
  { key: 'en-fewer', kind: 'english', prompt: '"___ people came than expected."', choices: ['Fewer', 'Less'], answer: 'Fewer', explanation: '"Fewer" for things you can count, "less" for amounts.' },
  { key: 'js-closure', kind: 'javascript', prompt: 'In one sentence: what is a closure?', answer: 'A function that remembers the variables of the scope it was created in', explanation: 'A closure keeps access to its outer scope even after that scope has returned.' },
  { key: 'sci-photosynthesis', kind: 'science', prompt: 'Which gas do plants take in for photosynthesis?', choices: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], answer: 'Carbon dioxide', explanation: 'They take in CO₂ and release oxygen.' },
  { key: 'logic-sheep', kind: 'logic', prompt: 'A farmer has 17 sheep. All but 9 run away. How many are left?', answer: '9', explanation: '"All but 9" means 9 stay.' },
  { key: 'math-square', kind: 'math', prompt: 'What is 25 × 24?', answer: '600', explanation: '25 × 4 = 100, so 25 × 24 = 600.' },
  { key: 'ts-unknown', kind: 'javascript', prompt: 'In TypeScript, what is the safer alternative to `any` for a value you have not checked yet?', choices: ['never', 'unknown', 'object', 'void'], answer: 'unknown', explanation: '`unknown` forces you to narrow the type before using it.' },
  { key: 'en-idiom', kind: 'english', prompt: 'What does "to break the ice" mean?', choices: ['To ruin a plan', 'To start a conversation in an awkward situation', 'To be very cold', 'To win quickly'], answer: 'To start a conversation in an awkward situation', explanation: 'It means easing the first moments of meeting.' },
  { key: 'read-passage', kind: 'reading', prompt: '"Habits are the compound interest of self-improvement." What is the main idea?', choices: ['Habits are expensive', 'Small repeated actions add up over time', 'Banks build habits', 'Improvement is fast'], answer: 'Small repeated actions add up over time', explanation: 'Like interest, small gains compound.' },
  { key: 'sci-light', kind: 'science', prompt: 'About how long does sunlight take to reach Earth?', choices: ['8 seconds', '8 minutes', '8 hours', '8 days'], answer: '8 minutes', explanation: 'About 8 minutes 20 seconds.' },
  { key: 'js-event-loop', kind: 'javascript', prompt: 'Which runs first: a resolved Promise callback or a setTimeout(…, 0) callback?', choices: ['Promise callback', 'setTimeout callback'], answer: 'Promise callback', explanation: 'Microtasks (promises) run before the next macrotask (timers).' },
  { key: 'logic-race', kind: 'logic', prompt: 'You overtake the person in second place in a race. What place are you in?', answer: 'second', explanation: 'You take their place: second.' },
  { key: 'hist-moon', kind: 'history', prompt: 'In what year did humans first land on the Moon?', answer: '1969', explanation: 'Apollo 11, July 1969.' },
  { key: 'math-percent', kind: 'math', prompt: 'A price goes up 50%, then down 50%. Compared with the start it is…', choices: ['the same', '25% lower', '25% higher'], answer: '25% lower', explanation: '1.5 × 0.5 = 0.75.' },
  { key: 'db-index', kind: 'javascript', prompt: 'What does a database index mainly speed up?', choices: ['Writes', 'Reads that filter or sort', 'Backups', 'Deletes only'], answer: 'Reads that filter or sort', explanation: 'An index lets the database find rows without scanning the table; writes get a little slower.' },
  { key: 'en-since', kind: 'english', prompt: '"I have lived here ___ 2020."', choices: ['for', 'since', 'from'], answer: 'since', explanation: '"Since" with a point in time; "for" with a duration.' },
  { key: 'sci-water', kind: 'science', prompt: 'At sea level, water boils at…', choices: ['90 °C', '100 °C', '110 °C'], answer: '100 °C', explanation: 'Lower at altitude, because air pressure is lower.' },
  { key: 'http-404', kind: 'javascript', prompt: 'What does an HTTP 401 mean, compared with 403?', choices: ['401: not signed in; 403: signed in but not allowed', '401: not found; 403: server error'], answer: '401: not signed in; 403: signed in but not allowed', explanation: '401 is about authentication, 403 about authorisation.' },
];

export const ENGLISH_ACTIVITIES = {
  speaking: { title: 'Daily speaking challenge', icon: 'mic', prompts: ['Talk about your favourite place for two minutes.', 'Describe how you learned something difficult.', 'What would you do with a free week?', 'Explain your job — or the job you want — to a child.', 'Tell a story about a mistake that taught you something.', 'What does a perfect weekend look like?', 'Argue for and against working remotely.'] },
  explainDay: { title: 'Explain your day', icon: 'calendar-days', prompts: ['Tell the story of your day from morning until now.', 'What was the best moment of today, and why?', 'What surprised you today?'] },
  describePhoto: { title: 'Describe a photograph', icon: 'image', prompts: ['Choose any photo in your gallery and describe it in detail: what, who, where, the mood.', 'Describe the view from your window as if to someone who cannot see it.'] },
  conversation: { title: 'Simulated conversation', icon: 'messages-square', prompts: ['Order food at a restaurant and ask about one dish.', 'Introduce yourself at a meetup for developers.', 'Ask a colleague for help with a bug, politely.', 'Make small talk with a recruiter before an interview.'] },
  interview: { title: 'Interview practice', icon: 'briefcase', prompts: ['Tell me about yourself.', 'Describe a project you are proud of.', 'Tell me about a time you disagreed with a teammate.', 'Why do you want to work remotely?', 'How do you keep learning?', 'Walk me through how you would debug a slow page.'] },
  pronunciation: { title: 'Pronunciation challenge', icon: 'audio-lines', prompts: ['Thoroughly, through, though, thought, tough.', 'Specifically, particularly, statistically.', 'World, word, worth, work.', 'Architecture, asynchronous, authentication.', 'Three free throws.'] },
  listenRepeat: { title: 'Listen and repeat', icon: 'repeat', prompts: ['I would love to hear more about the team.', 'Could you walk me through the requirements?', 'That is a great question — let me think for a moment.', 'In my last project, I was responsible for the backend.'] },
} as const;
export type EnglishActivity = keyof typeof ENGLISH_ACTIVITIES;

export const STARTER_VOCABULARY: readonly { front: string; back: string; example: string }[] = [
  { front: 'concise', back: 'brief but complete', example: 'Keep your answer concise.' },
  { front: 'trade-off', back: 'a balance between two things you cannot have together', example: 'Caching is a trade-off between speed and freshness.' },
  { front: 'leverage', back: 'to use something to maximum advantage', example: 'We can leverage the existing API.' },
  { front: 'meticulous', back: 'very careful about detail', example: 'She is meticulous about testing.' },
  { front: 'ambiguous', back: 'open to more than one meaning', example: 'The requirement was ambiguous, so I asked.' },
  { front: 'resilient', back: 'able to recover quickly', example: 'A resilient system survives a failed node.' },
  { front: 'articulate', back: 'able to express ideas clearly', example: 'Be articulate about your decisions in an interview.' },
  { front: 'bottleneck', back: 'the part that slows the whole', example: 'The database was the bottleneck.' },
];

export interface SkillNodeSeed {
  key: string;
  name: string;
  parentKey: string | null;
  description: string;
  project: string;
}

export const SKILL_TREES: Record<string, { name: string; icon: string; region: Region; nodes: readonly SkillNodeSeed[] }> = {
  programming: {
    name: 'Programming',
    icon: 'code',
    region: 'CAREER',
    nodes: [
      { key: 'javascript', name: 'JavaScript', parentKey: null, description: 'Types, closures, async, the event loop, modules.', project: 'A to-do app with localStorage' },
      { key: 'typescript', name: 'TypeScript', parentKey: 'javascript', description: 'Types, generics, narrowing, utility types.', project: 'Convert the to-do app to strict TypeScript' },
      { key: 'react', name: 'React', parentKey: 'typescript', description: 'Components, state, effects, data fetching.', project: 'A dashboard with charts' },
      { key: 'nextjs', name: 'Next.js', parentKey: 'react', description: 'Routing, server components, caching, deployment.', project: 'A personal site with a blog' },
      { key: 'node', name: 'Node.js', parentKey: 'nextjs', description: 'HTTP, streams, NestJS or Express, testing.', project: 'A REST API with auth' },
      { key: 'databases', name: 'Databases', parentKey: 'node', description: 'SQL, indexes, transactions, Prisma, Redis.', project: 'Model and migrate a real schema' },
      { key: 'system-design', name: 'System Design', parentKey: 'databases', description: 'Scaling, queues, caching, consistency, trade-offs.', project: 'Design a URL shortener end to end' },
      { key: 'ai-engineering', name: 'AI Engineering', parentKey: 'system-design', description: 'LLM APIs, RAG, agents, evaluation.', project: 'A RAG assistant over your own notes' },
    ],
  },
  english: {
    name: 'English',
    icon: 'languages',
    region: 'KNOWLEDGE',
    nodes: [
      { key: 'foundations', name: 'Foundations', parentKey: null, description: 'Everyday vocabulary and clear sentences.', project: 'Describe your day in five sentences' },
      { key: 'conversation', name: 'Conversation', parentKey: 'foundations', description: 'Small talk, questions, listening.', project: 'A ten-minute conversation' },
      { key: 'fluency', name: 'Fluency', parentKey: 'conversation', description: 'Speaking without translating in your head.', project: 'Speak for five minutes without stopping' },
      { key: 'professional', name: 'Professional English', parentKey: 'fluency', description: 'Meetings, emails, explaining technical work.', project: 'Explain a project you built, recorded' },
      { key: 'interview', name: 'Interview Ready', parentKey: 'professional', description: 'Stories, structure (STAR), confidence.', project: 'A full mock interview in English' },
    ],
  },
};

export interface CampaignMilestone {
  key: string;
  title: string;
  blurb: string;
  icon: string;
  missions: readonly string[];
}

/** BUILD YOUR FUTURE — REMOTE DEVELOPER 2027 (spec §8). */
export const CAREER_CAMPAIGN: readonly CampaignMilestone[] = [
  { key: 'fundamentals', title: 'Strengthen technical fundamentals', blurb: 'Data structures, algorithms, the web platform.', icon: 'blocks', missions: ['Review arrays, maps, sets and complexity', 'Solve 20 easy problems', 'Explain the event loop in your own words'] },
  { key: 'frontend', title: 'TypeScript and frontend architecture', blurb: 'Strict types, component design, state.', icon: 'layout-template', missions: ['Turn on strict mode in a project and fix every error', 'Build a reusable component library', 'Learn React Query or an equivalent'] },
  { key: 'backend', title: 'Backend engineering', blurb: 'APIs, auth, testing, background work.', icon: 'server', missions: ['Build a REST API with auth', 'Write integration tests', 'Add a background job queue'] },
  { key: 'databases', title: 'Databases and system design', blurb: 'Modelling, indexing, scaling.', icon: 'database', missions: ['Design a schema for a real app', 'Explain indexes and transactions', 'Do one system-design exercise a week for a month'] },
  { key: 'ai', title: 'AI engineering', blurb: 'LLM APIs, retrieval, agents.', icon: 'brain-circuit', missions: ['Call an LLM API from your own code', 'Build a small RAG project', 'Write an evaluation for it'] },
  { key: 'portfolio', title: 'Impressive portfolio projects', blurb: 'Two or three projects worth talking about.', icon: 'folder-git-2', missions: ['Ship portfolio project one', 'Ship portfolio project two', 'Write a case study for each'] },
  { key: 'english', title: 'English communication', blurb: 'Speak about your work with confidence.', icon: 'message-circle', missions: ['Record yourself explaining a project', 'Ten mock conversations', 'Present a technical topic for ten minutes'] },
  { key: 'interview-prep', title: 'Prepare for interviews', blurb: 'Stories, coding rounds, design rounds.', icon: 'clipboard-check', missions: ['Write five STAR stories', 'Twenty medium coding problems', 'Two mock system-design interviews'] },
  { key: 'applying', title: 'Start applying', blurb: 'CV, profiles, a steady pipeline.', icon: 'send', missions: ['Polish your CV and LinkedIn', 'Write a cover-letter template', 'Apply to ten roles you would love'] },
  { key: 'interviews', title: 'Pass interviews', blurb: 'Learn from every round.', icon: 'handshake', missions: ['Reach a technical round', 'Reach a final round', 'Write down feedback after every interview'] },
  { key: 'offer', title: 'Receive and accept a remote offer', blurb: 'The finish line of the year.', icon: 'trophy', missions: ['Receive an offer', 'Negotiate thoughtfully', 'Accept and celebrate'] },
];

export const JOB_APPLICATION_STATUSES = [
  { key: 'RESEARCHING', label: 'Researching', tone: 'state-pending' },
  { key: 'READY', label: 'Ready to apply', tone: 'state-queued' },
  { key: 'APPLIED', label: 'Applied', tone: 'category-network' },
  { key: 'RECRUITER', label: 'Recruiter contacted', tone: 'state-running' },
  { key: 'SCHEDULED', label: 'Interview scheduled', tone: 'state-waiting' },
  { key: 'TECHNICAL', label: 'Technical interview', tone: 'category-ai' },
  { key: 'FINAL', label: 'Final interview', tone: 'signal' },
  { key: 'OFFER', label: 'Offer', tone: 'state-completed' },
  { key: 'REJECTED', label: 'Rejected', tone: 'state-failed' },
  { key: 'ARCHIVED', label: 'Archived', tone: 'text-faint' },
] as const;
export type JobApplicationStatus = (typeof JOB_APPLICATION_STATUSES)[number]['key'];

export interface MonthChapter {
  title: string;
  focus: string;
  theme: string;
  boss: string;
}

/** Month number (1–12) → its chapter; the campaign year runs Nov 2026 to Oct 2027. */
export const MONTH_CHAPTERS: Record<number, MonthChapter> = {
  11: { title: 'The New Beginning', focus: 'Build a foundation.', theme: 'dawn', boss: 'Finish a small app from start to finish' },
  12: { title: 'The Consistency Challenge', focus: 'Develop sustainable routines.', theme: 'frost', boss: 'Keep your easy versions going for the whole month' },
  1: { title: 'The Stronger Self', focus: 'Physical and mental strength.', theme: 'forest', boss: 'A 30-minute workout and a 15-minute meditation, same day' },
  2: { title: 'The Knowledge Quest', focus: 'Learning and communication.', theme: 'aurora', boss: 'Explain a complex technical subject in English' },
  3: { title: 'The Career Builder', focus: 'Technical milestones.', theme: 'city', boss: 'Build a complete full-stack application' },
  4: { title: 'The Confidence Journey', focus: 'Speaking and interview readiness.', theme: 'sunrise', boss: 'Pass a simulated technical interview' },
  5: { title: "The Builder's Season", focus: 'Portfolio projects.', theme: 'meadow', boss: 'A full-stack project demonstration' },
  6: { title: 'The Deep Work Summer', focus: 'Databases and system design.', theme: 'ocean', boss: 'A mock system-design interview' },
  7: { title: 'The Explorer', focus: 'AI engineering and adventure.', theme: 'jungle', boss: 'Ship an AI feature people can use' },
  8: { title: 'The Launch', focus: 'Start applying.', theme: 'dusk', boss: 'Twenty quality applications' },
  9: { title: 'The Interview Arena', focus: 'Pass interviews.', theme: 'ember', boss: 'Reach a final round' },
  10: { title: 'The Arrival', focus: 'Offers, and looking back on the year.', theme: 'gold', boss: 'Write the story of your year' },
};

export const CALENDAR_THEMES: Record<string, { name: string; from: string; to: string }> = {
  dawn: { name: 'Dawn', from: 'state-cancelled', to: 'category-ai' },
  frost: { name: 'Frost', from: 'category-network', to: 'state-queued' },
  forest: { name: 'Forest', from: 'state-completed', to: 'category-generation' },
  aurora: { name: 'Aurora', from: 'category-ai', to: 'state-completed' },
  city: { name: 'City', from: 'signal', to: 'category-network' },
  sunrise: { name: 'Sunrise', from: 'state-failed', to: 'state-cancelled' },
  meadow: { name: 'Meadow', from: 'state-completed', to: 'state-cancelled' },
  ocean: { name: 'Ocean', from: 'category-network', to: 'signal' },
  jungle: { name: 'Jungle', from: 'category-generation', to: 'state-completed' },
  dusk: { name: 'Dusk', from: 'category-ai', to: 'state-failed' },
  ember: { name: 'Ember', from: 'state-failed', to: 'state-cancelled' },
  gold: { name: 'Gold', from: 'state-cancelled', to: 'signal' },
};

/** Icons per task word, for calendar cells and quests without their own. */
export const TASK_ICONS: Record<string, string> = {
  meditation: 'flower-2',
  english: 'message-circle',
  exercise: 'dumbbell',
  coding: 'laptop',
  reading: 'book-open',
  walking: 'footprints',
  creativity: 'brush',
};
