import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@homelab/db';
import { extractJsonBy } from '@homelab/antigravity';
import {
  ACHIEVEMENTS,
  CAREER_CAMPAIGN,
  DEFAULT_MISSION,
  ENGLISH_ACTIVITIES,
  JOB_APPLICATION_STATUSES,
  MIND_CHALLENGES,
  MISSION_DEADLINE,
  PAUSE_RETURN_MESSAGE,
  REGIONS,
  REGION_IDS,
  SKILL_TREES,
  STARTER_VOCABULARY,
  STARTING_ROUTINE,
  START_XP,
  UNLOCKABLES,
  addDays,
  avatarSchema,
  chapterFor,
  checkAnswer,
  companionLine,
  companionMood,
  companionSchema,
  consistency,
  cumulativeGrowth,
  currentRun,
  dailyChallenge,
  dailyMomentum,
  dayKeyOf,
  daysUntil,
  earnedUnlocks,
  gapBeforeLatest,
  generateDay,
  guidePromptFor,
  levelOf,
  lifeBalance,
  minutesFor,
  needsSmallerTarget,
  newAchievements,
  regionStageOf,
  regionStageProgress,
  sm2Review,
  weekdayOf,
  xpFor,
  zonedPartsAt,
  type Avatar,
  type Companion,
  type CommitmentLike,
  type DaySummary,
  type MoCelebration,
  type MoProfileDto,
  type MoQuestDto,
  type MoTodayDto,
  type MomentumStats,
  type QuestLevel,
  type QuestOptions,
  type QuestSlot,
  type QuestState,
  type Region,
  type adaptInputSchema,
  type bossInputSchema,
  type cardInputSchema,
  type commitmentInputSchema,
  type dayUpdateSchema,
  type jobInputSchema,
  type memoryInputSchema,
  type missionInputSchema,
  type missionUpdateSchema,
  type monthUpdateSchema,
  type onboardingSchema,
  type shieldInputSchema,
  type skillNodeUpdateSchema,
  type speakingInputSchema,
  type updateCommitmentSchema,
  type updateProfileSchema,
  DEFAULT_RESCUE_PLANS,
  DISCOVERY_TRACKS,
  RESET_CATEGORIES,
  fallbackReset,
  hashString,
  nextTopic,
  parseResetActivity,
  rankCategories,
  regionOfCategory,
  resetXp,
  type ResetActivity,
  type ResetCategory,
  type ResetDto,
  type ResetFeeling,
  type ResetHistoryItem,
  type ResetRequest,
  type resetCompleteSchema,
} from '@homelab/shared';
import type { z } from 'zod';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { GuideService } from './guide.service.js';

type Db = PrismaService['client'];

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);

/** The last YYYY-MM-DD of a YYYY-MM month. */
export function monthEnd(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
}
const INTERVIEW_STAGES = new Set(['SCHEDULED', 'TECHNICAL', 'FINAL', 'OFFER']);
const DEFAULT_ZONE = 'Asia/Kolkata';

type ProfileRow = NonNullable<Awaited<ReturnType<Db['moProfile']['findUnique']>>>;
type QuestRow = NonNullable<Awaited<ReturnType<Db['moQuest']['findFirst']>>>;

function toProfileDto(row: ProfileRow): MoProfileDto {
  return {
    identity: row.identity,
    focusAreas: row.focusAreas as Region[],
    ambition: row.ambition,
    freeTime: row.freeTime,
    joys: row.joys,
    reminderStyle: row.reminderStyle,
    yearlyMission: row.yearlyMission,
    missionDeadline: iso(row.missionDeadline),
    avatar: avatarSchema.parse(row.avatar ?? {}),
    companion: companionSchema.parse(row.companion ?? {}),
    preferences: (row.preferences ?? {}) as Record<string, unknown>,
    onboardedAt: iso(row.onboardedAt),
    adaptAskedAt: iso(row.adaptAskedAt),
    createdAt: row.createdAt.toISOString(),
  };
}

function toQuestDto(row: QuestRow): MoQuestDto {
  return {
    id: row.id,
    slot: row.slot as QuestSlot,
    region: row.region as Region,
    title: row.title,
    icon: row.icon,
    options: row.options as unknown as QuestOptions,
    level: (row.level as QuestLevel | null) ?? null,
    state: row.state as QuestState,
    xp: row.xp,
    completedAt: iso(row.completedAt),
    commitmentId: row.commitmentId,
  };
}

/**
 * Momentum (docs/momentum.md). Every query here is scoped by `userId` — a
 * person's adventure is theirs alone, unlike the shared Workboard.
 *
 * XP is an append-only ledger (`MoXpEvent`). A quest changing state writes the
 * *difference* — so a mistaken tap can be undone the same day — but nothing
 * ever subtracts for a day that was missed, and achievements and unlocks,
 * once written, stay.
 */
@Injectable()
export class MomentumService {
  private readonly logger = new Logger(MomentumService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly guide: GuideService,
    private readonly artifacts: ArtifactsService,
    private readonly jobQueue: JobsService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  // ─── Profile and clock ─────────────────────────────────────────────────────

  private async profileRow(userId: string): Promise<ProfileRow> {
    return this.db.moProfile.upsert({ where: { userId }, create: { userId, yearlyMission: DEFAULT_MISSION, missionDeadline: new Date(MISSION_DEADLINE) }, update: {} });
  }

  private zoneOf(profile: ProfileRow): string {
    const zone = (profile.preferences as Record<string, unknown> | null)?.['timezone'];
    if (typeof zone === 'string') {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return zone;
      } catch {
        /* an unknown zone falls back */
      }
    }
    return DEFAULT_ZONE;
  }

  private clock(profile: ProfileRow) {
    const zone = this.zoneOf(profile);
    const now = new Date();
    return { zone, now, today: dayKeyOf(now, zone), hour: zonedPartsAt(now, zone).hour };
  }

  async profile(userId: string): Promise<MoProfileDto> {
    return toProfileDto(await this.profileRow(userId));
  }

  async updateProfile(userId: string, input: z.infer<typeof updateProfileSchema>): Promise<MoProfileDto> {
    const current = await this.profileRow(userId);
    const { avatar, companion, preferences, missionDeadline, ...rest } = input;
    const row = await this.db.moProfile.update({
      where: { userId },
      data: {
        ...rest,
        ...(missionDeadline !== undefined ? { missionDeadline: missionDeadline ? new Date(missionDeadline) : null } : {}),
        ...(avatar ? { avatar: avatarSchema.parse({ ...(current.avatar as object), ...avatar }) as Prisma.InputJsonValue } : {}),
        ...(companion ? { companion: companionSchema.parse({ ...(current.companion as object), ...companion }) as Prisma.InputJsonValue } : {}),
        ...(preferences ? { preferences: { ...(current.preferences as object), ...preferences } as Prisma.InputJsonValue } : {}),
      },
    });
    return toProfileDto(row);
  }

  /**
   * The first adventure: the answers, a starting routine of five small
   * commitments (spec §15), the skill trees, the career campaign and a first
   * deck of words. Re-running it never duplicates what is already there.
   */
  async onboard(userId: string, input: z.infer<typeof onboardingSchema>, timezone?: string): Promise<MoTodayDto> {
    const current = await this.profileRow(userId);
    await this.db.moProfile.update({
      where: { userId },
      data: {
        identity: input.identity,
        focusAreas: input.focusAreas,
        ambition: input.ambition,
        freeTime: input.freeTime,
        joys: input.joys,
        reminderStyle: input.reminderStyle,
        yearlyMission: input.yearlyMission?.trim() || current.yearlyMission || DEFAULT_MISSION,
        avatar: avatarSchema.parse({ ...(current.avatar as object), ...(input.avatar ?? {}) }) as Prisma.InputJsonValue,
        companion: companionSchema.parse({ ...(current.companion as object), ...(input.companion ?? {}) }) as Prisma.InputJsonValue,
        preferences: { ...(current.preferences as object), ...(timezone ? { timezone } : {}) } as Prisma.InputJsonValue,
        onboardedAt: current.onboardedAt ?? new Date(),
      },
    });
    if ((await this.db.moCommitment.count({ where: { userId } })) === 0) {
      await this.db.moCommitment.createMany({
        data: STARTING_ROUTINE.map((seed, index) => ({
          userId,
          region: seed.region,
          name: seed.name,
          icon: seed.icon,
          easy: seed.easy.text,
          normal: seed.normal.text,
          challenge: seed.challenge.text,
          easyMinutes: seed.easy.minutes,
          normalMinutes: seed.normal.minutes,
          challengeMinutes: seed.challenge.minutes,
          days: seed.days,
          slot: seed.slot,
          position: index * 1024,
        })),
      });
    }
    await this.seedSkillTrees(userId);
    await this.seedCampaign(userId);
    if ((await this.db.moCard.count({ where: { userId } })) === 0) {
      await this.db.moCard.createMany({ data: STARTER_VOCABULARY.map((word) => ({ userId, deck: 'english', front: word.front, back: word.back, example: word.example })) });
    }
    // Today's quests are made from the routine just seeded; an empty day made
    // before onboarding is replaced.
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const day = await this.db.moDay.findUnique({ where: { userId_date: { userId, date: today } }, include: { quests: true } });
    if (day && day.quests.every((quest) => quest.state === 'OPEN')) await this.db.moQuest.deleteMany({ where: { dayId: day.id } });
    return this.today(userId);
  }

  private async seedSkillTrees(userId: string) {
    if ((await this.db.moSkillNode.count({ where: { userId } })) > 0) return;
    const data = Object.entries(SKILL_TREES).flatMap(([tree, spec]) =>
      spec.nodes.map((node, index) => ({
        userId,
        tree,
        key: node.key,
        parentKey: node.parentKey,
        name: node.name,
        description: node.description,
        project: node.project,
        status: node.parentKey ? 'locked' : 'learning',
        position: index * 1024,
      })),
    );
    await this.db.moSkillNode.createMany({ data, skipDuplicates: true });
  }

  private async seedCampaign(userId: string) {
    if ((await this.db.moMission.count({ where: { userId } })) > 0) return;
    await this.db.moMission.createMany({
      data: CAREER_CAMPAIGN.flatMap((milestone) => milestone.missions.map((title, index) => ({ userId, milestoneKey: milestone.key, title, position: index * 1024 }))),
    });
  }

  // ─── XP, achievements, celebration ─────────────────────────────────────────

  private async xpByRegion(userId: string): Promise<Record<Region, number>> {
    const rows = await this.db.moXpEvent.groupBy({ by: ['region'], where: { userId }, _sum: { amount: true } });
    const totals = Object.fromEntries(REGION_IDS.map((region) => [region, 0])) as Record<Region, number>;
    for (const row of rows) if (row.region in totals) totals[row.region as Region] = Math.max(0, row._sum.amount ?? 0);
    return totals;
  }

  private async award(userId: string, region: Region, amount: number, source: string, refId?: string | null, note?: string) {
    if (amount === 0) return;
    await this.db.moXpEvent.create({ data: { userId, region, amount, source, refId: refId ?? null, note: note ?? null } });
  }

  /** Award once per (source, refId) — a second press of "done" is not a second reward. */
  private async awardOnce(userId: string, region: Region, amount: number, source: string, refId: string, note?: string): Promise<boolean> {
    const existing = await this.db.moXpEvent.findFirst({ where: { userId, source, refId }, select: { id: true } });
    if (existing) return false;
    await this.award(userId, region, amount, source, refId, note);
    return true;
  }

  async stats(userId: string): Promise<MomentumStats> {
    const [quests, meditations, speaking, portfolio, bosses, memories, jobs, challenges, pauses, regionXp] = await Promise.all([
      this.db.moQuest.findMany({
        where: { userId, state: { in: ['DONE', 'STARTED'] } },
        select: { region: true, state: true, level: true, options: true, slot: true, day: { select: { date: true } } },
      }),
      this.db.moMeditation.count({ where: { userId } }),
      this.db.moSpeaking.count({ where: { userId } }),
      this.db.moMission.count({ where: { userId, milestoneKey: 'portfolio', doneAt: { not: null } } }),
      this.db.moBossBattle.count({ where: { userId, doneAt: { not: null } } }),
      this.db.moMemory.count({ where: { userId } }),
      this.db.moJobApplication.findMany({ where: { userId }, select: { status: true } }),
      this.db.moChallengeDone.findMany({ where: { userId }, select: { date: true, key: true } }),
      this.db.moPauseLog.count({ where: { userId } }),
      this.xpByRegion(userId),
    ]);
    const resets = await this.db.moReset.findMany({ where: { userId, completedAt: { not: null } }, select: { topic: true, category: true, minutes: true } });
    const done = quests.filter((quest) => quest.state === 'DONE');
    let learningMinutes = 0;
    for (const quest of quests) {
      if (quest.region !== 'KNOWLEDGE' && quest.region !== 'CAREER') continue;
      const options = quest.options as unknown as QuestOptions;
      learningMinutes += quest.state === 'DONE' ? minutesFor(options, (quest.level as QuestLevel | null) ?? 'NORMAL') : Math.min(options.easy.minutes, 5);
    }
    const movementDays = new Set(done.filter((quest) => quest.region === 'STRENGTH').map((quest) => quest.day.date)).size;
    const knowledgeDays = new Set([
      ...quests.filter((quest) => quest.region === 'KNOWLEDGE').map((quest) => quest.day.date),
      ...challenges.map((challenge) => challenge.date),
    ]).size;
    const activeDays = quests.map((quest) => quest.day.date);
    const totalXp = Object.values(regionXp).reduce((sum, value) => sum + value, 0);
    return {
      questsDone: done.length,
      meditations,
      learningMinutes,
      movementDays,
      speakingSessions: speaking,
      portfolioMissionsDone: portfolio,
      careerQuestsDone: done.filter((quest) => quest.region === 'CAREER').length,
      bossBattlesDone: bosses,
      knowledgeDays,
      memories,
      jobApplications: jobs.length,
      interviews: jobs.filter((job) => INTERVIEW_STAGES.has(job.status)).length,
      returnedAfterGap: gapBeforeLatest(activeDays),
      level: levelOf(totalXp).level,
      challengesDone: challenges.length,
      pauses,
      resetsDone: resets.length,
      topicsExplored: new Set(resets.filter((reset) => reset.category === 'learn' && reset.topic).map((reset) => reset.topic!.toLowerCase())).size,
    };
  }

  /**
   * Compare before and after an award and say what is worth celebrating:
   * XP, a level, a region's new stage, achievements and unlocks — written
   * once, never taken back.
   */
  private async celebrate(userId: string, before: Record<Region, number>, xp: number, region: Region | null): Promise<MoCelebration> {
    const after = await this.xpByRegion(userId);
    const totalBefore = Object.values(before).reduce((sum, value) => sum + value, 0);
    const totalAfter = Object.values(after).reduce((sum, value) => sum + value, 0);
    const levelBefore = levelOf(totalBefore);
    const level = levelOf(totalAfter);
    const stats = await this.stats(userId);
    const unlocked = await this.db.moAchievement.findMany({ where: { userId }, select: { key: true } });
    const fresh = newAchievements(stats, unlocked.map((row) => row.key));
    if (fresh.length) {
      await this.db.moAchievement.createMany({ data: fresh.map((achievement) => ({ userId, key: achievement.key })), skipDuplicates: true });
    }
    const allAchievements = [...unlocked.map((row) => row.key), ...fresh.map((achievement) => achievement.key)];
    const items = earnedUnlocks(level.level, allAchievements);
    const haveItems = new Set((await this.db.moUnlock.findMany({ where: { userId }, select: { item: true } })).map((row) => row.item));
    const newItems = items.filter((item) => !haveItems.has(item));
    if (newItems.length) await this.db.moUnlock.createMany({ data: newItems.map((item) => ({ userId, item })), skipDuplicates: true });

    const stageBefore = region ? regionStageOf(before[region]) : 0;
    const stageAfter = region ? regionStageOf(after[region]) : 0;
    const leveledUp = level.level > levelBefore.level;
    const regionStageUp = region && stageAfter > stageBefore ? { region, stage: stageAfter } : null;
    const message = leveledUp
      ? `Level ${level.level} — ${level.title}. Your practice is adding up.`
      : regionStageUp
        ? `${REGIONS[regionStageUp.region].name} grew: ${REGIONS[regionStageUp.region].stages[regionStageUp.stage]}.`
        : fresh.length
          ? `Achievement: ${fresh[0]!.title}.`
          : xp > 0
            ? `+${xp} XP`
            : 'Saved.';
    return {
      xp,
      level,
      leveledUp,
      regionStageUp,
      achievements: fresh.map((achievement) => ({ key: achievement.key, title: achievement.title, icon: achievement.icon, description: achievement.description })),
      unlocks: newItems.map((key) => {
        const spec = UNLOCKABLES.find((item) => item.key === key)!;
        return { key, name: spec.name, kind: spec.kind };
      }),
      message,
    };
  }

  /** Award, then celebrate — the shape every XP-earning endpoint returns. */
  private async earn(userId: string, region: Region, amount: number, source: string, refId: string | null, once = false): Promise<MoCelebration> {
    const before = await this.xpByRegion(userId);
    const awarded = once && refId ? await this.awardOnce(userId, region, amount, source, refId) : (await this.award(userId, region, amount, source, refId), true);
    return this.celebrate(userId, before, awarded ? amount : 0, region);
  }

  // ─── Today ─────────────────────────────────────────────────────────────────

  private async ensureDay(userId: string, date: string, create: boolean) {
    const existing = await this.db.moDay.findUnique({ where: { userId_date: { userId, date } }, include: { quests: { orderBy: { position: 'asc' } } } });
    if (existing && (existing.quests.length > 0 || !create)) return existing;
    const day = existing ?? (await this.db.moDay.create({ data: { userId, date }, include: { quests: true } }));
    if (!create) return day;
    const commitments = (await this.db.moCommitment.findMany({ where: { userId, active: true } })) as CommitmentLike[];
    if (commitments.length === 0) return day;
    const drafts = generateDay(commitments, date, userId);
    await this.db.moQuest.createMany({
      data: drafts.map((draft) => ({
        dayId: day.id,
        userId,
        commitmentId: draft.commitmentId,
        slot: draft.slot,
        region: draft.region,
        title: draft.title,
        icon: draft.icon,
        options: draft.options as unknown as Prisma.InputJsonValue,
        position: draft.position,
      })),
    });
    return this.db.moDay.findUniqueOrThrow({ where: { id: day.id }, include: { quests: { orderBy: { position: 'asc' } } } });
  }

  async daySummaries(userId: string, from: string, to: string): Promise<DaySummary[]> {
    const days = await this.db.moDay.findMany({ where: { userId, date: { gte: from, lte: to } }, include: { quests: true }, orderBy: { date: 'asc' } });
    return days.map((day) => {
      const owed = day.quests.filter((quest) => quest.slot !== 'BONUS');
      return {
        date: day.date,
        isRest: day.isRest,
        scheduled: owed.length,
        done: owed.filter((quest) => quest.state === 'DONE').length,
        started: owed.filter((quest) => quest.state === 'STARTED').length,
        bonusDone: day.quests.some((quest) => quest.slot === 'BONUS' && quest.state === 'DONE'),
        xp: day.quests.reduce((sum, quest) => sum + quest.xp, 0),
        icons: day.quests.filter((quest) => quest.state !== 'OPEN').map((quest) => quest.icon),
      };
    });
  }

  /** A commitment missed three of its last five scheduled days — an offer to make it smaller. */
  private async adaptOffer(userId: string, today: string, preferences: Record<string, unknown>) {
    const since = addDays(today, -21);
    const quests = await this.db.moQuest.findMany({
      where: { userId, commitmentId: { not: null }, day: { date: { gte: since, lt: today }, isRest: false } },
      select: { commitmentId: true, state: true, title: true, day: { select: { date: true } } },
      orderBy: { day: { date: 'asc' } },
    });
    const dismissed = (preferences['adaptDismissed'] ?? {}) as Record<string, string>;
    const byCommitment = new Map<string, { title: string; states: ('done' | 'started' | 'missed')[] }>();
    for (const quest of quests) {
      const entry = byCommitment.get(quest.commitmentId!) ?? { title: quest.title, states: [] };
      entry.states.push(quest.state === 'DONE' ? 'done' : quest.state === 'STARTED' ? 'started' : 'missed');
      byCommitment.set(quest.commitmentId!, entry);
    }
    for (const [commitmentId, entry] of byCommitment) {
      const dismissedOn = dismissed[commitmentId];
      if (dismissedOn && dismissedOn >= addDays(today, -7)) continue;
      if (needsSmallerTarget(entry.states)) return { commitmentId, name: entry.title };
    }
    return null;
  }

  async today(userId: string): Promise<MoTodayDto> {
    const profile = await this.profileRow(userId);
    const { now, today, hour } = this.clock(profile);
    const day = await this.ensureDay(userId, today, !!profile.onboardedAt);
    const [regionXp, summaries, challengeDone, unlocked] = await Promise.all([
      this.xpByRegion(userId),
      this.daySummaries(userId, addDays(today, -400), today),
      this.db.moChallengeDone.findUnique({ where: { userId_key_date: { userId, key: dailyChallenge(today).key, date: today } } }),
      this.db.moUnlock.findMany({ where: { userId }, select: { item: true } }),
    ]);
    const preferences = (profile.preferences ?? {}) as Record<string, unknown>;
    const quests = day.quests.map(toQuestDto);
    const owed = quests.filter((quest) => quest.slot !== 'BONUS');
    const doneToday = owed.filter((quest) => quest.state === 'DONE').length;
    const startedToday = owed.filter((quest) => quest.state === 'STARTED').length;
    const total = Object.values(regionXp).reduce((sum, value) => sum + value, 0);
    const companion = companionSchema.parse(profile.companion ?? {});
    const mood = companionMood({ doneToday, startedToday, allDone: owed.length > 0 && doneToday === owed.length, hour });
    const challenge = dailyChallenge(today);
    const chapter = chapterFor(today.slice(0, 7));
    const onboarded = profile.onboardedAt;
    return {
      date: today,
      hour,
      profile: toProfileDto(profile),
      day: { isRest: day.isRest, mattersMost: day.mattersMost, proudOf: day.proudOf, journal: day.journal, mood: day.mood },
      quests,
      level: levelOf(total),
      regions: REGION_IDS.map((region) => ({ region, xp: regionXp[region], stage: regionStageOf(regionXp[region]), progress: regionStageProgress(regionXp[region]) })),
      run: currentRun(summaries, today),
      companion: { mood, line: companionLine(mood, companion.name) },
      guidePrompt: guidePromptFor(hour, weekdayOf(today)),
      adapt: onboarded ? await this.adaptOffer(userId, today, preferences) : null,
      checkInDue: !!onboarded && !profile.adaptAskedAt && now.getTime() - onboarded.getTime() >= 14 * 86_400_000,
      challenge: {
        key: challenge.key,
        kind: challenge.kind,
        prompt: challenge.prompt,
        choices: challenge.choices ?? null,
        done: challengeDone ? { correct: challengeDone.correct, answer: challengeDone.answer } : null,
      },
      daysToMission: profile.missionDeadline ? daysUntil(profile.missionDeadline, now) : null,
      chapter: { month: chapter.month, title: chapter.title, focus: chapter.focus },
      unlocked: unlocked.map((row) => row.item),
    };
  }

  async updateQuest(userId: string, id: string, input: { level?: QuestLevel; state: QuestState }): Promise<{ quest: MoQuestDto; celebration: MoCelebration }> {
    const quest = await this.db.moQuest.findFirst({ where: { id, userId } });
    if (!quest) throw new NotFoundException('No such quest');
    const options = quest.options as unknown as QuestOptions;
    const level = input.level ?? (quest.level as QuestLevel | null) ?? 'NORMAL';
    const xp = input.state === 'DONE' ? xpFor(level, minutesFor(options, level), quest.slot as QuestSlot) : input.state === 'STARTED' ? START_XP : 0;
    const before = await this.xpByRegion(userId);
    const updated = await this.db.moQuest.update({
      where: { id },
      data: { level: input.state === 'OPEN' ? null : level, state: input.state, xp, completedAt: input.state === 'OPEN' ? null : (quest.completedAt ?? new Date()) },
    });
    // The difference, so a mistaken tap undoes cleanly the same day.
    await this.award(userId, quest.region as Region, xp - quest.xp, 'quest', id);
    const celebration = await this.celebrate(userId, before, Math.max(0, xp - quest.xp), quest.region as Region);
    if (input.state === 'STARTED') celebration.message = `You started — that counts. +${START_XP} XP`;
    return { quest: toQuestDto(updated), celebration };
  }

  async updateDay(userId: string, date: string, input: z.infer<typeof dayUpdateSchema>) {
    await this.db.moDay.upsert({ where: { userId_date: { userId, date } }, create: { userId, date, ...input }, update: input });
    return { saved: true };
  }

  async refreshToday(userId: string) {
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const day = await this.db.moDay.findUnique({ where: { userId_date: { userId, date: today } }, include: { quests: true } });
    if (day) {
      const commitments = (await this.db.moCommitment.findMany({ where: { userId, active: true } })) as CommitmentLike[];
      const present = new Set(day.quests.map((quest) => quest.commitmentId));
      const drafts = generateDay(commitments, today, userId).filter((draft) => draft.commitmentId && !present.has(draft.commitmentId));
      if (drafts.length) {
        await this.db.moQuest.createMany({
          data: drafts.map((draft, index) => ({
            dayId: day.id,
            userId,
            commitmentId: draft.commitmentId,
            slot: day.quests.some((quest) => quest.slot === 'MAIN') ? 'SIDE' : draft.slot,
            region: draft.region,
            title: draft.title,
            icon: draft.icon,
            options: draft.options as unknown as Prisma.InputJsonValue,
            position: day.quests.length + index,
          })),
        });
      }
    }
    return this.today(userId);
  }

  // ─── Commitments ───────────────────────────────────────────────────────────

  async commitments(userId: string) {
    return this.db.moCommitment.findMany({ where: { userId }, orderBy: [{ active: 'desc' }, { position: 'asc' }] });
  }

  async createCommitment(userId: string, input: z.infer<typeof commitmentInputSchema>) {
    const last = await this.db.moCommitment.findFirst({ where: { userId }, orderBy: { position: 'desc' }, select: { position: true } });
    const row = await this.db.moCommitment.create({
      data: {
        userId,
        region: input.region,
        name: input.name,
        icon: input.icon,
        easy: input.easy.text,
        normal: input.normal.text,
        challenge: input.challenge.text,
        easyMinutes: input.easy.minutes,
        normalMinutes: input.normal.minutes,
        challengeMinutes: input.challenge.minutes,
        days: input.days,
        slot: input.slot,
        active: input.active ?? true,
        position: (last?.position ?? 0) + 1024,
      },
    });
    if (input.slot === 'main') await this.db.moCommitment.updateMany({ where: { userId, id: { not: row.id }, slot: 'main' }, data: { slot: 'side' } });
    await this.refreshToday(userId);
    return row;
  }

  async updateCommitment(userId: string, id: string, input: z.infer<typeof updateCommitmentSchema>) {
    const existing = await this.db.moCommitment.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('No such commitment');
    const { easy, normal, challenge, ...rest } = input;
    const row = await this.db.moCommitment.update({
      where: { id },
      data: {
        ...rest,
        ...(easy ? { easy: easy.text, easyMinutes: easy.minutes } : {}),
        ...(normal ? { normal: normal.text, normalMinutes: normal.minutes } : {}),
        ...(challenge ? { challenge: challenge.text, challengeMinutes: challenge.minutes } : {}),
      },
    });
    if (input.slot === 'main') await this.db.moCommitment.updateMany({ where: { userId, id: { not: id }, slot: 'main' }, data: { slot: 'side' } });
    // Today's open quest for it takes the new wording.
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    await this.db.moQuest.updateMany({
      where: { userId, commitmentId: id, state: 'OPEN', day: { date: today } },
      data: {
        title: row.name,
        icon: row.icon,
        options: {
          easy: { text: row.easy, minutes: row.easyMinutes },
          normal: { text: row.normal, minutes: row.normalMinutes },
          challenge: { text: row.challenge, minutes: row.challengeMinutes },
        },
      },
    });
    return row;
  }

  async deleteCommitment(userId: string, id: string) {
    const existing = await this.db.moCommitment.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('No such commitment');
    // Past quests keep their history; only today's untouched quest goes.
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    await this.db.moQuest.deleteMany({ where: { userId, commitmentId: id, state: 'OPEN', day: { date: today } } });
    await this.db.moCommitment.delete({ where: { id } });
    return { deleted: true };
  }

  async dismissAdapt(userId: string, commitmentId: string) {
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const preferences = (profile.preferences ?? {}) as Record<string, unknown>;
    const dismissed = { ...((preferences['adaptDismissed'] ?? {}) as Record<string, string>), [commitmentId]: today };
    await this.db.moProfile.update({ where: { userId }, data: { preferences: { ...preferences, adaptDismissed: dismissed } as Prisma.InputJsonValue } });
    return { dismissed: true };
  }

  /** The two-week check-in (spec §15): what is easy, hard, enjoyable — and the Guide's suggestions. */
  async checkIn(userId: string, input: z.infer<typeof adaptInputSchema>) {
    const profile = await this.profileRow(userId);
    const preferences = (profile.preferences ?? {}) as Record<string, unknown>;
    await this.db.moProfile.update({
      where: { userId },
      data: { adaptAskedAt: new Date(), preferences: { ...preferences, checkIn: { ...input, at: new Date().toISOString() } } as Prisma.InputJsonValue },
    });
    const context = await this.guideContext(userId);
    const answer = await this.guide.once(
      context,
      `Two weeks in. Easy so far: ${input.easy || '—'}. Difficult: ${input.hard || '—'}. Enjoyable: ${input.enjoyable || '—'}. Suggest at most three small adjustments to my routine — smaller targets, different times, or something to add. Keep it short.`,
      `momentum-${userId}`,
    );
    await this.db.moGuideMessage.createMany({
      data: [
        { userId, thread: 'plan', role: 'user', content: `Two-week check-in — easy: ${input.easy}; hard: ${input.hard}; enjoyable: ${input.enjoyable}` },
        { userId, thread: 'plan', role: 'guide', content: answer.text },
      ],
    });
    return { reply: answer.text, ok: answer.ok };
  }

  // ─── Days and calendar ─────────────────────────────────────────────────────

  async calendar(userId: string, month: string) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new BadRequestException('Month is YYYY-MM');
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const first = `${month}-01`;
    const end = monthEnd(month);
    const [summaries, memories, bosses, monthRow, days] = await Promise.all([
      this.daySummaries(userId, first, end),
      this.db.moMemory.findMany({ where: { userId, date: { gte: first, lte: end } }, orderBy: { date: 'asc' } }),
      this.db.moBossBattle.findMany({ where: { userId, month } }),
      this.month(userId, month),
      this.db.moDay.findMany({ where: { userId, date: { gte: first, lte: end } }, select: { date: true, journal: true, proudOf: true, mattersMost: true, mood: true } }),
    ]);
    return {
      today,
      month: monthRow,
      days: summaries,
      notes: days.filter((day) => day.journal || day.proudOf || day.mattersMost),
      memories: memories.map((memory) => ({ ...memory, createdAt: memory.createdAt.toISOString() })),
      bosses: bosses.map((boss) => ({ ...boss, doneAt: iso(boss.doneAt), createdAt: boss.createdAt.toISOString() })),
    };
  }

  async dayDetail(userId: string, date: string) {
    const day = await this.db.moDay.findUnique({ where: { userId_date: { userId, date } }, include: { quests: { orderBy: { position: 'asc' } } } });
    const [memories, meditations, achievements, xp] = await Promise.all([
      this.db.moMemory.findMany({ where: { userId, date } }),
      this.db.moMeditation.findMany({ where: { userId, completedAt: { gte: new Date(`${date}T00:00:00Z`), lt: new Date(`${addDays(date, 1)}T00:00:00Z`) } } }),
      this.db.moAchievement.findMany({ where: { userId, unlockedAt: { gte: new Date(`${date}T00:00:00Z`), lt: new Date(`${addDays(date, 1)}T00:00:00Z`) } } }),
      this.db.moXpEvent.aggregate({ where: { userId, createdAt: { gte: new Date(`${date}T00:00:00Z`), lt: new Date(`${addDays(date, 1)}T00:00:00Z`) } }, _sum: { amount: true } }),
    ]);
    return {
      date,
      day: day ? { isRest: day.isRest, mattersMost: day.mattersMost, proudOf: day.proudOf, journal: day.journal, mood: day.mood } : null,
      quests: day?.quests.map(toQuestDto) ?? [],
      memories,
      meditations: meditations.map((meditation) => ({ kind: meditation.kind, minutes: meditation.minutes })),
      achievements: achievements.map((row) => ACHIEVEMENTS.find((spec) => spec.key === row.key)).filter(Boolean).map((spec) => ({ key: spec!.key, title: spec!.title, icon: spec!.icon })),
      xp: Math.max(0, xp._sum.amount ?? 0),
    };
  }

  async month(userId: string, month: string) {
    const chapter = chapterFor(month);
    let row = await this.db.moMonth.upsert({
      where: { userId_month: { userId, month } },
      create: { userId, month, title: chapter.title, intention: chapter.focus, theme: chapter.theme },
      update: {},
    });
    // A banner Job that finished since the last read is taken up now.
    if (row.bannerJobId && !row.bannerArtifactId) {
      const job = await this.db.job.findUnique({ where: { id: row.bannerJobId }, select: { status: true, output: true } });
      const artifactId = (job?.output as { file?: { artifactId?: string } } | null)?.file?.artifactId;
      if (job?.status === 'COMPLETED' && artifactId) {
        await this.artifacts.keep([artifactId], true, 'momentum').catch(() => undefined);
        row = await this.db.moMonth.update({ where: { id: row.id }, data: { bannerArtifactId: artifactId, bannerJobId: null } });
      } else if (job && (job.status === 'FAILED' || job.status === 'CANCELLED')) {
        row = await this.db.moMonth.update({ where: { id: row.id }, data: { bannerJobId: null } });
      }
    }
    return { ...row, celebratedAt: iso(row.celebratedAt), chapter: { title: chapter.title, focus: chapter.focus, boss: chapter.boss } };
  }

  async updateMonth(userId: string, month: string, input: z.infer<typeof monthUpdateSchema>) {
    await this.month(userId, month);
    const { celebrated, bannerArtifactId, ...rest } = input;
    if (bannerArtifactId) await this.artifacts.keep([bannerArtifactId], true, 'momentum').catch(() => undefined);
    await this.db.moMonth.update({
      where: { userId_month: { userId, month } },
      data: { ...rest, ...(bannerArtifactId !== undefined ? { bannerArtifactId } : {}), ...(celebrated ? { celebratedAt: new Date() } : {}) },
    });
    return this.month(userId, month);
  }

  /** "Generate an illustration": an ordinary `image.generate` Job, read back on the next visit. */
  async generateBanner(userId: string, month: string, prompt: string) {
    await this.month(userId, month);
    const job = await this.jobQueue.create({ toolId: 'image.generate', input: { prompt: `${prompt}. Wide illustrated banner, soft light, no text.`, aspect: '16:9' } }, userId);
    await this.db.moMonth.update({ where: { userId_month: { userId, month } }, data: { bannerJobId: job.id } });
    return this.month(userId, month);
  }

  /** The end-of-month celebration poster: what the month held, private notes left out. */
  async monthSummary(userId: string, month: string) {
    const first = `${month}-01`;
    const end = monthEnd(month);
    const nextMonth = addDays(end, 1).slice(0, 7);
    const range = { gte: new Date(`${first}T00:00:00Z`), lt: new Date(`${nextMonth}-01T00:00:00Z`) };
    const [summaries, xpRows, xpBefore, meditations, memories, achievements, bosses, missions, monthRow] = await Promise.all([
      this.daySummaries(userId, first, end),
      this.db.moXpEvent.groupBy({ by: ['region'], where: { userId, createdAt: range }, _sum: { amount: true } }),
      this.db.moXpEvent.aggregate({ where: { userId, createdAt: { lt: range.gte } }, _sum: { amount: true } }),
      this.db.moMeditation.aggregate({ where: { userId, completedAt: range }, _count: true, _sum: { minutes: true } }),
      this.db.moMemory.findMany({ where: { userId, date: { gte: first, lte: end } }, orderBy: { date: 'asc' } }),
      this.db.moAchievement.findMany({ where: { userId, unlockedAt: range } }),
      this.db.moBossBattle.findMany({ where: { userId, month } }),
      this.db.moMission.count({ where: { userId, doneAt: range } }),
      this.month(userId, month),
    ]);
    const regionXp = Object.fromEntries(REGION_IDS.map((region) => [region, Math.max(0, xpRows.find((row) => row.region === region)?._sum.amount ?? 0)])) as Record<Region, number>;
    const gained = Object.values(regionXp).reduce((sum, value) => sum + value, 0);
    const startXp = Math.max(0, xpBefore._sum.amount ?? 0);
    const next = chapterFor(nextMonth);
    return {
      month,
      title: monthRow.title,
      intention: monthRow.intention,
      theme: monthRow.theme,
      bannerArtifactId: monthRow.bannerArtifactId,
      reflection: monthRow.reflection,
      celebratedAt: monthRow.celebratedAt,
      xpGained: gained,
      regionXp,
      levelStart: levelOf(startXp),
      levelEnd: levelOf(startXp + gained),
      activeDays: summaries.filter((day) => day.done + day.started > 0).length,
      questsDone: summaries.reduce((sum, day) => sum + day.done, 0),
      restDays: summaries.filter((day) => day.isRest).length,
      meditations: { count: meditations._count, minutes: meditations._sum.minutes ?? 0 },
      memories: memories.map((memory) => ({ id: memory.id, date: memory.date, title: memory.title, place: memory.place, category: memory.category, artifactId: memory.artifactId })),
      achievements: achievements.map((row) => ACHIEVEMENTS.find((spec) => spec.key === row.key)).filter(Boolean).map((spec) => ({ key: spec!.key, title: spec!.title, icon: spec!.icon })),
      bosses: bosses.map((boss) => ({ title: boss.title, done: !!boss.doneAt })),
      missionsDone: missions,
      consistency: consistency(summaries, 'month', end)[0]?.percent ?? null,
      next: { month: nextMonth, title: next.title, focus: next.focus, boss: next.boss },
    };
  }

  // ─── Progress, world, achievements ─────────────────────────────────────────

  async progress(userId: string, days: number) {
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const from = addDays(today, -(days - 1));
    const [summaries, events, recent, totals] = await Promise.all([
      this.daySummaries(userId, from, today),
      this.db.moXpEvent.findMany({ where: { userId }, select: { createdAt: true, amount: true, region: true } }),
      this.db.moXpEvent.groupBy({ by: ['region'], where: { userId, createdAt: { gte: new Date(`${addDays(today, -29)}T00:00:00Z`) } }, _sum: { amount: true } }),
      this.xpByRegion(userId),
    ]);
    const filled: DaySummary[] = [];
    const byDate = new Map(summaries.map((summary) => [summary.date, summary]));
    for (let day = from; day <= today; day = addDays(day, 1)) {
      filled.push(byDate.get(day) ?? { date: day, isRest: false, scheduled: 0, done: 0, started: 0, bonusDone: false, xp: 0, icons: [] });
    }
    const recentXp = Object.fromEntries(recent.map((row) => [row.region, Math.max(0, row._sum.amount ?? 0)])) as Partial<Record<Region, number>>;
    return {
      today,
      momentum: dailyMomentum(filled, today),
      growth: cumulativeGrowth(events.map((event) => ({ createdAt: event.createdAt.toISOString(), amount: event.amount, region: event.region })), from, today),
      weeks: consistency(filled, 'week', today),
      months: consistency(await this.daySummaries(userId, addDays(today, -365), today), 'month', today),
      balance: lifeBalance(recentXp),
      recentXp,
      totals,
      level: levelOf(Object.values(totals).reduce((sum, value) => sum + value, 0)),
      run: currentRun(filled, today),
      days: filled,
    };
  }

  async achievements(userId: string) {
    const [rows, unlocks, stats] = await Promise.all([
      this.db.moAchievement.findMany({ where: { userId } }),
      this.db.moUnlock.findMany({ where: { userId } }),
      this.stats(userId),
    ]);
    const unlockedAt = new Map(rows.map((row) => [row.key, row.unlockedAt.toISOString()]));
    return {
      achievements: ACHIEVEMENTS.map((spec) => ({ key: spec.key, title: spec.title, description: spec.description, icon: spec.icon, unlockedAt: unlockedAt.get(spec.key) ?? null })),
      unlocks: UNLOCKABLES.map((item) => ({ ...item, unlocked: unlocks.some((row) => row.item === item.key) })),
      stats,
    };
  }

  // ─── Mind ──────────────────────────────────────────────────────────────────

  async logMeditation(userId: string, kind: string, minutes: number) {
    await this.db.moMeditation.create({ data: { userId, kind, minutes } });
    const count = await this.db.moMeditation.count({ where: { userId } });
    return { celebration: await this.earn(userId, 'MIND', 5 + Math.min(minutes, 60) * 2, 'meditation', null), sessions: count };
  }

  async meditationHistory(userId: string) {
    const rows = await this.db.moMeditation.findMany({ where: { userId }, orderBy: { completedAt: 'desc' }, take: 60 });
    const first = await this.db.moMeditation.findFirst({ where: { userId }, orderBy: { completedAt: 'asc' } });
    const dayIndex = first ? Math.floor((Date.now() - first.completedAt.getTime()) / 86_400_000) : 0;
    return {
      sessions: rows.map((row) => ({ kind: row.kind, minutes: row.minutes, completedAt: row.completedAt.toISOString() })),
      total: await this.db.moMeditation.count({ where: { userId } }),
      totalMinutes: (await this.db.moMeditation.aggregate({ where: { userId }, _sum: { minutes: true } }))._sum.minutes ?? 0,
      dayIndex,
    };
  }

  /** Pause & Choose: kept privately, never scored — choosing is not a points game. */
  async logPause(userId: string, feelings: string[], action?: string) {
    await this.db.moPauseLog.create({ data: { userId, feelings, action: action ?? null } });
    const before = await this.xpByRegion(userId);
    const celebration = await this.celebrate(userId, before, 0, null);
    return { message: PAUSE_RETURN_MESSAGE, achievements: celebration.achievements };
  }

  async shields(userId: string) {
    return this.db.moFocusShield.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
  }

  async createShield(userId: string, input: z.infer<typeof shieldInputSchema>) {
    return this.db.moFocusShield.create({ data: { userId, ...input, active: input.active ?? true } });
  }

  async updateShield(userId: string, id: string, input: Partial<z.infer<typeof shieldInputSchema>>) {
    const existing = await this.db.moFocusShield.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('No such shield');
    return this.db.moFocusShield.update({ where: { id }, data: input });
  }

  async deleteShield(userId: string, id: string) {
    await this.db.moFocusShield.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  /** Today's knowledge challenge, or a mind challenge marked done. Once a day each. */
  async answerChallenge(userId: string, key: string, answer: string | undefined) {
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const existing = await this.db.moChallengeDone.findUnique({ where: { userId_key_date: { userId, key, date: today } } });
    if (existing) return { correct: existing.correct, already: true, celebration: null as MoCelebration | null, explanation: null as string | null, answer: null as string | null };
    const mind = MIND_CHALLENGES.find((challenge) => challenge.key === key);
    if (mind) {
      await this.db.moChallengeDone.create({ data: { userId, key, date: today } });
      return { correct: null, already: false, celebration: await this.earn(userId, 'MIND', 20, 'mind-challenge', `${key}:${today}`, true), explanation: null, answer: null };
    }
    const challenge = dailyChallenge(today);
    if (challenge.key !== key) throw new BadRequestException("That is not today's challenge.");
    const correct = checkAnswer(challenge, answer ?? '');
    await this.db.moChallengeDone.create({ data: { userId, key, date: today, answer: answer ?? null, correct } });
    // Trying is rewarded; knowing is rewarded more.
    const celebration = await this.earn(userId, 'KNOWLEDGE', correct ? 15 : 5, 'challenge', `${key}:${today}`, true);
    return { correct, already: false, celebration, explanation: challenge.explanation, answer: challenge.answer };
  }

  async challengesDone(userId: string) {
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    const rows = await this.db.moChallengeDone.findMany({ where: { userId, date: { gte: addDays(today, -30) } }, orderBy: { at: 'desc' } });
    return rows.map((row) => ({ key: row.key, date: row.date, correct: row.correct }));
  }

  // ─── Learning ──────────────────────────────────────────────────────────────

  async skillTree(userId: string) {
    await this.seedSkillTrees(userId);
    const nodes = await this.db.moSkillNode.findMany({ where: { userId }, orderBy: [{ tree: 'asc' }, { position: 'asc' }] });
    return nodes.map((node) => ({ ...node, revisionDueAt: iso(node.revisionDueAt) }));
  }

  /** Finishing a node unlocks its children and is a milestone worth real XP. */
  async updateSkillNode(userId: string, id: string, input: z.infer<typeof skillNodeUpdateSchema>) {
    const node = await this.db.moSkillNode.findFirst({ where: { id, userId } });
    if (!node) throw new NotFoundException('No such skill');
    const { revisionDueAt, ...rest } = input;
    await this.db.moSkillNode.update({
      where: { id },
      data: { ...rest, ...(revisionDueAt !== undefined ? { revisionDueAt: revisionDueAt ? new Date(revisionDueAt) : null } : {}) },
    });
    let celebration: MoCelebration | null = null;
    if (input.status === 'done' && node.status !== 'done') {
      await this.db.moSkillNode.updateMany({ where: { userId, tree: node.tree, parentKey: node.key, status: 'locked' }, data: { status: 'learning' } });
      const region = (SKILL_TREES[node.tree]?.region ?? 'KNOWLEDGE') as Region;
      celebration = await this.earn(userId, region, 60, 'skill', node.id, true);
    }
    return { nodes: await this.skillTree(userId), celebration };
  }

  async cards(userId: string, deck?: string) {
    const rows = await this.db.moCard.findMany({ where: { userId, ...(deck ? { deck } : {}) }, orderBy: { dueAt: 'asc' } });
    const now = Date.now();
    return {
      cards: rows.map((row) => ({ ...row, dueAt: row.dueAt.toISOString(), lastReviewedAt: iso(row.lastReviewedAt), createdAt: row.createdAt.toISOString() })),
      due: rows.filter((row) => row.dueAt.getTime() <= now).length,
      decks: [...new Set(rows.map((row) => row.deck))],
    };
  }

  async createCard(userId: string, input: z.infer<typeof cardInputSchema>) {
    return this.db.moCard.create({ data: { userId, ...input } });
  }

  async deleteCard(userId: string, id: string) {
    await this.db.moCard.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  async reviewCard(userId: string, id: string, grade: number) {
    const card = await this.db.moCard.findFirst({ where: { id, userId } });
    if (!card) throw new NotFoundException('No such card');
    const next = sm2Review({ ease: card.ease, interval: card.interval, reps: card.reps }, grade, new Date());
    await this.db.moCard.update({ where: { id }, data: { ease: next.ease, interval: next.interval, reps: next.reps, dueAt: next.dueAt, lastReviewedAt: new Date() } });
    const profile = await this.profileRow(userId);
    const { today } = this.clock(profile);
    // A few XP per review, once per card per day — repetition, not grinding.
    await this.awardOnce(userId, 'KNOWLEDGE', 2, 'review', `${id}:${today}`);
    return { interval: next.interval, dueAt: next.dueAt.toISOString() };
  }

  async speaking(userId: string) {
    const rows = await this.db.moSpeaking.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  /** A speaking session; with a transcript and `feedback`, the Guide reads it back. */
  async logSpeaking(userId: string, input: z.infer<typeof speakingInputSchema>) {
    let feedback: Record<string, unknown> | null = null;
    if (input.feedback && input.transcript.trim().length > 20) {
      const answer = await this.guide.once(
        'An English learner preparing for remote developer interviews.',
        `Here is what I said in English for the prompt "${input.prompt}":\n\n"""${input.transcript.slice(0, 6000)}"""\n\nGive gentle, specific feedback in four short parts: Fluency, Vocabulary (two better words or phrases), Grammar (one or two fixes, quoted), and Confidence (one encouraging note). Under 150 words.`,
        `momentum-english-${userId}`,
      );
      feedback = { text: answer.text, ok: answer.ok };
    }
    const row = await this.db.moSpeaking.create({
      data: {
        userId,
        kind: input.kind,
        prompt: input.prompt,
        minutes: input.minutes,
        transcript: input.transcript,
        confidence: input.confidence ?? null,
        feedback: (feedback ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    const celebration = await this.earn(userId, 'KNOWLEDGE', 8 + Math.min(input.minutes, 30) * 1.5, 'speaking', row.id);
    return { session: { ...row, createdAt: row.createdAt.toISOString() }, celebration };
  }

  englishPrompts() {
    return ENGLISH_ACTIVITIES;
  }

  // ─── Happiness ─────────────────────────────────────────────────────────────

  async memories(userId: string, from?: string, to?: string) {
    const rows = await this.db.moMemory.findMany({
      where: { userId, ...(from && to ? { date: { gte: from, lte: to } } : {}) },
      orderBy: { date: 'desc' },
      take: 500,
    });
    return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  async createMemory(userId: string, input: z.infer<typeof memoryInputSchema>, actor: string) {
    if (input.artifactId) await this.artifacts.keep([input.artifactId], true, actor).catch(() => undefined);
    const row = await this.db.moMemory.create({ data: { userId, ...input, artifactId: input.artifactId ?? null } });
    // One memory a day earns XP; the garden is for keeping, not farming.
    const celebration = await this.earn(userId, 'HAPPINESS', 12, 'memory', input.date, true);
    return { memory: { ...row, createdAt: row.createdAt.toISOString() }, celebration };
  }

  async updateMemory(userId: string, id: string, input: Partial<z.infer<typeof memoryInputSchema>>) {
    const existing = await this.db.moMemory.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('No such memory');
    return this.db.moMemory.update({ where: { id }, data: input });
  }

  async deleteMemory(userId: string, id: string) {
    await this.db.moMemory.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  async completeActivity(userId: string, key: string, minutes: number) {
    return { celebration: await this.earn(userId, 'HAPPINESS', 10 + Math.min(minutes, 120) / 3, 'activity', null) };
  }

  // ─── Career ────────────────────────────────────────────────────────────────

  async campaign(userId: string) {
    await this.seedCampaign(userId);
    const missions = await this.db.moMission.findMany({ where: { userId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] });
    const milestones = CAREER_CAMPAIGN.map((milestone, index) => {
      const own = missions.filter((mission) => mission.milestoneKey === milestone.key);
      const done = own.filter((mission) => mission.doneAt).length;
      return {
        ...milestone,
        index,
        missions: own.map((mission) => ({ id: mission.id, title: mission.title, description: mission.description, doneAt: iso(mission.doneAt) })),
        done,
        total: own.length,
        complete: own.length > 0 && done === own.length,
      };
    });
    const current = milestones.find((milestone) => !milestone.complete)?.key ?? null;
    return { milestones, current };
  }

  async createMission(userId: string, input: z.infer<typeof missionInputSchema>) {
    const last = await this.db.moMission.findFirst({ where: { userId, milestoneKey: input.milestoneKey }, orderBy: { position: 'desc' } });
    await this.db.moMission.create({ data: { userId, milestoneKey: input.milestoneKey, title: input.title, description: input.description ?? '', position: (last?.position ?? 0) + 1024 } });
    return this.campaign(userId);
  }

  async updateMission(userId: string, id: string, input: z.infer<typeof missionUpdateSchema>) {
    const mission = await this.db.moMission.findFirst({ where: { id, userId } });
    if (!mission) throw new NotFoundException('No such mission');
    const { done, ...rest } = input;
    await this.db.moMission.update({ where: { id }, data: { ...rest, ...(done === undefined ? {} : { doneAt: done ? (mission.doneAt ?? new Date()) : null }) } });
    const celebration = done && !mission.doneAt ? await this.earn(userId, 'CAREER', 40, 'mission', id, true) : null;
    return { campaign: await this.campaign(userId), celebration };
  }

  async deleteMission(userId: string, id: string) {
    await this.db.moMission.deleteMany({ where: { id, userId } });
    return this.campaign(userId);
  }

  async jobs(userId: string) {
    const rows = await this.db.moJobApplication.findMany({ where: { userId }, orderBy: [{ position: 'asc' }, { updatedAt: 'desc' }] });
    return rows.map((row) => ({
      ...row,
      appliedAt: iso(row.appliedAt)?.slice(0, 10) ?? null,
      followUpAt: iso(row.followUpAt)?.slice(0, 10) ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  private jobData(input: Partial<z.infer<typeof jobInputSchema>>) {
    const { appliedAt, followUpAt, interviews, status, ...rest } = input;
    if (status && !JOB_APPLICATION_STATUSES.some((entry) => entry.key === status)) throw new BadRequestException('Unknown status');
    return {
      ...rest,
      ...(status ? { status } : {}),
      ...(appliedAt !== undefined ? { appliedAt: appliedAt ? new Date(appliedAt) : null } : {}),
      ...(followUpAt !== undefined ? { followUpAt: followUpAt ? new Date(followUpAt) : null } : {}),
      ...(interviews !== undefined ? { interviews: interviews as Prisma.InputJsonValue } : {}),
    };
  }

  async createJob(userId: string, input: z.infer<typeof jobInputSchema>) {
    const row = await this.db.moJobApplication.create({ data: { userId, ...this.jobData(input), company: input.company, role: input.role } });
    const celebration = await this.jobMilestone(userId, row.id, row.status);
    return { job: row, celebration };
  }

  async updateJob(userId: string, id: string, input: Partial<z.infer<typeof jobInputSchema>>) {
    const existing = await this.db.moJobApplication.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('No such application');
    const data = this.jobData(input);
    if (input.status === 'APPLIED' && !existing.appliedAt && input.appliedAt === undefined) Object.assign(data, { appliedAt: new Date() });
    const row = await this.db.moJobApplication.update({ where: { id }, data });
    const celebration = input.status && input.status !== existing.status ? await this.jobMilestone(userId, id, input.status) : null;
    return { job: row, celebration };
  }

  /** Applying, reaching an interview and an offer are each worth XP — once per application. */
  private async jobMilestone(userId: string, id: string, status: string): Promise<MoCelebration | null> {
    if (status === 'APPLIED') return this.earn(userId, 'CAREER', 15, 'job-applied', id, true);
    if (INTERVIEW_STAGES.has(status) && status !== 'OFFER') return this.earn(userId, 'CAREER', 40, `job-${status.toLowerCase()}`, id, true);
    if (status === 'OFFER') return this.earn(userId, 'CAREER', 500, 'job-offer', id, true);
    return null;
  }

  async deleteJob(userId: string, id: string) {
    await this.db.moJobApplication.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  async bosses(userId: string) {
    const rows = await this.db.moBossBattle.findMany({ where: { userId }, orderBy: { month: 'desc' } });
    return rows.map((row) => ({ ...row, doneAt: iso(row.doneAt), createdAt: row.createdAt.toISOString() }));
  }

  async createBoss(userId: string, input: z.infer<typeof bossInputSchema>) {
    const row = await this.db.moBossBattle.create({ data: { userId, month: input.month, title: input.title, description: input.description ?? '' } });
    return { ...row, doneAt: iso(row.doneAt), createdAt: row.createdAt.toISOString() };
  }

  async updateBoss(userId: string, id: string, input: Partial<z.infer<typeof bossInputSchema>>) {
    const boss = await this.db.moBossBattle.findFirst({ where: { id, userId } });
    if (!boss) throw new NotFoundException('No such boss battle');
    const { done, ...rest } = input;
    await this.db.moBossBattle.update({ where: { id }, data: { ...rest, ...(done === undefined ? {} : { doneAt: done ? (boss.doneAt ?? new Date()) : null }) } });
    const celebration = done && !boss.doneAt ? await this.earn(userId, 'CAREER', 250, 'boss', id, true) : null;
    return { bosses: await this.bosses(userId), celebration };
  }

  async deleteBoss(userId: string, id: string) {
    await this.db.moBossBattle.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  // ─── Guide ─────────────────────────────────────────────────────────────────

  /** What the Guide knows: the profile, today, and how the regions are growing. */
  private async guideContext(userId: string): Promise<string> {
    const today = await this.today(userId);
    const profile = today.profile;
    const quests = today.quests.map((quest) => `- [${quest.slot}] ${quest.title} (${quest.region}) — ${quest.state.toLowerCase()}${quest.level ? `, ${quest.level.toLowerCase()}` : ''}`).join('\n');
    const regions = today.regions.map((region) => `${REGIONS[region.region].name}: ${region.xp} XP, stage ${region.stage}/5`).join('; ');
    return [
      `Date: ${today.date} (${today.chapter.title} — ${today.chapter.focus})`,
      `Wants to become: ${profile.identity || 'not said yet'}`,
      `Yearly mission: ${profile.yearlyMission}${today.daysToMission !== null ? ` (${today.daysToMission} days left)` : ''}`,
      `Biggest ambition: ${profile.ambition || 'not said yet'}`,
      `Focus areas: ${profile.focusAreas.join(', ') || 'none chosen'}`,
      `Enjoys: ${profile.joys.join(', ') || 'not said yet'}`,
      `Free time: ${profile.freeTime.join(', ') || 'not said yet'}`,
      `Level ${today.level.level} (${today.level.title}), ${today.level.xp} XP. ${regions}.`,
      `Consistent run: ${today.run} day(s).`,
      today.day.mattersMost ? `Said what matters most today: ${today.day.mattersMost}` : '',
      `Today's quests:\n${quests || '- none'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  async guideMessages(userId: string, thread: string) {
    const rows = await this.db.moGuideMessage.findMany({ where: { userId, thread }, orderBy: { createdAt: 'asc' }, take: 200 });
    return rows.map((row) => ({ id: row.id, role: row.role, content: row.content, createdAt: row.createdAt.toISOString() }));
  }

  async sendGuide(userId: string, thread: string, content: string) {
    await this.db.moGuideMessage.create({ data: { userId, thread, role: 'user', content } });
    const history = await this.db.moGuideMessage.findMany({ where: { userId, thread }, orderBy: { createdAt: 'asc' }, take: 40 });
    let context = await this.guideContext(userId);
    if (thread === 'interview') {
      context += '\n\nMode: mock interview for a remote full-stack developer role. Ask one question at a time, wait for the answer, then give brief feedback and the next question. Mix behavioural, frontend, backend and system-design questions.';
    } else if (thread === 'english') {
      context += '\n\nMode: friendly English conversation practice. Reply naturally in simple English, keep the conversation going with a question, and after each reply add one gentle correction or a better phrase, marked "Tip:".';
    } else if (thread === 'plan') {
      context += '\n\nMode: planning. Help make realistic plans; prefer a short list with Easy / Normal / Challenge options.';
    }
    const answer = await this.guide.ask(
      context,
      history.map((row) => ({ role: row.role === 'guide' ? 'guide' : 'user', content: row.content })),
      `momentum-${thread}-${userId}`,
    );
    const saved = await this.db.moGuideMessage.create({ data: { userId, thread, role: 'guide', content: answer.text } });
    return { id: saved.id, role: 'guide', content: saved.content, createdAt: saved.createdAt.toISOString(), ok: answer.ok };
  }

  async clearGuide(userId: string, thread: string) {
    await this.db.moGuideMessage.deleteMany({ where: { userId, thread } });
    return { cleared: true };
  }

  async weeklyPlan(userId: string) {
    return this.sendGuide(
      userId,
      'plan',
      'Prepare a realistic plan for my coming week: one main focus, my daily quests with an easy version for low-energy days, one fun thing, and one small stretch. Short.',
    );
  }

  async suggestSkillResources(userId: string, skill: string) {
    const context = await this.guideContext(userId);
    return this.guide.once(context, `Suggest three free, high-quality learning resources and one small practice project for learning ${skill}. One line each.`, `momentum-learn-${userId}`);
  }

  async explain(userId: string, concept: string) {
    const context = await this.guideContext(userId);
    return this.guide.once(context, `Explain "${concept}" simply, in under 120 words, with one tiny example. Then ask me one question to check I understood.`, `momentum-explain-${userId}`);
  }


  // ─── Quick Reset AI ────────────────────────────────────────────────────────

  private toResetDto(row: NonNullable<Awaited<ReturnType<Db['moReset']['findFirst']>>>): ResetDto {
    const activity = row.payload as unknown as ResetActivity;
    return {
      ...activity,
      id: row.id,
      category: row.category as ResetCategory,
      title: row.title,
      minutes: row.minutes,
      feeling: (row.feeling as ResetFeeling | null) ?? null,
      region: regionOfCategory(row.category as ResetCategory),
      source: row.source === 'library' ? 'library' : 'ai',
      startedAt: iso(row.startedAt),
      completedAt: iso(row.completedAt),
      helpful: (row.helpful as ResetDto['helpful']) ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * One tap → one activity. The Guide prepares it from the person's goals,
   * this month, the time and energy they have, what they learned before and
   * what helped; the offline library answers whenever the AI cannot, so the
   * button always works. Nothing is awarded here — only finishing earns.
   */
  async quickReset(userId: string, request: ResetRequest): Promise<ResetDto> {
    const profile = await this.profileRow(userId);
    const { hour, today } = this.clock(profile);
    const recent = await this.db.moReset.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 40 });
    const history: ResetHistoryItem[] = recent.map((row) => ({
      category: row.category as ResetCategory,
      helpful: (row.helpful as ResetHistoryItem['helpful']) ?? null,
      completed: !!row.completedAt,
      title: row.title,
      topic: row.topic,
    }));
    const replaced = request.replacing ? recent.find((row) => row.id === request.replacing) : undefined;
    const ranked = rankCategories({ feeling: request.feeling, energy: request.energy, hour, history });
    // "Another idea" moves to a different category than the one just shown.
    const order = request.category ? [request.category, ...ranked.filter((category) => category !== request.category)] : replaced ? [...ranked.filter((category) => category !== replaced.category), replaced.category as ResetCategory] : ranked;
    const minutes = request.minutes ?? (request.energy === 'low' ? 2 : 5);
    const learned = recent.filter((row) => row.topic && row.completedAt).map((row) => row.topic!);
    const exclude = recent.slice(0, 8).map((row) => row.title);
    const track = request.feeling === 'avoiding' ? 'engineering' : (['engineering', 'english', 'thinking', 'life'] as const)[hashString(`${userId}:${today}:${recent.length}`) % 4]!;
    const suggestedTopic = nextTopic(learned, track, hashString(`${userId}:${today}`));
    const helped = history.filter((item) => item.helpful === 'yes').slice(0, 5).map((item) => item.title);
    const unhelpful = history.filter((item) => item.helpful === 'no').slice(0, 5).map((item) => item.title);

    const context = await this.guideContext(userId);
    const question = [
      'Prepare ONE activity for me right now — the single best next action. Reply with only a JSON object, no prose.',
      `Feeling: ${request.feeling ?? 'not said'}. Energy: ${request.energy ?? 'not said'}. Time available: about ${minutes} minutes. Local hour: ${hour}.`,
      `Best-fitting categories, in order: ${order.join(', ')}. Use the first unless another clearly fits better.`,
      `Categories: learn (a mini lesson), mind (mindfulness, breathing, urge-surfing, gratitude, body awareness, relaxation, focus exercise), move (walking, stretching, mobility, short bodyweight work — gentle if tired), discover (creative, photography, drawing, science fact, cooking, music, nature, small adventure, social — never more scrolling), start (an incredibly small first step on something important, with a short focus session).`,
      `If it is a lesson, teach "${suggestedTopic}" unless my goals point elsewhere. Already learned: ${learned.slice(0, 15).join(', ') || 'nothing yet'}.`,
      `Do not repeat: ${exclude.join('; ') || 'nothing'}. Helped before: ${helped.join('; ') || '—'}. Did not help: ${unhelpful.join('; ') || '—'}.`,
      'Shape: {"category":"learn|mind|move|discover|start","title":"…","why":"one sentence, why this now","minutes":N,"steps":["clear step", "…"],"topic":"topic name for lessons","timerSeconds":N,',
      '"lesson":{"explanation":"simple","example":"practical (code for programming)","questions":[{"question":"…","choices":["…"],"answer":"…"}],"challenge":"one small task","source":{"title":"…","url":"https://…"}},',
      '"alternative":{"title":"a different, simpler option","minutes":N,"category":"…"}}',
      'Rules: steps are concrete instructions, never motivation. Lesson only for category learn, with up to three questions. Cite a real, reliable source for factual claims, or omit the source. No diagnosis, no therapy language, no labels about me.',
    ].join('\n');

    let activity: ResetActivity | null = null;
    let source: 'ai' | 'library' = 'ai';
    const answer = await this.guide.once(context, question, `momentum-reset-${userId}`);
    if (answer.ok) activity = parseResetActivity(extractJsonBy(answer.text, ['category', 'title', 'steps', 'why']), order[0]!);
    if (!activity) {
      source = 'library';
      activity = fallbackReset(order, minutes, hashString(`${userId}:${Date.now()}`), exclude);
    }
    const row = await this.db.moReset.create({
      data: {
        userId,
        feeling: request.feeling ?? null,
        category: activity.category,
        title: activity.title,
        topic: activity.topic ?? (activity.category === 'learn' ? suggestedTopic : null),
        minutes: activity.minutes,
        payload: activity as unknown as Prisma.InputJsonValue,
        source,
      },
    });
    return this.toResetDto(row);
  }

  async reset(userId: string, id: string): Promise<ResetDto> {
    const row = await this.db.moReset.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('No such activity');
    return this.toResetDto(row);
  }

  async startReset(userId: string, id: string): Promise<ResetDto> {
    const row = await this.db.moReset.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('No such activity');
    const updated = row.startedAt ? row : await this.db.moReset.update({ where: { id }, data: { startedAt: new Date() } });
    return this.toResetDto(updated);
  }

  /** Finishing earns XP once; "Was this helpful?" tunes what comes next. */
  async completeReset(userId: string, id: string, input: z.infer<typeof resetCompleteSchema>) {
    const row = await this.db.moReset.findFirst({ where: { id, userId } });
    if (!row) throw new NotFoundException('No such activity');
    const updated = await this.db.moReset.update({
      where: { id },
      data: { completedAt: row.completedAt ?? new Date(), startedAt: row.startedAt ?? new Date(), ...(input.helpful ? { helpful: input.helpful } : {}) },
    });
    const category = row.category as ResetCategory;
    const minutes = input.minutes ?? row.minutes;
    const celebration = row.completedAt ? null : await this.earn(userId, regionOfCategory(category), resetXp(category, minutes, input.correct ?? 0), 'reset', id, true);
    if (category === 'mind' && !row.completedAt) await this.db.moMeditation.create({ data: { userId, kind: `reset:${row.title.slice(0, 30)}`, minutes: Math.max(1, minutes) } });
    return { reset: this.toResetDto(updated), celebration };
  }

  /** My Discoveries: what was learned and explored, newest first. */
  async discoveries(userId: string) {
    const rows = await this.db.moReset.findMany({ where: { userId, completedAt: { not: null } }, orderBy: { completedAt: 'desc' }, take: 200 });
    const byCategory = Object.fromEntries(Object.keys(RESET_CATEGORIES).map((key) => [key, 0])) as Record<ResetCategory, number>;
    let minutes = 0;
    for (const row of rows) {
      byCategory[row.category as ResetCategory] = (byCategory[row.category as ResetCategory] ?? 0) + 1;
      minutes += row.minutes;
    }
    const topics = [...new Set(rows.filter((row) => row.topic).map((row) => row.topic!))];
    const tracks = Object.entries(DISCOVERY_TRACKS).map(([key, track]) => ({
      key,
      label: track.label,
      total: track.topics.length,
      explored: (track.topics as readonly string[]).filter((topic) => topics.some((seen) => seen.toLowerCase() === topic.toLowerCase())),
    }));
    return { items: rows.map((row) => this.toResetDto(row)), byCategory, minutes, topics, tracks };
  }

  /** Rescue plans: the defaults, with the person's own wording and favourites over them. */
  async rescuePlans(userId: string) {
    const profile = await this.profileRow(userId);
    const saved = ((profile.preferences as Record<string, unknown>)?.['rescuePlans'] ?? {}) as Record<string, { plan?: string; favorite?: boolean }>;
    return Object.entries(DEFAULT_RESCUE_PLANS).map(([feeling, plan]) => ({
      feeling,
      plan: saved[feeling]?.plan || plan.plan,
      categories: plan.categories,
      favorite: !!saved[feeling]?.favorite,
      custom: !!saved[feeling]?.plan,
    }));
  }

  async saveRescuePlan(userId: string, feeling: string, input: { plan?: string; favorite?: boolean }) {
    if (!(feeling in DEFAULT_RESCUE_PLANS)) throw new BadRequestException('Unknown feeling');
    const profile = await this.profileRow(userId);
    const preferences = (profile.preferences ?? {}) as Record<string, unknown>;
    const plans = { ...((preferences['rescuePlans'] ?? {}) as Record<string, unknown>) };
    plans[feeling] = { ...((plans[feeling] as object) ?? {}), ...input };
    await this.db.moProfile.update({ where: { userId }, data: { preferences: { ...preferences, rescuePlans: plans } as Prisma.InputJsonValue } });
    return this.rescuePlans(userId);
  }

  /** Today's small selection (spec §7) — suggestions by part of day, never a schedule. */
  async suggestions(userId: string) {
    const profile = await this.profileRow(userId);
    const { hour, today } = this.clock(profile);
    const learned = (await this.db.moReset.findMany({ where: { userId, topic: { not: null }, completedAt: { not: null } }, select: { topic: true } })).map((row) => row.topic!);
    const seed = hashString(`${userId}:${today}`);
    const topic = nextTopic(learned, 'engineering', seed);
    const part = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    const sets = {
      morning: [
        { category: 'mind', title: 'Five-minute mindfulness', minutes: 5 },
        { category: 'learn', title: `One idea from ${nextTopic(learned, 'thinking', seed)}`, minutes: 5 },
        { category: 'start', title: 'A short English speaking challenge', minutes: 5 },
      ],
      afternoon: [
        { category: 'learn', title: `A ${topic} challenge`, minutes: 10 },
        { category: 'move', title: 'A short walk', minutes: 5 },
        { category: 'discover', title: 'One creative activity', minutes: 10 },
      ],
      evening: [
        { category: 'mind', title: 'Reflect on something you learned', minutes: 5 },
        { category: 'mind', title: 'Evening relaxation', minutes: 8 },
        { category: 'learn', title: `Read about ${nextTopic(learned, 'life', seed)}`, minutes: 10 },
      ],
    } as const;
    return { part, items: sets[part] };
  }

  // ─── Character ─────────────────────────────────────────────────────────────

  async character(userId: string) {
    const profile = await this.profileRow(userId);
    const [unlocks, regionXp] = await Promise.all([this.db.moUnlock.findMany({ where: { userId } }), this.xpByRegion(userId)]);
    const total = Object.values(regionXp).reduce((sum, value) => sum + value, 0);
    return {
      avatar: avatarSchema.parse(profile.avatar ?? {}) as Avatar,
      companion: companionSchema.parse(profile.companion ?? {}) as Companion,
      unlocked: unlocks.map((row) => row.item),
      level: levelOf(total),
      items: UNLOCKABLES,
    };
  }

  /** Make sure items earned before this code existed are on the shelf. */
  async syncUnlocks(userId: string) {
    const before = await this.xpByRegion(userId);
    return this.celebrate(userId, before, 0, null);
  }
}
