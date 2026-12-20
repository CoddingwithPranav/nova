import { z } from 'zod';
import { REGION_IDS, type Region } from './momentum-library.js';

/**
 * Quick Reset AI (docs/momentum.md, Quick Reset). One tap → the existing Guide
 * understands the situation → one recommended activity → start immediately.
 *
 * Research behind the shape: just-in-time interventions help when they fit
 * the moment, and fail when they ask effort at the moment a person has least
 * of it. So nothing here requires typing, a feeling is optional, and the
 * answer is one activity, never a menu. It is a practical activity guide, not
 * a therapist: no diagnosis, no labels, and serious distress is pointed at
 * people who can help.
 */

export const RESET_FEELINGS = [
  { key: 'bored', label: "I'm bored" },
  { key: 'restless', label: 'I feel restless' },
  { key: 'lonely', label: 'I feel lonely' },
  { key: 'stressed', label: "I'm stressed" },
  { key: 'avoiding', label: "I'm avoiding something" },
  { key: 'tired', label: "I'm tired" },
  { key: 'surprise', label: 'Surprise me' },
] as const;
export type ResetFeeling = (typeof RESET_FEELINGS)[number]['key'];
export const RESET_FEELING_KEYS = RESET_FEELINGS.map((feeling) => feeling.key) as [ResetFeeling, ...ResetFeeling[]];

export const RESET_CATEGORIES = {
  learn: { label: 'Learn Something', icon: 'graduation-cap', region: 'KNOWLEDGE' as Region },
  mind: { label: 'Reset Your Mind', icon: 'flower-2', region: 'MIND' as Region },
  move: { label: 'Move Your Body', icon: 'footprints', region: 'STRENGTH' as Region },
  discover: { label: 'Discover Something Fun', icon: 'compass', region: 'HAPPINESS' as Region },
  start: { label: 'Start Something Important', icon: 'rocket', region: 'CAREER' as Region },
} as const;
export type ResetCategory = keyof typeof RESET_CATEGORIES;
export const RESET_CATEGORY_KEYS = Object.keys(RESET_CATEGORIES) as [ResetCategory, ...ResetCategory[]];

export const RESET_MINUTES = [2, 5, 10] as const;

/**
 * Rescue plans (spec §9): the default first move for each feeling. The AI
 * fills in the specifics; a person can rewrite and favourite their own.
 */
export const DEFAULT_RESCUE_PLANS: Record<Exclude<ResetFeeling, 'surprise'>, { plan: string; categories: ResetCategory[] }> = {
  bored: { plan: 'A five-minute discovery lesson or a creative activity.', categories: ['learn', 'discover'] },
  restless: { plan: 'A short walk, then a minute of breathing.', categories: ['move', 'mind'] },
  lonely: { plan: 'Reach out to a friend, or go where people are.', categories: ['discover'] },
  stressed: { plan: 'A short mindfulness exercise.', categories: ['mind'] },
  avoiding: { plan: 'Break the task into a two-minute starting action.', categories: ['start'] },
  tired: { plan: 'Rest, or something gentle — not more productivity.', categories: ['mind', 'move'] },
};

/** Discovery tracks (spec §5): topics the AI introduces progressively, never all at once. */
export const DISCOVERY_TRACKS = {
  engineering: {
    label: 'Programming and engineering',
    topics: [
      'Advanced JavaScript',
      'TypeScript',
      'React and Next.js',
      'Node.js and backend engineering',
      'PostgreSQL and database design',
      'API architecture',
      'Security',
      'Testing',
      'Docker and deployment',
      'System design',
      'Artificial intelligence',
      'RAG and AI agents',
      'Software architecture',
    ],
  },
  english: {
    label: 'English and communication',
    topics: ['Spoken English', 'Pronunciation', 'Vocabulary', 'Listening comprehension', 'Everyday conversations', 'Explaining technical concepts', 'Public speaking', 'Interview communication'],
  },
  thinking: {
    label: 'General intelligence',
    topics: ['Logical reasoning', 'Critical thinking', 'Mathematics', 'Probability and statistics', 'Science', 'Human psychology', 'History', 'Economics', 'Problem-solving', 'Decision-making'],
  },
  life: {
    label: 'Practical life skills',
    topics: ['Financial literacy', 'Time management', 'Communication', 'Cooking', 'Creativity', 'Healthy routines', 'Relationships', 'Emotional awareness'],
  },
} as const;
export type DiscoveryTrack = keyof typeof DISCOVERY_TRACKS;

// ─── The activity the AI prepares ────────────────────────────────────────────

/** Only http(s) links are ever rendered: a lesson's source comes from the AI, and `javascript:` in an href is script. */
export function isSafeLink(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const questionSchema = z.object({
  question: z.string().min(1).max(400),
  choices: z.array(z.string().max(200)).max(5).optional(),
  answer: z.string().min(1).max(400),
});

export const resetActivitySchema = z.object({
  category: z.enum(RESET_CATEGORY_KEYS),
  title: z.string().trim().min(3).max(140),
  /** One sentence: why this, now. */
  why: z.string().trim().min(3).max(300),
  minutes: z.number().int().min(1).max(30),
  /** Step-by-step instructions — never a generic pep talk. */
  steps: z.array(z.string().trim().min(2).max(400)).min(1).max(8),
  /** A slug for a learned topic, so tracks do not repeat. */
  topic: z.string().max(80).optional(),
  /** Learn-with-me lessons only. */
  lesson: z
    .object({
      explanation: z.string().max(2000),
      example: z.string().max(2000),
      questions: z.array(questionSchema).max(3),
      challenge: z.string().max(600),
      source: z.object({ title: z.string().max(200), url: z.string().max(500).refine(isSafeLink, 'An http(s) link') }).optional(),
    })
    .optional(),
  /** Seconds for an optional timer; defaults to the minutes. */
  timerSeconds: z.number().int().min(30).max(1800).optional(),
  alternative: z.object({ title: z.string().max(140), minutes: z.number().int().min(1).max(30), category: z.enum(RESET_CATEGORY_KEYS) }).optional(),
});
export type ResetActivity = z.infer<typeof resetActivitySchema>;

export const resetRequestSchema = z.object({
  feeling: z.enum(RESET_FEELING_KEYS).optional(),
  minutes: z.union([z.literal(2), z.literal(5), z.literal(10)]).optional(),
  energy: z.enum(['low', 'medium', 'high']).optional(),
  /** Steer to one category ("Learn Something", "Focus With Me"). */
  category: z.enum(RESET_CATEGORY_KEYS).optional(),
  /** "Another idea": the reset being replaced, so it is not offered again. */
  replacing: z.string().optional(),
});
export type ResetRequest = z.infer<typeof resetRequestSchema>;

export const resetCompleteSchema = z.object({
  helpful: z.enum(['yes', 'little', 'no']).optional(),
  minutes: z.number().int().min(0).max(120).optional(),
  /** Learn-with-me answers: how many of the questions were right. */
  correct: z.number().int().min(0).max(3).optional(),
});

export interface ResetDto extends ResetActivity {
  id: string;
  feeling: ResetFeeling | null;
  region: Region;
  source: 'ai' | 'library';
  startedAt: string | null;
  completedAt: string | null;
  helpful: 'yes' | 'little' | 'no' | null;
  createdAt: string;
}

// ─── Choosing ────────────────────────────────────────────────────────────────

export interface ResetHistoryItem {
  category: ResetCategory;
  helpful: 'yes' | 'little' | 'no' | null;
  completed: boolean;
  title: string;
  topic: string | null;
}

/**
 * Which categories fit, best first: the feeling's rescue plan, then what the
 * person has found helpful, with what did not help sinking. Pure, so the API
 * can tell the AI where to aim and the offline fallback can follow the same
 * order.
 */
export function rankCategories(input: { feeling?: ResetFeeling | null; energy?: 'low' | 'medium' | 'high'; hour: number; history: readonly ResetHistoryItem[] }): ResetCategory[] {
  const score: Record<ResetCategory, number> = { learn: 0, mind: 0, move: 0, discover: 0, start: 0 };
  if (input.feeling && input.feeling !== 'surprise') {
    DEFAULT_RESCUE_PLANS[input.feeling].categories.forEach((category, index) => (score[category] += 10 - index * 3));
  } else {
    // The default engine leans to the operator's goals: technical learning,
    // English, wellbeing, exercise and offline discoveries (2026-11-01).
    score.learn += 4;
    score.start += 2;
    score.mind += 2;
    score.move += 2;
    score.discover += 2;
  }
  if (input.energy === 'low') {
    score.mind += 3;
    score.start -= 3;
    score.move -= 1;
  } else if (input.energy === 'high') {
    score.move += 2;
    score.start += 2;
  }
  if (input.hour >= 21 || input.hour < 6) {
    score.move -= 2;
    score.mind += 2;
  }
  for (const item of input.history.slice(0, 30)) {
    if (item.helpful === 'yes') score[item.category] += 1.5;
    else if (item.helpful === 'little') score[item.category] += 0.5;
    else if (item.helpful === 'no') score[item.category] -= 2;
  }
  return (Object.keys(score) as ResetCategory[]).sort((a, b) => score[b] - score[a]);
}

/** The next topic on a track the person has not learned yet. */
export function nextTopic(learned: readonly string[], track: DiscoveryTrack = 'engineering', seed = 0): string {
  const seen = new Set(learned.map((topic) => topic.toLowerCase()));
  const topics = DISCOVERY_TRACKS[track].topics as readonly string[];
  const fresh = topics.filter((topic) => !seen.has(topic.toLowerCase()));
  const pool = fresh.length ? fresh : topics;
  return pool[seed % pool.length]!;
}

/**
 * XP for a finished reset — participation, never the opening of the screen.
 * A session marked "not really" still earns: trying is not failing.
 */
export function resetXp(category: ResetCategory, minutes: number, correct = 0): number {
  const base = category === 'start' ? 12 : category === 'learn' ? 10 : 8;
  return Math.round(base + Math.min(minutes, 30) * 1.5 + correct * 3);
}

export function regionOfCategory(category: ResetCategory): Region {
  return RESET_CATEGORIES[category].region;
}

/** True when a region key is real — the AI's reply is checked, not trusted. */
export function isRegion(value: unknown): value is Region {
  return typeof value === 'string' && (REGION_IDS as readonly string[]).includes(value);
}

// ─── The offline library ─────────────────────────────────────────────────────

/**
 * What Quick Reset offers when the AI cannot answer. Every entry is a complete,
 * startable activity with real steps, so the button always works.
 */
export const RESET_LIBRARY: readonly ResetActivity[] = [
  {
    category: 'mind',
    title: 'Box breathing',
    why: 'Slow, even breathing settles a busy mind in a couple of minutes.',
    minutes: 2,
    steps: ['Sit upright, feet on the floor.', 'Breathe in for 4.', 'Hold for 4.', 'Breathe out for 4.', 'Hold for 4. Repeat until the timer ends.'],
    timerSeconds: 120,
  },
  {
    category: 'mind',
    title: 'Ride the wave',
    why: 'An urge passes faster when you watch it instead of obeying it.',
    minutes: 5,
    steps: [
      'Notice the urge or feeling. Name it quietly.',
      'Find where it sits in your body.',
      'Breathe into that place without trying to change it.',
      'Watch it rise, peak and fall, like a wave.',
      'When the timer ends, choose your next action on purpose.',
    ],
  },
  {
    category: 'mind',
    title: 'Three good things',
    why: 'A short gratitude reflection shifts attention to what is going right.',
    minutes: 5,
    steps: ['Think of one good thing from today, however small.', 'Feel it again for a few breaths.', 'A second good thing.', 'A third. Notice how you feel now.'],
  },
  {
    category: 'move',
    title: 'A five-minute walk',
    why: 'Moving changes your state faster than thinking about it.',
    minutes: 5,
    steps: ['Put your shoes on.', 'Walk outside or around your space, phone in your pocket.', 'Notice five things you can see and three you can hear.', 'Come back and drink a glass of water.'],
  },
  {
    category: 'move',
    title: 'Desk mobility',
    why: 'Two minutes of movement wakes the body without needing space.',
    minutes: 2,
    steps: ['Ten slow neck rolls each way.', 'Ten shoulder circles.', 'Ten squats.', 'Reach up tall and hold for five breaths.'],
    timerSeconds: 120,
  },
  {
    category: 'move',
    title: 'Ten-minute bodyweight circuit',
    why: 'A short workout turns restlessness into energy you can use.',
    minutes: 10,
    steps: ['Two rounds of:', '15 squats.', '10 push-ups (knees are fine).', '20 seconds of plank.', '30 seconds of marching on the spot.', 'Rest a minute between rounds.'],
  },
  {
    category: 'discover',
    title: 'Photograph one colour',
    why: 'A small creative mission is a better break than scrolling.',
    minutes: 10,
    steps: ['Pick a colour.', 'Find five things of that colour around you.', 'Photograph each one carefully.', 'Keep your favourite in the Memory Garden.'],
  },
  {
    category: 'discover',
    title: 'Message someone you like',
    why: 'A little connection goes a long way.',
    minutes: 5,
    steps: ['Think of someone you have not spoken to in a while.', 'Send them a short, specific message — a memory or a question.', 'If you can, suggest meeting up.'],
  },
  {
    category: 'discover',
    title: 'Draw what is in front of you',
    why: 'Drawing pulls attention into the present, with no right answer.',
    minutes: 10,
    steps: ['Pick one object near you.', 'Draw it slowly, looking more at the object than the page.', 'Do not erase anything.', 'Write the date in the corner.'],
  },
  {
    category: 'start',
    title: 'The two-minute start',
    why: 'Starting is the hardest part; two minutes is small enough to begin.',
    minutes: 2,
    steps: ['Name the task you are avoiding.', 'Write the very first physical action (open the file, read one paragraph).', 'Do only that, for two minutes.', 'When the timer ends, you may stop — or keep going.'],
    timerSeconds: 120,
  },
  {
    category: 'start',
    title: 'One coding problem',
    why: 'Your remote-work goal moves forward one small problem at a time.',
    minutes: 10,
    steps: ['Open your editor.', 'Pick one easy problem you have not solved.', 'Write the simplest solution that works.', 'Write down one thing you learned.'],
  },
  {
    category: 'start',
    title: 'Three English sentences',
    why: 'Three sentences out loud keeps your English warm.',
    minutes: 5,
    steps: ['Say three sentences in English about what you did today.', 'Say them again more slowly and clearly.', 'Write the best one down.'],
  },
  {
    category: 'learn',
    title: 'How habits form in the brain',
    why: 'Understanding the habit loop makes your own routines easier to build.',
    minutes: 5,
    topic: 'Human psychology',
    steps: ['Read the idea.', 'See the example.', 'Answer the questions.', 'Apply it to one of your routines.'],
    lesson: {
      explanation:
        'Habits run on a loop: a cue triggers a routine, which brings a reward. Repeated often enough in the same context, the loop becomes automatic — the brain saves effort by running it without much thought.',
      example: 'Cue: you sit at your desk. Routine: you open your editor. Reward: the small win of finishing a problem. Do it daily in the same place and it starts to feel natural.',
      questions: [
        { question: 'What are the three parts of the habit loop?', answer: 'Cue, routine, reward' },
        { question: 'Why does context matter for habits?', answer: 'The same place or time acts as a reliable cue' },
        { question: 'Which part makes the brain want to repeat a routine?', choices: ['Cue', 'Routine', 'Reward'], answer: 'Reward' },
      ],
      challenge: 'Pick one Momentum quest and decide its cue: a place and a time it always happens.',
      source: { title: 'Wood & Neal, “A new look at habits and the habit–goal interface”, Psychological Review (2007)', url: 'https://doi.org/10.1037/0033-295X.114.4.843' },
    },
  },
  {
    category: 'learn',
    title: 'JavaScript closures in five minutes',
    why: 'Closures come up in nearly every JavaScript interview.',
    minutes: 5,
    topic: 'Advanced JavaScript',
    steps: ['Read the idea.', 'Run the example in your head.', 'Answer the questions.', 'Try the challenge.'],
    lesson: {
      explanation: 'A closure is a function that keeps access to the variables of the scope where it was created, even after that scope has finished running.',
      example: 'function counter() { let n = 0; return () => ++n; }\nconst next = counter();\nnext(); // 1\nnext(); // 2 — `n` lives on inside the closure.',
      questions: [
        { question: 'What does a closure remember?', answer: 'The variables of the scope it was created in' },
        { question: 'In the example, why does `n` not reset?', answer: 'The returned function keeps the same `n` from its creating scope' },
      ],
      challenge: 'Write a function `once(fn)` that runs `fn` only the first time it is called.',
      source: { title: 'MDN — Closures', url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Closures' },
    },
  },
];

/** The library's pick when the AI is unavailable: first fitting category, fitting time, not just shown. */
export function fallbackReset(categories: readonly ResetCategory[], minutes: number, seed: number, exclude: readonly string[] = []): ResetActivity {
  const skip = new Set(exclude);
  for (const category of categories) {
    const pool = RESET_LIBRARY.filter((activity) => activity.category === category && activity.minutes <= minutes && !skip.has(activity.title));
    if (pool.length) return pool[seed % pool.length]!;
  }
  const any = RESET_LIBRARY.filter((activity) => !skip.has(activity.title));
  return (any.length ? any : RESET_LIBRARY)[seed % (any.length || RESET_LIBRARY.length)]!;
}

/** Parse and repair the AI's reply into a startable activity, or null. */
export function parseResetActivity(raw: unknown, fallbackCategory: ResetCategory): ResetActivity | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = { ...(raw as Record<string, unknown>) };
  if (!RESET_CATEGORY_KEYS.includes(record['category'] as ResetCategory)) record['category'] = fallbackCategory;
  if (typeof record['minutes'] === 'string') record['minutes'] = Number.parseInt(record['minutes'], 10);
  if (typeof record['minutes'] === 'number') record['minutes'] = Math.max(1, Math.min(30, Math.round(record['minutes'])));
  const alternative = record['alternative'] as Record<string, unknown> | undefined;
  if (alternative && !RESET_CATEGORY_KEYS.includes(alternative['category'] as ResetCategory)) record['alternative'] = undefined;
  const lesson = record['lesson'] as Record<string, unknown> | undefined;
  if (lesson && typeof lesson === 'object' && lesson['source'] && !isSafeLink((lesson['source'] as Record<string, unknown>)['url'])) {
    record['lesson'] = { ...lesson, source: undefined };
  }
  const parsed = resetActivitySchema.safeParse(record);
  return parsed.success ? parsed.data : null;
}
