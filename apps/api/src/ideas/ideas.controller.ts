import { Controller, Get, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  automateTopicSchema,
  importReelSchema,
  reimagineTopicSchema,
  type ReimagineTopic,
  importTopicPackSchema,
  refreshTopicPackSchema,
  replaceWithPackSchema,
  clearIdeasSchema,
  createIdeaSchema,
  deleteTopicSchema,
  type ClearIdeas,
  ideasSettingsSchema,
  type IdeasSettings,
  ideasQuerySchema,
  researchIdeasSchema,
  saveStoryboardSchema,
  setIdeaExampleSchema,
  updateIdeaStatusSchema,
  type CreateIdea,
  type IdeasQuery,
  type ImportReel,
  type ResearchIdeas,
  type SaveStoryboard,
  type UpdateIdeaStatus,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody, ZodParam, ZodQuery } from '../common/zod-validation.pipe.js';
import { Internal } from '../auth/internal-token.js';
import { IdeasService } from './ideas.service.js';

/** A row's id is a cuid; anything else is a 400, not a database round trip. */
const idSchema = z.string().regex(/^[a-z0-9]{20,32}$/);
/** A topic key as stored on an idea — archived keys included, so no check against the live list. */
const topicKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/);

@ApiTags('ideas')
@Controller('ideas')
export class IdeasController {
  constructor(private readonly ideas: IdeasService) {}

  /** New and saved ideas, newest first, with per-niche counts and when each was last researched. */
  @Get()
  list(@ZodQuery(ideasQuerySchema) query: IdeasQuery) {
    return this.ideas.list(query);
  }

  /** The built-in topic packs, each topic marked with whether this lab has it. */
  @Get('packs')
  packs() {
    return this.ideas.packs();
  }

  /**
   * Bring the pack's topics already here up to the pack as it is now — brief,
   * format, model, examples — and re-version each one's automation in place.
   */
  @Post('packs/:id/refresh')
  refreshPack(@ZodParam('id', topicKeySchema) id: string, @ZodBody(refreshTopicPackSchema) _body: z.infer<typeof refreshTopicPackSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.refreshPack(id, user && user.via !== 'internal' ? user.id : null);
  }

  /** Add a pack's missing topics and their example ideas. Importing twice changes nothing. */
  @Post('packs/:id/import')
  importPack(@ZodParam('id', topicKeySchema) id: string, @ZodBody(importTopicPackSchema) _body: z.infer<typeof importTopicPackSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.importPack(id, user?.id ?? null);
  }

  /**
   * Every workflow and topic deleted, then the pack imported, automated and
   * researched. The body must say `REPLACE`. `@Internal()` as well, so it can
   * be run on a deployment from its shell (docs/ideas-studio.md, Channels);
   * the internal caller is no user, so nothing is attributed to one.
   */
  @Internal()
  @Post('packs/:id/replace')
  replaceWithPack(@ZodParam('id', topicKeySchema) id: string, @ZodBody(replaceWithPackSchema) _body: z.infer<typeof replaceWithPackSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.replaceWithPack(id, user && user.via !== 'internal' ? user.id : null);
  }

  /** "Automate it": the topic's own daily-video workflow and schedule — the existing one when it has one. */
  @Post('topics/:key/automate')
  automate(@ZodParam('key', topicKeySchema) key: string, @ZodBody(automateTopicSchema) body: z.infer<typeof automateTopicSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.automate(key, body, user?.id ?? null);
  }

  /** Switch a topic's daily video off; the workflow stays. */
  @Post('topics/:key/automate/stop')
  stopAutomating(@ZodParam('key', topicKeySchema) key: string) {
    return this.ideas.stopAutomating(key);
  }

  /** Re-versions an already-automated topic's workflow from its current settings — picks up a changed youtubeChannel/facebookPage (or any other switch) without resetting the topic's own text. */
  @Post('topics/:key/sync')
  syncAutomation(@ZodParam('key', topicKeySchema) key: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.syncAutomation(key, user?.id ?? null);
  }

  /** Delete every idea, or one topic's (`nicheKey`). The body must say `DELETE`. */
  @Post('clear')
  clear(@ZodBody(clearIdeasSchema) body: ClearIdeas, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.clearIdeas(body.nicheKey, user?.id ?? null);
  }

  /** A topic and its ideas, gone — also an archived key. The body must say `DELETE`. */
  @Post('topics/:key/delete')
  deleteTopic(@ZodParam('key', topicKeySchema) key: string, @ZodBody(deleteTopicSchema) _body: z.infer<typeof deleteTopicSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.deleteTopic(key, user?.id ?? null);
  }

  /** Save, dismiss, or put an idea back to new. */
  @Post(':id/status')
  setStatus(@ZodParam('id', idSchema) id: string, @ZodBody(updateIdeaStatusSchema) body: UpdateIdeaStatus) {
    return this.ideas.setStatus(id, body.status);
  }

  /** "Add my own idea" — saved at once, refused when the niche already holds the title. */
  @Post()
  create(@ZodBody(createIdeaSchema) body: CreateIdea, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.create(body, user?.id ?? 'unknown');
  }

  /** Show one of your own ideas to its topic's research as an example, or stop. */
  @Post(':id/example')
  setExample(@ZodParam('id', idSchema) id: string, @ZodBody(setIdeaExampleSchema) body: z.infer<typeof setIdeaExampleSchema>) {
    return this.ideas.setExample(id, body.example);
  }

  /** Keep a storyboard on the idea — from a finished `ideas.storyboard` job, or as edited. */
  @Post(':id/storyboard')
  storyboard(@ZodParam('id', idSchema) id: string, @ZodBody(saveStoryboardSchema) body: SaveStoryboard) {
    return this.ideas.saveStoryboard(id, body);
  }

  /** The idea's video in the editor: its project when one exists, else a new one from its storyboard (`?fresh=1` forces new). */
  @Post(':id/editor')
  openInEditor(@ZodParam('id', idSchema) id: string, @Query('fresh') fresh?: string) {
    return this.ideas.openInEditor(id, fresh === '1' || fresh === 'true');
  }

  /** The research topics and each one's state (docs/ideas-studio.md). */
  @Get('topics')
  topics() {
    return this.ideas.topics();
  }

  /** Replace the topics — add, edit, reorder, delete. Their ideas stay, filed under the key. */
  @Put('topics')
  saveTopics(@ZodBody(ideasSettingsSchema) body: IdeasSettings, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.saveTopics(body, user?.id ?? null);
  }

  /** Queue today's research now — one niche, or every enabled one. */
  @Post('research')
  research(@ZodBody(researchIdeasSchema) body: ResearchIdeas, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.researchNow(body.nicheKey, user?.id ?? null);
  }

  /** "Make something inspired by this Reel" — a run id to poll; the idea itself lands once it completes. */
  @Post('import-reel')
  importReel(@ZodBody(importReelSchema) body: ImportReel, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.importFromReel(body.nicheKey, body.url, user?.id);
  }

  /** The topic that posts to this channel, or `{ topic: null }`. */
  @Get('topics/by-channel/:credentialId')
  async topicForChannel(@ZodParam('credentialId', idSchema) credentialId: string) {
    return { topic: await this.ideas.topicForChannel(credentialId) };
  }

  /**
   * "Change this channel's idea from a reel": the reel is imported for the
   * topic, and approving its review re-points that topic and its automation
   * (`repointTopicFromReel`) rather than standing up a new one.
   */
  @Post('topics/:key/reimagine')
  reimagine(@ZodParam('key', topicKeySchema) key: string, @ZodBody(reimagineTopicSchema) body: ReimagineTopic, @CurrentUser() user?: AuthenticatedUser) {
    return this.ideas.importFromReel(key, body.url, user?.id, { replace: true });
  }

  /** One idea — the editor's Script tab reads its project's. Declared last so `topics` is not taken for an id. */
  @Get(':id')
  get(@ZodParam('id', idSchema) id: string) {
    return this.ideas.get(id);
  }
}
