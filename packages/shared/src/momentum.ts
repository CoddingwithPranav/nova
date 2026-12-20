import { z } from 'zod';
import {
  BONUS_ADVENTURES,
  HAPPINESS_ACTIVITIES,
  KNOWLEDGE_CHALLENGES,
  MONTH_CHAPTERS,
  REGION_IDS,
  type BonusAdventure,
  type HappinessActivity,
  type KnowledgeChallenge,
  type QuestOption,
  type Region,
} from './momentum-library.js';

/**
 * Momentum — a personal growth adventure, private to each account
 * (docs/momentum.md). The rules that decide what a day holds, what effort is
 * worth and what has been earned live here, tested, because they are the
 * promises the app makes:
 *
 * - **Nothing earned is ever taken away.** XP is an append-only ledger; a level,
 *   a region's stage and an achievement only ever go up. A missed day costs
 *   nothing but the XP it did not earn.
 * - **Starting counts, and is told apart from finishing.** The minimum action
 *   (`STARTED`) is celebrated and earns a little; a full completion earns the
 *   level chosen.
 * - **Rest is not a miss.** A rest day is drawn as rest, never as a gap.
 */

export * from './momentum-library.js';

export const QUEST_LEVELS = ['EASY', 'NORMAL', 'CHALLENGE'] as const;
export type QuestLevel = (typeof QUEST_LEVELS)[number];
export const QUEST_LEVEL_LABEL: Record<QuestLevel, string> = { EASY: 'Easy', NORMAL: 'Normal', CHALLENGE: 'Challenge' };

export const QUEST_SLOTS = ['MAIN', 'SIDE', 'BONUS'] as const;
export type QuestSlot = (typeof QUEST_SLOTS)[number];

export const QUEST_STATES = ['OPEN', 'STARTED', 'DONE'] as const;
export type QuestState = (typeof QUEST_STATES)[number];

export interface QuestOptions {
  easy: QuestOption;
  normal: QuestOption;
  challenge: QuestOption;
}

// ─── XP and levels ───────────────────────────────────────────────────────────

/** What starting (the minimum action) is worth, whatever the level. */
export const START_XP = 5;

/**
 * XP for finishing a quest. It reflects effort — minutes and the level chosen —
 * with the main quest worth half again. Bounded so a typo of 900 minutes
 * cannot buy a level.
 */
export function xpFor(level: QuestLevel, minutes: number, slot: QuestSlot = 'SIDE'): number {
  const m = Math.max(0, Math.min(minutes, 180));
  const base = level === 'EASY' ? 8 + m * 0.8 : level === 'NORMAL' ? 15 + m * 1.2 : 25 + m * 1.5;
  const bonus = slot === 'MAIN' ? 1.5 : slot === 'BONUS' ? 1.2 : 1;
  return Math.round(base * bonus);
}

export interface LevelSpec {
  level: number;
  title: string;
  xp: number;
}

/** The eight stages of the character (spec §9), and the XP each begins at. */
export const LEVELS: readonly LevelSpec[] = [
  { level: 1, title: 'The Beginning', xp: 0 },
  { level: 2, title: 'The Explorer', xp: 300 },
  { level: 3, title: 'The Builder', xp: 900 },
  { level: 4, title: 'The Learner', xp: 2000 },
  { level: 5, title: 'The Focused', xp: 4000 },
  { level: 6, title: 'The Disciplined', xp: 7000 },
  { level: 7, title: 'The Achiever', xp: 11000 },
  { level: 8, title: 'The Master', xp: 16000 },
];

export interface LevelInfo {
  level: number;
  title: string;
  xp: number;
  /** XP the current level began at, and the next one begins at (null at the top). */
  floor: number;
  next: number | null;
  /** 0–1 through the current level. */
  progress: number;
}

export function levelOf(totalXp: number): LevelInfo {
  const xp = Math.max(0, Math.floor(totalXp));
  let index = 0;
  for (let i = 0; i < LEVELS.length; i += 1) if (xp >= LEVELS[i]!.xp) index = i;
  const current = LEVELS[index]!;
  const next = LEVELS[index + 1];
  return {
    level: current.level,
    title: current.title,
    xp,
    floor: current.xp,
    next: next?.xp ?? null,
    progress: next ? (xp - current.xp) / (next.xp - current.xp) : 1,
  };
}

/** XP a region needs for each stage of its scene, 0 to 5. */
export const REGION_STAGE_XP = [0, 100, 400, 1000, 2500, 5000] as const;

export function regionStageOf(regionXp: number): number {
  let stage = 0;
  for (let i = 0; i < REGION_STAGE_XP.length; i += 1) if (regionXp >= REGION_STAGE_XP[i]!) stage = i;
  return stage;
}

/** 0–1 through the region's current stage, for the bar under its name. */
export function regionStageProgress(regionXp: number): number {
  const stage = regionStageOf(regionXp);
  const next = REGION_STAGE_XP[stage + 1];
  if (next === undefined) return 1;
  const floor = REGION_STAGE_XP[stage]!;
  return (regionXp - floor) / (next - floor);
}

// ─── Days and quests ─────────────────────────────────────────────────────────

/** A stable hash, so the same person gets the same bonus all day. */
export function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function weekdayOf(day: string): number {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

export interface CommitmentLike {
  id: string;
  region: Region;
  name: string;
  icon: string;
  easy: string;
  normal: string;
  challenge: string;
  easyMinutes: number;
  normalMinutes: number;
  challengeMinutes: number;
  days: number[];
  slot: string;
  active: boolean;
  position: number;
}

export interface QuestDraft {
  commitmentId: string | null;
  slot: QuestSlot;
  region: Region;
  title: string;
  icon: string;
  options: QuestOptions;
  position: number;
}

export function optionsOf(commitment: CommitmentLike): QuestOptions {
  return {
    easy: { text: commitment.easy, minutes: commitment.easyMinutes },
    normal: { text: commitment.normal, minutes: commitment.normalMinutes },
    challenge: { text: commitment.challenge, minutes: commitment.challengeMinutes },
  };
}

function bonusOptions(bonus: BonusAdventure): QuestOptions {
  return {
    easy: { text: `${bonus.title} — the quick version`, minutes: Math.max(2, Math.round(bonus.minutes / 3)) },
    normal: { text: bonus.title, minutes: bonus.minutes },
    challenge: { text: `${bonus.title}, and share it with someone`, minutes: bonus.minutes + 10 },
  };
}

/** Today's bonus adventure — the same one all day for one person. */
export function bonusFor(userId: string, day: string): BonusAdventure {
  return BONUS_ADVENTURES[hashString(`${userId}:${day}`) % BONUS_ADVENTURES.length]!;
}

/**
 * The day's adventure: one main quest, the side quests scheduled for this
 * weekday, and a bonus. The main quest is the commitment marked main if it is
 * scheduled today, otherwise the first scheduled one — a day always has a
 * main quest unless nothing at all is scheduled.
 */
export function generateDay(commitments: readonly CommitmentLike[], day: string, userId: string): QuestDraft[] {
  const weekday = weekdayOf(day);
  const today = commitments
    .filter((commitment) => commitment.active && commitment.days.includes(weekday))
    .sort((a, b) => a.position - b.position);
  const main = today.find((commitment) => commitment.slot === 'main') ?? today[0];
  const drafts: QuestDraft[] = [];
  if (main) {
    drafts.push({ commitmentId: main.id, slot: 'MAIN', region: main.region, title: main.name, icon: main.icon, options: optionsOf(main), position: 0 });
  }
  for (const commitment of today) {
    if (commitment === main) continue;
    drafts.push({
      commitmentId: commitment.id,
      slot: 'SIDE',
      region: commitment.region,
      title: commitment.name,
      icon: commitment.icon,
      options: optionsOf(commitment),
      position: drafts.length,
    });
  }
  const bonus = bonusFor(userId, day);
  drafts.push({ commitmentId: null, slot: 'BONUS', region: bonus.region, title: bonus.title, icon: bonus.icon, options: bonusOptions(bonus), position: drafts.length });
  return drafts;
}

export function minutesFor(options: QuestOptions, level: QuestLevel): number {
  return level === 'EASY' ? options.easy.minutes : level === 'NORMAL' ? options.normal.minutes : options.challenge.minutes;
}

export type DayCellState = 'complete' | 'partial' | 'missed' | 'rest' | 'empty' | 'future' | 'today';

export interface DaySummary {
  date: string;
  isRest: boolean;
  /** Scheduled quests that day, bonus excluded — a bonus is never owed. */
  scheduled: number;
  done: number;
  started: number;
  bonusDone: boolean;
  xp: number;
  icons: string[];
}

/** How a calendar cell reads. A day with nothing scheduled is empty, not missed. */
export function dayCellState(summary: DaySummary | undefined, date: string, today: string): DayCellState {
  if (date > today) return 'future';
  if (!summary) return date === today ? 'today' : 'empty';
  if (summary.isRest) return 'rest';
  if (summary.scheduled > 0 && summary.done >= summary.scheduled) return 'complete';
  if (summary.done > 0 || summary.started > 0 || summary.bonusDone) return 'partial';
  if (date === today) return 'today';
  return summary.scheduled > 0 ? 'missed' : 'empty';
}

// ─── Progress series (spec §11) ──────────────────────────────────────────────

/**
 * Daily Momentum: an honest picture of consistency. Each completed commitment
 * counts +1, each started one +0.5, each missed one −1; a rest day is 0.
 * Today counts only what is done so far — it is not over.
 */
export function dailyMomentum(days: readonly DaySummary[], today: string): { date: string; value: number }[] {
  return days.map((day) => {
    if (day.isRest) return { date: day.date, value: 0 };
    const missed = day.date < today ? Math.max(0, day.scheduled - day.done - day.started) : 0;
    return { date: day.date, value: day.done + day.started * 0.5 - missed + (day.bonusDone ? 0.5 : 0) };
  });
}

/** Long-term growth: running XP totals per day. Never decreases, by construction. */
export function cumulativeGrowth(events: readonly { createdAt: string; amount: number; region: string }[], from: string, to: string) {
  const byDay = new Map<string, Record<string, number>>();
  for (const event of events) {
    const day = event.createdAt.slice(0, 10);
    const bucket = byDay.get(day) ?? {};
    bucket[event.region] = (bucket[event.region] ?? 0) + Math.max(0, event.amount);
    byDay.set(day, bucket);
  }
  const running: Record<string, number> = Object.fromEntries(REGION_IDS.map((region) => [region, 0]));
  for (const [day, bucket] of byDay) {
    if (day < from) for (const [region, amount] of Object.entries(bucket)) running[region] = (running[region] ?? 0) + amount;
  }
  const out: { date: string; total: number; regions: Record<string, number> }[] = [];
  for (let day = from; day <= to; day = addDay(day, 1)) {
    const bucket = byDay.get(day);
    if (bucket) for (const [region, amount] of Object.entries(bucket)) running[region] = (running[region] ?? 0) + amount;
    out.push({ date: day, total: Object.values(running).reduce((sum, value) => sum + value, 0), regions: { ...running } });
  }
  return out;
}

function addDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export interface ConsistencyPeriod {
  label: string;
  start: string;
  /** Share of owed quests done (started counts half); null when nothing was owed. */
  percent: number | null;
  /** True when this period followed a weak one and was better — a comeback. */
  recovered: boolean;
}

/** Consistency per week (Monday start) or per month, oldest first. */
export function consistency(days: readonly DaySummary[], period: 'week' | 'month', today: string): ConsistencyPeriod[] {
  const groups = new Map<string, { owed: number; earned: number }>();
  for (const day of days) {
    if (day.isRest || day.date > today) continue;
    const key = period === 'month' ? day.date.slice(0, 7) : weekStartOf(day.date);
    const group = groups.get(key) ?? { owed: 0, earned: 0 };
    group.owed += day.scheduled;
    group.earned += Math.min(day.scheduled, day.done + day.started * 0.5);
    groups.set(key, group);
  }
  const out: ConsistencyPeriod[] = [];
  for (const [start, group] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const percent = group.owed ? Math.round((group.earned / group.owed) * 100) : null;
    const previous = out.at(-1);
    out.push({
      label: period === 'month' ? start : `Week of ${start.slice(5)}`,
      start,
      percent,
      recovered: !!previous && previous.percent !== null && previous.percent < 50 && percent !== null && percent > previous.percent,
    });
  }
  return out;
}

export function weekStartOf(day: string): string {
  const weekday = weekdayOf(day);
  return addDay(day, -((weekday + 6) % 7));
}

/**
 * Life balance: each region's share of the last 30 days' effort, scaled so the
 * strongest region is 1. A quiet region reads low, never negative — a dip in
 * one month is not a life score.
 */
export function lifeBalance(regionXp: Partial<Record<Region, number>>): Record<Region, number> {
  const max = Math.max(1, ...REGION_IDS.map((region) => regionXp[region] ?? 0));
  return Object.fromEntries(REGION_IDS.map((region) => [region, Math.max(0, (regionXp[region] ?? 0) / max)])) as Record<Region, number>;
}

/** The longest run of consecutive non-missed days ending today (rest days keep it). */
export function currentRun(days: readonly DaySummary[], today: string): number {
  const byDate = new Map(days.map((day) => [day.date, day]));
  let run = 0;
  let cursor = today;
  // Today not yet done does not break the run — it is not over.
  const todaySummary = byDate.get(today);
  if (!todaySummary || dayCellState(todaySummary, today, today) === 'today') cursor = addDay(today, -1);
  for (let i = 0; i < 400; i += 1) {
    const state = dayCellState(byDate.get(cursor), cursor, today);
    if (state === 'complete' || state === 'partial' || state === 'rest') run += 1;
    else break;
    cursor = addDay(cursor, -1);
  }
  return run;
}

// ─── Achievements and unlocks ────────────────────────────────────────────────

export interface MomentumStats {
  questsDone: number;
  meditations: number;
  learningMinutes: number;
  movementDays: number;
  speakingSessions: number;
  portfolioMissionsDone: number;
  careerQuestsDone: number;
  bossBattlesDone: number;
  knowledgeDays: number;
  memories: number;
  jobApplications: number;
  interviews: number;
  /** Longest gap, in days, before the most recent active day — a comeback when ≥ 3. */
  returnedAfterGap: number;
  level: number;
  challengesDone: number;
  pauses: number;
  /** Quick Reset activities finished, and distinct topics learned through them. */
  resetsDone?: number;
  topicsExplored?: number;
}

export interface AchievementSpec {
  key: string;
  title: string;
  description: string;
  icon: string;
  earned: (stats: MomentumStats) => boolean;
}

export const ACHIEVEMENTS: readonly AchievementSpec[] = [
  { key: 'first-quest', title: 'The First Step', description: 'Complete your first quest.', icon: 'footprints', earned: (s) => s.questsDone >= 1 },
  { key: 'first-meditation', title: 'First Meditation', description: 'Finish a meditation session.', icon: 'flower-2', earned: (s) => s.meditations >= 1 },
  { key: 'learning-100', title: 'First 100 Minutes of Learning', description: 'A hundred minutes of learning, added up.', icon: 'book-open', earned: (s) => s.learningMinutes >= 100 },
  { key: 'movement-month', title: 'First Month of Movement', description: 'Move on twenty different days.', icon: 'mountain', earned: (s) => s.movementDays >= 20 },
  { key: 'first-conversation', title: 'First English Conversation', description: 'Finish an English speaking session.', icon: 'message-circle', earned: (s) => s.speakingSessions >= 1 },
  { key: 'first-portfolio', title: 'First Portfolio Project', description: 'Complete a portfolio mission.', icon: 'folder-git-2', earned: (s) => s.portfolioMissionsDone >= 1 },
  { key: 'focus-10', title: 'First 10 Focus Sessions', description: 'Ten career quests completed.', icon: 'target', earned: (s) => s.careerQuestsDone >= 10 },
  { key: 'first-boss', title: 'First Monthly Adventure', description: 'Defeat a monthly boss battle.', icon: 'swords', earned: (s) => s.bossBattlesDone >= 1 },
  { key: 'learning-30', title: 'A 30-Day Learning Journey', description: 'Learn something on thirty different days.', icon: 'graduation-cap', earned: (s) => s.knowledgeDays >= 30 },
  { key: 'comeback', title: 'The Comeback', description: 'Return after a difficult stretch. Coming back is the skill.', icon: 'sunrise', earned: (s) => s.returnedAfterGap >= 3 },
  { key: 'first-memory', title: 'Memory Keeper', description: 'Plant your first memory in the garden.', icon: 'sprout', earned: (s) => s.memories >= 1 },
  { key: 'first-application', title: 'In the Arena', description: 'Track your first job application.', icon: 'send', earned: (s) => s.jobApplications >= 1 },
  { key: 'first-interview', title: 'First Interview', description: 'Reach an interview stage.', icon: 'handshake', earned: (s) => s.interviews >= 1 },
  { key: 'level-3', title: 'The Builder', description: 'Reach level 3.', icon: 'hammer', earned: (s) => s.level >= 3 },
  { key: 'level-5', title: 'The Focused', description: 'Reach level 5.', icon: 'crosshair', earned: (s) => s.level >= 5 },
  { key: 'challenge-10', title: 'Curious Mind', description: 'Ten daily challenges answered.', icon: 'puzzle', earned: (s) => s.challengesDone >= 10 },
  { key: 'first-reset', title: 'A Better Next Action', description: 'Finish a Quick Reset activity.', icon: 'sparkles', earned: (s) => (s.resetsDone ?? 0) >= 1 },
  { key: 'explorer-5', title: 'Curious Explorer', description: 'Learn five different topics with Quick Reset.', icon: 'telescope', earned: (s) => (s.topicsExplored ?? 0) >= 5 },
  { key: 'pause', title: 'The Pause', description: 'Use Pause & Choose once. Choosing is strength.', icon: 'pause', earned: (s) => s.pauses >= 1 },
];

export function newAchievements(stats: MomentumStats, unlocked: Iterable<string>): AchievementSpec[] {
  const have = new Set(unlocked);
  return ACHIEVEMENTS.filter((achievement) => !have.has(achievement.key) && achievement.earned(stats));
}

/** Longest gap between consecutive active days, measured into the latest one. */
export function gapBeforeLatest(activeDays: readonly string[]): number {
  const sorted = [...new Set(activeDays)].sort();
  if (sorted.length < 2) return 0;
  const last = sorted.at(-1)!;
  const previous = sorted.at(-2)!;
  return Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${previous}T00:00:00Z`)) / 86_400_000) - 1;
}

export type UnlockKind = 'outfit' | 'hair' | 'accessory' | 'background' | 'pet' | 'decoration' | 'celebration' | 'calendarTheme' | 'companionAccessory';

export interface UnlockSpec {
  key: string;
  kind: UnlockKind;
  name: string;
  level?: number;
  achievement?: string;
}

/** Cosmetic rewards — earned by effort, never at risk (spec §9). */
export const UNLOCKABLES: readonly UnlockSpec[] = [
  { key: 'outfit-hoodie', kind: 'outfit', name: 'Cosy hoodie', level: 1 },
  { key: 'outfit-tee', kind: 'outfit', name: 'Plain tee', level: 1 },
  { key: 'outfit-jacket', kind: 'outfit', name: 'Explorer jacket', level: 2 },
  { key: 'outfit-blazer', kind: 'outfit', name: 'Interview blazer', level: 4 },
  { key: 'outfit-robe', kind: 'outfit', name: 'Master robe', level: 8 },
  { key: 'acc-glasses', kind: 'accessory', name: 'Round glasses', level: 1 },
  { key: 'acc-headphones', kind: 'accessory', name: 'Headphones', level: 2 },
  { key: 'acc-cap', kind: 'accessory', name: 'Cap', level: 3 },
  { key: 'acc-crown', kind: 'accessory', name: 'Laurel crown', level: 7 },
  { key: 'acc-scarf', kind: 'accessory', name: 'Scarf', achievement: 'comeback' },
  { key: 'bg-meadow', kind: 'background', name: 'Meadow', level: 1 },
  { key: 'bg-night', kind: 'background', name: 'Starry night', level: 2 },
  { key: 'bg-city', kind: 'background', name: 'City lights', level: 3 },
  { key: 'bg-ocean', kind: 'background', name: 'Ocean', level: 5 },
  { key: 'bg-summit', kind: 'background', name: 'Summit', achievement: 'movement-month' },
  { key: 'pet-sprout', kind: 'pet', name: 'Sprout', level: 1 },
  { key: 'pet-fox', kind: 'pet', name: 'Fox', level: 1 },
  { key: 'pet-owl', kind: 'pet', name: 'Owl', level: 1 },
  { key: 'pet-cat', kind: 'pet', name: 'Cat', level: 1 },
  { key: 'pet-dragon', kind: 'pet', name: 'Little dragon', level: 6 },
  { key: 'comp-bow', kind: 'companionAccessory', name: 'Bow', level: 2 },
  { key: 'comp-hat', kind: 'companionAccessory', name: 'Party hat', achievement: 'first-boss' },
  { key: 'comp-cape', kind: 'companionAccessory', name: 'Hero cape', level: 5 },
  { key: 'comp-books', kind: 'companionAccessory', name: 'Stack of books', achievement: 'learning-100' },
  { key: 'deco-lanterns', kind: 'decoration', name: 'Garden lanterns', achievement: 'first-meditation' },
  { key: 'deco-flag', kind: 'decoration', name: 'Summit flag', level: 4 },
  { key: 'cel-confetti', kind: 'celebration', name: 'Confetti', level: 1 },
  { key: 'cel-stars', kind: 'celebration', name: 'Shooting stars', level: 3 },
  { key: 'cel-fireworks', kind: 'celebration', name: 'Fireworks', level: 6 },
  { key: 'cal-dawn', kind: 'calendarTheme', name: 'Dawn', level: 1 },
  { key: 'cal-forest', kind: 'calendarTheme', name: 'Forest', level: 2 },
  { key: 'cal-aurora', kind: 'calendarTheme', name: 'Aurora', level: 4 },
  { key: 'cal-gold', kind: 'calendarTheme', name: 'Gold', level: 7 },
];

export function earnedUnlocks(level: number, achievements: Iterable<string>): string[] {
  const have = new Set(achievements);
  return UNLOCKABLES.filter((item) => (item.level !== undefined && level >= item.level) || (item.achievement !== undefined && have.has(item.achievement))).map(
    (item) => item.key,
  );
}

// ─── Avatar and companion ────────────────────────────────────────────────────

/**
 * Skin and hair are people's colours, not a theme's — the one place Momentum
 * keeps literal colours, for the reason `brand-mark.tsx` does: an identity
 * does not change with the palette.
 */
export const AVATAR_SKIN = ['#f6d7c3', '#eac0a0', '#d49a74', '#b07850', '#8a5636', '#5e3a24'] as const;
export const AVATAR_HAIR_COLOURS = ['#1f1a17', '#4a2f22', '#7a4b2a', '#c08a3e', '#e3c27a', '#9a9a9a', '#b5523b', '#3b4d8f'] as const;
export const AVATAR_HAIR_STYLES = ['short', 'curly', 'long', 'bun', 'buzz', 'wavy', 'ponytail', 'spiky'] as const;
export const AVATAR_EYES = ['round', 'smile', 'calm'] as const;
export const COMPANION_SPECIES = ['sprout', 'fox', 'owl', 'cat', 'dragon'] as const;
export type CompanionSpecies = (typeof COMPANION_SPECIES)[number];
export const COMPANION_MOODS = ['happy', 'cheer', 'calm', 'proud', 'curious', 'sleepy'] as const;
export type CompanionMood = (typeof COMPANION_MOODS)[number];

export const avatarSchema = z.object({
  skin: z.number().int().min(0).max(AVATAR_SKIN.length - 1).default(2),
  hair: z.enum(AVATAR_HAIR_STYLES).default('short'),
  hairColour: z.number().int().min(0).max(AVATAR_HAIR_COLOURS.length - 1).default(0),
  eyes: z.enum(AVATAR_EYES).default('round'),
  outfit: z.string().default('outfit-hoodie'),
  outfitTone: z.string().default('signal'),
  accessory: z.string().nullable().default(null),
  background: z.string().default('bg-meadow'),
});
export type Avatar = z.infer<typeof avatarSchema>;

export const companionSchema = z.object({
  species: z.enum(COMPANION_SPECIES).default('sprout'),
  name: z.string().trim().min(1).max(24).default('Pip'),
  accessory: z.string().nullable().default(null),
});
export type Companion = z.infer<typeof companionSchema>;

/**
 * The companion's mood. It is never sad and never punishes a missed day
 * (spec §3): with nothing done it is simply curious about what comes next.
 */
export function companionMood(input: { doneToday: number; startedToday: number; allDone: boolean; hour: number; justCompleted?: boolean }): CompanionMood {
  if (input.justCompleted) return 'cheer';
  if (input.allDone) return 'proud';
  if (input.hour >= 22 || input.hour < 5) return 'sleepy';
  if (input.doneToday > 0 || input.startedToday > 0) return 'happy';
  if (input.hour < 9) return 'calm';
  return 'curious';
}

export function companionLine(mood: CompanionMood, name: string): string {
  switch (mood) {
    case 'cheer':
      return `${name} is cheering — that counts!`;
    case 'proud':
      return `Everything done. ${name} thinks you should go and enjoy the rest of the day.`;
    case 'sleepy':
      return `${name} is getting sleepy. Rest is part of the adventure.`;
    case 'happy':
      return `${name} noticed you have already started. Lovely.`;
    case 'calm':
      return `Good morning. ${name} is ready when you are.`;
    default:
      return `${name} is curious what you will choose first.`;
  }
}

// ─── Learning ────────────────────────────────────────────────────────────────

export interface ReviewState {
  ease: number;
  interval: number;
  reps: number;
}

/**
 * SM-2 spaced repetition. `grade` 0–5: below 3 is "forgot", which resets the
 * interval (never the card's history). Returns the next state and its due date.
 */
export function sm2Review(state: ReviewState, grade: number, now: Date): ReviewState & { dueAt: Date } {
  const q = Math.max(0, Math.min(5, Math.round(grade)));
  let { ease, interval, reps } = state;
  if (q < 3) {
    reps = 0;
    interval = 1;
  } else {
    reps += 1;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ease);
  }
  ease = Math.max(1.3, ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  return { ease: Math.round(ease * 100) / 100, interval, reps, dueAt: new Date(now.getTime() + interval * 86_400_000) };
}

/** The beginner meditation journey (spec §6): 3 → 5 → 7 → 10 minutes. */
export function meditationJourneyMinutes(dayIndex: number): number {
  if (dayIndex < 7) return 3;
  if (dayIndex < 14) return 5;
  if (dayIndex < 28) return 7;
  if (dayIndex < 60) return 10;
  return 12;
}

/** Today's knowledge challenge — the same one for everyone on a given day. */
export function dailyChallenge(day: string): KnowledgeChallenge {
  const index = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  return KNOWLEDGE_CHALLENGES[((index % KNOWLEDGE_CHALLENGES.length) + KNOWLEDGE_CHALLENGES.length) % KNOWLEDGE_CHALLENGES.length]!;
}

/** Loose answer check: case, punctuation and quotes do not matter. */
export function checkAnswer(challenge: Pick<KnowledgeChallenge, 'answer' | 'choices'>, given: string): boolean {
  const normalise = (value: string) =>
    value
      .toLowerCase()
      .replace(/["'`.,!?]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const answer = normalise(challenge.answer);
  const response = normalise(given);
  if (!response) return false;
  if (response === answer) return true;
  // Free-text answers: accept when the key number or word is present.
  if (!challenge.choices && /^\d+$/.test(answer)) return response.split(' ').includes(answer);
  if (!challenge.choices && answer.split(' ').length === 1) return response.split(' ').includes(answer);
  return false;
}

// ─── Happiness ───────────────────────────────────────────────────────────────

export interface SurpriseFilters {
  minutes: number;
  budget?: 'free' | 'low' | 'medium';
  energy?: 'low' | 'medium' | 'high';
  where?: 'home' | 'outside' | 'anywhere';
  category?: HappinessActivity['category'];
  exclude?: readonly string[];
}

const BUDGET_RANK = { free: 0, low: 1, medium: 2 } as const;
const ENERGY_RANK = { low: 0, medium: 1, high: 2 } as const;

/**
 * Surprise Me: exactly one finite activity that fits the time, budget, energy
 * and place — relaxing the softer constraints rather than offering nothing,
 * never an endless list (spec §7).
 */
export function surpriseMe(filters: SurpriseFilters, seed: number, library: readonly HappinessActivity[] = HAPPINESS_ACTIVITIES): HappinessActivity {
  const exclude = new Set(filters.exclude ?? []);
  const fits = (activity: HappinessActivity, strict: boolean) => {
    if (exclude.has(activity.key)) return false;
    if (activity.minutes > filters.minutes) return false;
    if (filters.budget && BUDGET_RANK[activity.budget] > BUDGET_RANK[filters.budget]) return false;
    if (filters.energy && ENERGY_RANK[activity.energy] > ENERGY_RANK[filters.energy]) return false;
    if (strict && filters.where && filters.where !== 'anywhere' && activity.where !== 'anywhere' && activity.where !== filters.where) return false;
    if (strict && filters.category && activity.category !== filters.category) return false;
    return true;
  };
  let pool = library.filter((activity) => fits(activity, true));
  if (pool.length === 0) pool = library.filter((activity) => fits(activity, false));
  if (pool.length === 0) pool = [...library].sort((a, b) => a.minutes - b.minutes).slice(0, 3);
  return pool[seed % pool.length]!;
}

// ─── Coaching ────────────────────────────────────────────────────────────────

/** "Would a smaller target or a different time make this easier?" — after three misses in the last five. */
export function needsSmallerTarget(recent: readonly ('done' | 'started' | 'missed')[]): boolean {
  const lastFive = recent.slice(-5);
  return lastFive.length >= 3 && lastFive.filter((state) => state === 'missed').length >= 3;
}

export function guidePromptFor(hour: number, weekday: number): { kind: 'morning' | 'evening' | 'weekly'; question: string } {
  if (weekday === 0 && hour >= 17) return { kind: 'weekly', question: 'Which activity gave you the most energy this week?' };
  if (hour >= 17) return { kind: 'evening', question: 'What are you proud of today?' };
  return { kind: 'morning', question: 'What matters most to you today?' };
}

/** The coaching rules every Guide answer is held to (spec §12, §14). */
export const GUIDE_RULES = `You are "Your Guide", a warm, practical coach inside Momentum, a personal growth app.
Rules you never break:
- Help the person plan and reflect; never lecture.
- Every suggestion is optional. Say so lightly when you suggest.
- No shame, guilt or pressure. A missed day is information, not failure. Celebrate returning.
- No diagnosis, no medical or psychological claims, no unrealistic promises.
- Keep answers short: a few sentences or a short list, unless asked for detail.
- Prefer small, concrete next steps (Easy / Normal / Challenge versions are welcome).
- When the person seems to be struggling emotionally in a serious way, gently suggest talking to someone they trust or a professional.`;

export function daysUntil(deadline: string | Date, now: Date): number {
  const end = typeof deadline === 'string' ? Date.parse(deadline) : deadline.getTime();
  return Math.max(0, Math.ceil((end - now.getTime()) / 86_400_000));
}

export function chapterFor(month: string): (typeof MONTH_CHAPTERS)[number] & { month: string } {
  const monthNumber = Number(month.slice(5, 7));
  return { ...MONTH_CHAPTERS[monthNumber]!, month };
}

export const MISSION_DEADLINE = '2027-11-01';
/** The operator's own words (2026-11-01): the one goal, pre-filled at onboarding and editable there. */
export const DEFAULT_MISSION = 'Be finally free — able to do remote work.';

// ─── DTOs and inputs ─────────────────────────────────────────────────────────

export interface MoQuestDto {
  id: string;
  slot: QuestSlot;
  region: Region;
  title: string;
  icon: string;
  options: QuestOptions;
  level: QuestLevel | null;
  state: QuestState;
  xp: number;
  completedAt: string | null;
  commitmentId: string | null;
}

export interface MoCelebration {
  xp: number;
  level: LevelInfo;
  leveledUp: boolean;
  regionStageUp: { region: Region; stage: number } | null;
  achievements: { key: string; title: string; icon: string; description: string }[];
  unlocks: { key: string; name: string; kind: UnlockKind }[];
  message: string;
}

export interface MoProfileDto {
  identity: string;
  focusAreas: Region[];
  ambition: string;
  freeTime: string[];
  joys: string[];
  reminderStyle: string;
  yearlyMission: string;
  missionDeadline: string | null;
  avatar: Avatar;
  companion: Companion;
  preferences: Record<string, unknown>;
  onboardedAt: string | null;
  adaptAskedAt: string | null;
  createdAt: string;
}

export interface MoTodayDto {
  date: string;
  hour: number;
  profile: MoProfileDto;
  day: { isRest: boolean; mattersMost: string | null; proudOf: string | null; journal: string | null; mood: string | null };
  quests: MoQuestDto[];
  level: LevelInfo;
  regions: { region: Region; xp: number; stage: number; progress: number }[];
  run: number;
  companion: { mood: CompanionMood; line: string };
  guidePrompt: { kind: 'morning' | 'evening' | 'weekly'; question: string };
  /** Set when a commitment keeps being missed — an offer, never a warning. */
  adapt: { commitmentId: string; name: string } | null;
  /** True two weeks after onboarding, until answered (spec §15). */
  checkInDue: boolean;
  challenge: { key: string; kind: string; prompt: string; choices: readonly string[] | null; done: { correct: boolean | null; answer: string | null } | null };
  daysToMission: number | null;
  chapter: { month: string; title: string; focus: string };
  unlocked: string[];
}

export const onboardingSchema = z.object({
  identity: z.string().trim().max(500).default(''),
  focusAreas: z.array(z.enum(REGION_IDS)).min(1).max(5),
  ambition: z.string().trim().max(500).default(''),
  freeTime: z.array(z.string().max(40)).max(10).default([]),
  joys: z.array(z.string().max(60)).max(20).default([]),
  reminderStyle: z.enum(['none', 'gentle', 'morning-evening']).default('gentle'),
  yearlyMission: z.string().trim().max(500).optional(),
  avatar: avatarSchema.partial().optional(),
  companion: companionSchema.partial().optional(),
});
export type OnboardingInput = z.input<typeof onboardingSchema>;

export const updateProfileSchema = z.object({
  identity: z.string().max(500).optional(),
  ambition: z.string().max(500).optional(),
  yearlyMission: z.string().max(500).optional(),
  missionDeadline: z.iso.date().nullable().optional(),
  reminderStyle: z.enum(['none', 'gentle', 'morning-evening']).optional(),
  joys: z.array(z.string().max(60)).max(20).optional(),
  freeTime: z.array(z.string().max(40)).max(10).optional(),
  focusAreas: z.array(z.enum(REGION_IDS)).max(5).optional(),
  avatar: avatarSchema.partial().optional(),
  companion: companionSchema.partial().optional(),
  preferences: z.record(z.string(), z.unknown()).optional(),
});

const optionSchema = z.object({ text: z.string().trim().min(1).max(200), minutes: z.number().int().min(0).max(600) });
export const commitmentInputSchema = z.object({
  region: z.enum(REGION_IDS),
  name: z.string().trim().min(1).max(60),
  icon: z.string().max(40).default('star'),
  easy: optionSchema,
  normal: optionSchema,
  challenge: optionSchema,
  days: z.array(z.number().int().min(0).max(6)).max(7),
  slot: z.enum(['main', 'side']).default('side'),
  active: z.boolean().optional(),
});
export const updateCommitmentSchema = commitmentInputSchema.partial();

export const questUpdateSchema = z.object({
  level: z.enum(QUEST_LEVELS).optional(),
  state: z.enum(QUEST_STATES),
});

export const dayUpdateSchema = z.object({
  isRest: z.boolean().optional(),
  mattersMost: z.string().max(500).nullable().optional(),
  proudOf: z.string().max(1000).nullable().optional(),
  journal: z.string().max(10000).nullable().optional(),
  mood: z.string().max(30).nullable().optional(),
});

export const meditationInputSchema = z.object({ kind: z.string().max(40), minutes: z.number().int().min(1).max(120) });
export const pauseInputSchema = z.object({ feelings: z.array(z.string().max(30)).max(7), action: z.string().max(200).optional() });
export const shieldInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.string().max(30),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
  days: z.array(z.number().int().min(0).max(6)),
  steps: z.array(z.string().max(200)).max(10),
  active: z.boolean().optional(),
});
export const challengeAnswerSchema = z.object({ key: z.string().max(60), answer: z.string().max(500).optional(), done: z.boolean().optional() });
export const skillNodeUpdateSchema = z.object({
  status: z.enum(['locked', 'learning', 'done']).optional(),
  level: z.number().int().min(0).max(5).optional(),
  notes: z.string().max(5000).optional(),
  project: z.string().max(300).optional(),
  practice: z.number().int().min(0).optional(),
  revisionDueAt: z.iso.datetime().nullable().optional(),
});
export const cardInputSchema = z.object({
  deck: z.string().trim().min(1).max(40),
  front: z.string().trim().min(1).max(300),
  back: z.string().trim().min(1).max(1000),
  example: z.string().max(500).optional(),
});
export const reviewInputSchema = z.object({ grade: z.number().int().min(0).max(5) });
export const speakingInputSchema = z.object({
  kind: z.string().max(30),
  prompt: z.string().max(1000),
  minutes: z.number().int().min(0).max(120),
  transcript: z.string().max(20000).default(''),
  confidence: z.number().int().min(1).max(5).optional(),
  feedback: z.boolean().default(false),
});
export const memoryInputSchema = z.object({
  date: z.iso.date(),
  title: z.string().trim().min(1).max(120),
  note: z.string().max(5000).default(''),
  category: z.string().max(30).default('moment'),
  people: z.string().max(200).default(''),
  place: z.string().max(200).default(''),
  artifactId: z.string().nullable().optional(),
});
export const missionInputSchema = z.object({ milestoneKey: z.string().max(40), title: z.string().trim().min(1).max(200), description: z.string().max(2000).optional() });
export const missionUpdateSchema = z.object({ title: z.string().max(200).optional(), description: z.string().max(2000).optional(), done: z.boolean().optional() });
export const jobInputSchema = z.object({
  company: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(120),
  url: z.string().max(1000).nullable().optional(),
  location: z.string().max(120).optional(),
  salary: z.string().max(120).nullable().optional(),
  source: z.string().max(120).nullable().optional(),
  status: z.string().max(20).optional(),
  quality: z.number().int().min(1).max(5).nullable().optional(),
  appliedAt: z.iso.date().nullable().optional(),
  followUpAt: z.iso.date().nullable().optional(),
  notes: z.string().max(10000).optional(),
  interviews: z.array(z.object({ date: z.string().max(20), stage: z.string().max(60), feedback: z.string().max(5000) })).optional(),
  improvements: z.array(z.string().max(200)).max(20).optional(),
  position: z.number().optional(),
});
export const bossInputSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  done: z.boolean().optional(),
  reflection: z.string().max(5000).nullable().optional(),
});
export const monthUpdateSchema = z.object({
  title: z.string().max(80).optional(),
  intention: z.string().max(500).optional(),
  theme: z.string().max(30).optional(),
  bannerArtifactId: z.string().nullable().optional(),
  reflection: z.string().max(5000).nullable().optional(),
  celebrated: z.boolean().optional(),
});
export const bannerRequestSchema = z.object({ prompt: z.string().trim().min(3).max(500) });
export const guideMessageSchema = z.object({
  thread: z.enum(['chat', 'interview', 'english', 'plan']).default('chat'),
  content: z.string().trim().min(1).max(5000),
});
export const adaptInputSchema = z.object({
  easy: z.string().max(1000).default(''),
  hard: z.string().max(1000).default(''),
  enjoyable: z.string().max(1000).default(''),
});
