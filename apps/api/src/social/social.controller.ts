import { Controller, Get, Query, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { channelProfileSchema, type ChannelProfile, channelListQuerySchema, clearPerformanceSchema, deletePostSchema, performancePeriodSchema, postListQuerySchema, type ChannelListQuery } from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { GrowthService } from './growth.service.js';
import { SocialService } from './social.service.js';

const overviewQuerySchema = z.object({ days: performancePeriodSchema.default(28) });
const growthQuerySchema = z.object({ series: z.string().max(80).optional(), days: performancePeriodSchema.default(90) });
const profileSettledSchema = z.object({ jobId: z.string().min(1).max(64) });
const accountsQuerySchema = z.object({ gatewayOnly: z.coerce.boolean().default(false) });

@ApiTags('social')
@Controller('social')
export class SocialController {
  constructor(
    private readonly social: SocialService,
    private readonly growth: GrowthService,
  ) {}

  /** The songs trending now, with stored previews to listen to — the Overview card and the editor's Music tab. `?storefront=us` picks a country's chart. */
  @Get('trending-music')
  trendingMusic(@Query('storefront') storefront?: string) {
    return this.growth.trendingMusic(storefront && /^[a-z]{2}$/i.test(storefront) ? storefront.toLowerCase() : undefined);
  }

  /** Is the learning loop working: episodes against the median, the lessons in force, the trends, followers. */
  @Get('growth')
  growthReport(@ZodQuery(growthQuerySchema) query: z.infer<typeof growthQuerySchema>) {
    return this.growth.report(query.series ?? null, query.days);
  }

  /** Per-platform totals, their change against the period before, and the top posts. */
  @Get('overview')
  overview(@ZodQuery(overviewQuerySchema) query: z.infer<typeof overviewQuerySchema>) {
    return this.social.overview(query.days);
  }

  @Get('posts')
  posts(@ZodQuery(postListQuerySchema) query: z.infer<typeof postListQuerySchema>) {
    return this.social.list(query);
  }

  @Get('posts/:id')
  post(@Param('id') id: string) {
    return this.social.detail(id);
  }

  /** Every connected account, with what it has published and gathered. */
  /** The Channels scoreboard — one row per connected channel over a window. */
  @Get('channels')
  channels(@ZodQuery(channelListQuerySchema) query: ChannelListQuery) {
    return this.social.channels(query);
  }

  /** `?gatewayOnly=true` scopes this to the channels the lab drives itself. */
  /** One channel's own screen: identity, latest analytics, series, best and newest posts. */
  @Get('channels/:id')
  channel(@Param('id') id: string, @ZodQuery(channelListQuerySchema) query: ChannelListQuery) {
    return this.social.channelDetail(id, query.days);
  }

  /** Drafts a new name, handle, description and picture from the channel's current idea: two job ids to poll. */
  @Post('channels/:id/profile/suggest')
  suggestProfile(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.social.suggestProfile(id, user?.id);
  }

  /** Changes the channel's picture and details on YouTube or Facebook — a Job, read back by the platform's own tool. */
  @Post('channels/:id/profile')
  applyProfile(@Param('id') id: string, @ZodBody(channelProfileSchema) body: ChannelProfile, @CurrentUser() user?: AuthenticatedUser) {
    return this.social.applyProfile(id, body, user?.id);
  }

  /** After the change's Job completes: the lab's name for the channel follows the platform's. */
  @Post('channels/:id/profile/settled')
  profileSettled(@Param('id') id: string, @ZodBody(profileSettledSchema) body: z.infer<typeof profileSettledSchema>) {
    return this.social.profileSettled(id, body.jobId);
  }

  @Get('accounts')
  accounts(@ZodQuery(accountsQuerySchema) query: z.infer<typeof accountsQuerySchema>) {
    return this.social.accounts(query.gatewayOnly);
  }

  /**
   * `scope: platform` deletes it from the real account (a delete Job, YouTube
   * and Facebook only); `scope: lab` takes it off the lab's history and leaves
   * it up on the platform.
   */
  @Post('posts/:id/delete')
  deletePost(
    @Param('id') id: string,
    @ZodBody(deletePostSchema) body: z.infer<typeof deletePostSchema>,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.social.deletePost(id, body.scope, user?.id);
  }

  /**
   * Clears the Performance page: every post hidden (still up on its platform),
   * every reading deleted. The body must say `DELETE` — a typed confirmation.
   */
  @Post('clear')
  clear(@ZodBody(clearPerformanceSchema) _body: z.infer<typeof clearPerformanceSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.social.clearAll(user?.id);
  }

  /** Read every post's numbers now, as stats Jobs through the worker. */
  @Post('refresh')
  refresh() {
    return this.social.refresh();
  }
}
