import { BadRequestException, Controller, Delete, Get, Headers, Param, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  adaptInputSchema,
  bannerRequestSchema,
  bossInputSchema,
  cardInputSchema,
  challengeAnswerSchema,
  commitmentInputSchema,
  dayUpdateSchema,
  guideMessageSchema,
  jobInputSchema,
  meditationInputSchema,
  memoryInputSchema,
  missionInputSchema,
  missionUpdateSchema,
  monthUpdateSchema,
  onboardingSchema,
  pauseInputSchema,
  questUpdateSchema,
  reviewInputSchema,
  shieldInputSchema,
  skillNodeUpdateSchema,
  speakingInputSchema,
  updateCommitmentSchema,
  updateProfileSchema,
  resetCompleteSchema,
  resetRequestSchema,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { MomentumService } from './momentum.service.js';

/** Momentum is per person: every route acts for the signed-in user and no one else. */
function me(user: AuthenticatedUser | undefined): string {
  if (!user || user.via === 'internal') throw new UnauthorizedException();
  return user.id;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

/** Momentum — a personal growth adventure (docs/momentum.md). */
@ApiTags('momentum')
@Controller('momentum')
export class MomentumController {
  constructor(private readonly momentum: MomentumService) {}

  @Get('today')
  today(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.today(me(user));
  }

  @Post('today/refresh')
  refresh(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.refreshToday(me(user));
  }

  @Get('profile')
  profile(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.profile(me(user));
  }

  @Patch('profile')
  updateProfile(@ZodBody(updateProfileSchema) body: z.infer<typeof updateProfileSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateProfile(me(user), body);
  }

  @Post('onboarding')
  onboard(@ZodBody(onboardingSchema) body: z.infer<typeof onboardingSchema>, @Headers('x-timezone') timezone?: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.onboard(me(user), body, timezone?.slice(0, 64));
  }

  @Post('check-in')
  checkIn(@ZodBody(adaptInputSchema) body: z.infer<typeof adaptInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.checkIn(me(user), body);
  }

  @Post('adapt/:commitmentId/dismiss')
  dismissAdapt(@Param('commitmentId') commitmentId: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.dismissAdapt(me(user), commitmentId);
  }

  // Quests, days, commitments

  @Patch('quests/:id')
  updateQuest(@Param('id') id: string, @ZodBody(questUpdateSchema) body: z.infer<typeof questUpdateSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateQuest(me(user), id, body);
  }

  @Patch('days/:date')
  updateDay(@Param('date') date: string, @ZodBody(dayUpdateSchema) body: z.infer<typeof dayUpdateSchema>, @CurrentUser() user?: AuthenticatedUser) {
    if (!DATE.test(date)) throw new BadRequestException('A day is YYYY-MM-DD');
    return this.momentum.updateDay(me(user), date, body);
  }

  @Get('days/:date')
  dayDetail(@Param('date') date: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.dayDetail(me(user), DATE.test(date) ? date : '1970-01-01');
  }

  @Get('commitments')
  commitments(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.commitments(me(user));
  }

  @Post('commitments')
  createCommitment(@ZodBody(commitmentInputSchema) body: z.infer<typeof commitmentInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createCommitment(me(user), body);
  }

  @Patch('commitments/:id')
  updateCommitment(@Param('id') id: string, @ZodBody(updateCommitmentSchema) body: z.infer<typeof updateCommitmentSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateCommitment(me(user), id, body);
  }

  @Delete('commitments/:id')
  deleteCommitment(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteCommitment(me(user), id);
  }

  // Calendar and progress

  @Get('calendar/:month')
  calendar(@Param('month') month: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.calendar(me(user), month);
  }

  @Get('months/:month/summary')
  monthSummary(@Param('month') month: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.monthSummary(me(user), MONTH.test(month) ? month : '1970-01');
  }

  @Patch('months/:month')
  updateMonth(@Param('month') month: string, @ZodBody(monthUpdateSchema) body: z.infer<typeof monthUpdateSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateMonth(me(user), MONTH.test(month) ? month : '1970-01', body);
  }

  @Post('months/:month/banner')
  banner(@Param('month') month: string, @ZodBody(bannerRequestSchema) body: z.infer<typeof bannerRequestSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.generateBanner(me(user), MONTH.test(month) ? month : '1970-01', body.prompt);
  }

  @Get('progress')
  progress(@Query('days') days?: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.progress(me(user), Math.min(Math.max(Number(days) || 90, 14), 365));
  }

  @Get('achievements')
  achievements(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.achievements(me(user));
  }

  @Get('character')
  character(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.character(me(user));
  }

  @Post('character/sync')
  syncUnlocks(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.syncUnlocks(me(user));
  }

  // Mind

  @Post('meditations')
  meditation(@ZodBody(meditationInputSchema) body: z.infer<typeof meditationInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.logMeditation(me(user), body.kind, body.minutes);
  }

  @Get('meditations')
  meditations(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.meditationHistory(me(user));
  }

  @Post('pause')
  pause(@ZodBody(pauseInputSchema) body: z.infer<typeof pauseInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.logPause(me(user), body.feelings, body.action);
  }

  @Get('shields')
  shields(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.shields(me(user));
  }

  @Post('shields')
  createShield(@ZodBody(shieldInputSchema) body: z.infer<typeof shieldInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createShield(me(user), body);
  }

  @Patch('shields/:id')
  updateShield(@Param('id') id: string, @ZodBody(shieldInputSchema.partial()) body: Partial<z.infer<typeof shieldInputSchema>>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateShield(me(user), id, body);
  }

  @Delete('shields/:id')
  deleteShield(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteShield(me(user), id);
  }

  @Post('challenges')
  answer(@ZodBody(challengeAnswerSchema) body: z.infer<typeof challengeAnswerSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.answerChallenge(me(user), body.key, body.answer);
  }

  @Get('challenges')
  challenges(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.challengesDone(me(user));
  }

  // Learning

  @Get('skills')
  skills(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.skillTree(me(user));
  }

  @Patch('skills/:id')
  updateSkill(@Param('id') id: string, @ZodBody(skillNodeUpdateSchema) body: z.infer<typeof skillNodeUpdateSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateSkillNode(me(user), id, body);
  }

  @Post('skills/resources')
  resources(@ZodBody(z.object({ skill: z.string().trim().min(1).max(100) })) body: { skill: string }, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.suggestSkillResources(me(user), body.skill);
  }

  @Post('explain')
  explain(@ZodBody(z.object({ concept: z.string().trim().min(1).max(200) })) body: { concept: string }, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.explain(me(user), body.concept);
  }

  @Get('cards')
  cards(@Query('deck') deck?: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.cards(me(user), deck || undefined);
  }

  @Post('cards')
  createCard(@ZodBody(cardInputSchema) body: z.infer<typeof cardInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createCard(me(user), body);
  }

  @Post('cards/:id/review')
  review(@Param('id') id: string, @ZodBody(reviewInputSchema) body: z.infer<typeof reviewInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.reviewCard(me(user), id, body.grade);
  }

  @Delete('cards/:id')
  deleteCard(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteCard(me(user), id);
  }

  @Get('speaking')
  speaking(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.speaking(me(user));
  }

  @Post('speaking')
  logSpeaking(@ZodBody(speakingInputSchema) body: z.infer<typeof speakingInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.logSpeaking(me(user), body);
  }

  // Happiness

  @Get('memories')
  memories(@Query('from') from?: string, @Query('to') to?: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.memories(me(user), from, to);
  }

  @Post('memories')
  createMemory(@ZodBody(memoryInputSchema) body: z.infer<typeof memoryInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createMemory(me(user), body, user?.email ?? 'momentum');
  }

  @Patch('memories/:id')
  updateMemory(@Param('id') id: string, @ZodBody(memoryInputSchema.partial()) body: Partial<z.infer<typeof memoryInputSchema>>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateMemory(me(user), id, body);
  }

  @Delete('memories/:id')
  deleteMemory(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteMemory(me(user), id);
  }

  @Post('activities/complete')
  completeActivity(@ZodBody(z.object({ key: z.string().max(60), minutes: z.number().int().min(1).max(600) })) body: { key: string; minutes: number }, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.completeActivity(me(user), body.key, body.minutes);
  }

  // Career

  @Get('campaign')
  campaign(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.campaign(me(user));
  }

  @Post('missions')
  createMission(@ZodBody(missionInputSchema) body: z.infer<typeof missionInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createMission(me(user), body);
  }

  @Patch('missions/:id')
  updateMission(@Param('id') id: string, @ZodBody(missionUpdateSchema) body: z.infer<typeof missionUpdateSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateMission(me(user), id, body);
  }

  @Delete('missions/:id')
  deleteMission(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteMission(me(user), id);
  }

  @Get('jobs')
  jobs(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.jobs(me(user));
  }

  @Post('jobs')
  createJob(@ZodBody(jobInputSchema) body: z.infer<typeof jobInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createJob(me(user), body);
  }

  @Patch('jobs/:id')
  updateJob(@Param('id') id: string, @ZodBody(jobInputSchema.partial()) body: Partial<z.infer<typeof jobInputSchema>>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateJob(me(user), id, body);
  }

  @Delete('jobs/:id')
  deleteJob(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteJob(me(user), id);
  }

  @Get('bosses')
  bosses(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.bosses(me(user));
  }

  @Post('bosses')
  createBoss(@ZodBody(bossInputSchema) body: z.infer<typeof bossInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.createBoss(me(user), body);
  }

  @Patch('bosses/:id')
  updateBoss(@Param('id') id: string, @ZodBody(bossInputSchema.partial()) body: Partial<z.infer<typeof bossInputSchema>>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.updateBoss(me(user), id, body);
  }

  @Delete('bosses/:id')
  deleteBoss(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.deleteBoss(me(user), id);
  }


  // Quick Reset AI

  @Post('reset')
  quickReset(@ZodBody(resetRequestSchema) body: z.infer<typeof resetRequestSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.quickReset(me(user), body);
  }

  @Get('reset/discoveries')
  discoveries(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.discoveries(me(user));
  }

  @Get('reset/plans')
  rescuePlans(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.rescuePlans(me(user));
  }

  @Patch('reset/plans/:feeling')
  saveRescuePlan(
    @Param('feeling') feeling: string,
    @ZodBody(z.object({ plan: z.string().max(300).optional(), favorite: z.boolean().optional() })) body: { plan?: string; favorite?: boolean },
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.momentum.saveRescuePlan(me(user), feeling, body);
  }

  @Get('reset/suggestions')
  suggestions(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.suggestions(me(user));
  }

  @Get('reset/:id')
  reset(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.reset(me(user), id);
  }

  @Post('reset/:id/start')
  startReset(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.startReset(me(user), id);
  }

  @Post('reset/:id/complete')
  completeReset(@Param('id') id: string, @ZodBody(resetCompleteSchema) body: z.infer<typeof resetCompleteSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.completeReset(me(user), id, body);
  }

  // Guide

  @Get('guide/:thread')
  guideMessages(@Param('thread') thread: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.guideMessages(me(user), thread);
  }

  @Post('guide')
  sendGuide(@ZodBody(guideMessageSchema) body: z.infer<typeof guideMessageSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.sendGuide(me(user), body.thread, body.content);
  }

  @Delete('guide/:thread')
  clearGuide(@Param('thread') thread: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.clearGuide(me(user), thread);
  }

  @Post('guide/weekly-plan')
  weeklyPlan(@CurrentUser() user?: AuthenticatedUser) {
    return this.momentum.weeklyPlan(me(user));
  }

  @Get('english')
  english() {
    return this.momentum.englishPrompts();
  }
}
