import { Controller, Delete, Get, Param, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  attachmentInputSchema,
  bulkCardsSchema,
  checklistInputSchema,
  commentInputSchema,
  convertCardSchema,
  createCardSchema,
  createProjectSchema,
  createWorkspaceSchema,
  deleteStatusSchema,
  favoriteInputSchema,
  focusInputSchema,
  labelInputSchema,
  milestoneInputSchema,
  moveCardSchema,
  relationInputSchema,
  savedViewInputSchema,
  statusInputSchema,
  templateInputSchema,
  timeEntryInputSchema,
  updateCardSchema,
  updateChecklistSchema,
  updateProjectSchema,
  updateStatusSchema,
  updateWorkspaceSchema,
} from '@homelab/shared';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { WorkboardService } from './workboard.service.js';

function who(user: AuthenticatedUser | undefined): AuthenticatedUser {
  // An API key carries its owner; the worker's internal token never reaches here.
  if (!user || user.via === 'internal') throw new UnauthorizedException();
  return user;
}

const listQuery = z.object({
  projectId: z.string().optional(),
  inbox: z.enum(['true', 'false']).optional(),
  archived: z.enum(['true', 'false']).optional(),
  assigneeId: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

/** Workboard — the lab's shared project board (docs/workboard.md). */
@ApiTags('workboard')
@Controller('workboard')
export class WorkboardController {
  constructor(private readonly board: WorkboardService) {}

  @Get('bootstrap')
  bootstrap(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.bootstrap(who(user).id);
  }

  @Get('overview')
  overview(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.overview(who(user).id);
  }

  @Get('activity')
  activity(@Query('projectId') projectId?: string, @Query('limit') limit?: string) {
    return this.board.activity({ projectId, limit: limit ? Number(limit) : undefined });
  }

  @Get('search')
  search(@Query('q') q = '') {
    return this.board.search(q);
  }

  @Get('weekly-review')
  weeklyReview(@Query('projectId') projectId?: string) {
    return this.board.weeklyReview(projectId);
  }

  @Get('reports')
  reports(@Query('projectId') projectId?: string, @Query('days') days?: string) {
    const span = Math.min(Math.max(Number(days) || 30, 7), 365);
    return this.board.report(projectId || undefined, span);
  }

  @Get('timeline')
  timeline(@Query('projectId') projectId?: string) {
    return this.board.timeline(projectId || undefined);
  }

  @Get('archived')
  archived(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.archived(who(user).id);
  }

  // Workspaces

  @Post('workspaces')
  createWorkspace(@ZodBody(createWorkspaceSchema) body: z.infer<typeof createWorkspaceSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.createWorkspace(body, who(user).id);
  }

  @Patch('workspaces/:id')
  updateWorkspace(@Param('id') id: string, @ZodBody(updateWorkspaceSchema) body: z.infer<typeof updateWorkspaceSchema>) {
    return this.board.updateWorkspace(id, body);
  }

  @Delete('workspaces/:id')
  deleteWorkspace(@Param('id') id: string) {
    return this.board.deleteWorkspace(id);
  }

  // Projects

  @Post('projects')
  createProject(@ZodBody(createProjectSchema) body: z.infer<typeof createProjectSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.createProject(body, who(user).id);
  }

  @Patch('projects/:id')
  updateProject(@Param('id') id: string, @ZodBody(updateProjectSchema) body: z.infer<typeof updateProjectSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.updateProject(id, body, who(user).id);
  }

  @Delete('projects/:id')
  deleteProject(@Param('id') id: string) {
    return this.board.deleteProject(id);
  }

  @Post('projects/:id/statuses')
  createStatus(@Param('id') id: string, @ZodBody(statusInputSchema) body: z.infer<typeof statusInputSchema>) {
    return this.board.createStatus(id, body);
  }

  @Patch('statuses/:id')
  updateStatus(@Param('id') id: string, @ZodBody(updateStatusSchema) body: z.infer<typeof updateStatusSchema>) {
    return this.board.updateStatus(id, body);
  }

  @Post('statuses/:id/delete')
  deleteStatus(@Param('id') id: string, @ZodBody(deleteStatusSchema) body: z.infer<typeof deleteStatusSchema>) {
    return this.board.deleteStatus(id, body.moveTo);
  }

  @Post('projects/:id/labels')
  createLabel(@Param('id') id: string, @ZodBody(labelInputSchema) body: z.infer<typeof labelInputSchema>) {
    return this.board.createLabel(id, body);
  }

  @Patch('labels/:id')
  updateLabel(@Param('id') id: string, @ZodBody(labelInputSchema.partial()) body: Partial<z.infer<typeof labelInputSchema>>) {
    return this.board.updateLabel(id, body);
  }

  @Delete('labels/:id')
  deleteLabel(@Param('id') id: string) {
    return this.board.deleteLabel(id);
  }

  @Post('projects/:id/milestones')
  createMilestone(@Param('id') id: string, @ZodBody(milestoneInputSchema) body: z.infer<typeof milestoneInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.createMilestone(id, body, who(user).id);
  }

  @Patch('milestones/:id')
  updateMilestone(
    @Param('id') id: string,
    @ZodBody(milestoneInputSchema.partial().extend({ celebrated: z.boolean().optional() })) body: Partial<z.infer<typeof milestoneInputSchema>> & { celebrated?: boolean },
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.board.updateMilestone(id, body, who(user).id);
  }

  @Delete('milestones/:id')
  deleteMilestone(@Param('id') id: string) {
    return this.board.deleteMilestone(id);
  }

  // Cards

  @Get('cards')
  listCards(@Query() raw: Record<string, string>) {
    const query = listQuery.parse(raw);
    return this.board.listCards({
      projectId: query.projectId,
      inbox: query.inbox === 'true',
      archived: query.archived === 'true',
      assigneeId: query.assigneeId,
      from: query.from,
      to: query.to,
    });
  }

  @Get('my-work')
  myWork(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.listCards({ assigneeId: who(user).id });
  }

  @Post('cards')
  createCard(@ZodBody(createCardSchema) body: z.infer<typeof createCardSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.createCard(body, who(user).id);
  }

  @Post('cards/bulk')
  bulk(@ZodBody(bulkCardsSchema) body: z.infer<typeof bulkCardsSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.bulk(body, who(user).id);
  }

  @Get('cards/:id')
  getCard(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.getCard(id, who(user).id);
  }

  @Patch('cards/:id')
  updateCard(@Param('id') id: string, @ZodBody(updateCardSchema) body: z.infer<typeof updateCardSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.updateCard(id, body, who(user).id);
  }

  @Patch('cards/:id/move')
  moveCard(@Param('id') id: string, @ZodBody(moveCardSchema) body: z.infer<typeof moveCardSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.moveCard(id, body.statusId, body.position, who(user).id);
  }

  @Post('cards/:id/convert')
  convert(@Param('id') id: string, @ZodBody(convertCardSchema) body: z.infer<typeof convertCardSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.convert(id, body.to, body.projectId, who(user).id);
  }

  @Delete('cards/:id')
  deleteCard(@Param('id') id: string) {
    return this.board.deleteCard(id);
  }

  @Post('cards/:id/checklist')
  addChecklist(@Param('id') id: string, @ZodBody(checklistInputSchema) body: z.infer<typeof checklistInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addChecklistItem(id, body.text, who(user).id);
  }

  @Patch('checklist/:id')
  updateChecklist(@Param('id') id: string, @ZodBody(updateChecklistSchema) body: z.infer<typeof updateChecklistSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.updateChecklistItem(id, body, who(user).id);
  }

  @Delete('checklist/:id')
  deleteChecklist(@Param('id') id: string) {
    return this.board.deleteChecklistItem(id);
  }

  @Post('cards/:id/comments')
  addComment(@Param('id') id: string, @ZodBody(commentInputSchema) body: z.infer<typeof commentInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addComment(id, body.body, who(user).id);
  }

  @Patch('comments/:id')
  updateComment(@Param('id') id: string, @ZodBody(commentInputSchema) body: z.infer<typeof commentInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.updateComment(id, body.body, who(user).id);
  }

  @Delete('comments/:id')
  deleteComment(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.deleteComment(id, who(user).id);
  }

  @Post('cards/:id/attachments')
  addAttachment(@Param('id') id: string, @ZodBody(attachmentInputSchema) body: z.infer<typeof attachmentInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addAttachment(id, body.artifactId, who(user));
  }

  @Delete('attachments/:id')
  deleteAttachment(@Param('id') id: string) {
    return this.board.deleteAttachment(id);
  }

  @Post('cards/:id/relations')
  addRelation(@Param('id') id: string, @ZodBody(relationInputSchema) body: z.infer<typeof relationInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addRelation(id, body.toId, body.kind, who(user).id);
  }

  @Delete('relations/:id')
  deleteRelation(@Param('id') id: string) {
    return this.board.deleteRelation(id);
  }

  @Post('cards/:id/time')
  addTime(@Param('id') id: string, @ZodBody(timeEntryInputSchema) body: z.infer<typeof timeEntryInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addTimeEntry(id, body.minutes, body.note, who(user).id);
  }

  @Delete('time/:id')
  deleteTime(@Param('id') id: string) {
    return this.board.deleteTimeEntry(id);
  }

  // Templates, views, favorites, focus, notifications

  @Post('templates')
  createTemplate(@ZodBody(templateInputSchema) body: z.infer<typeof templateInputSchema>) {
    return this.board.createTemplate(body);
  }

  @Delete('templates/:id')
  deleteTemplate(@Param('id') id: string) {
    return this.board.deleteTemplate(id);
  }

  @Post('views')
  createView(@ZodBody(savedViewInputSchema) body: z.infer<typeof savedViewInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.createSavedView(body, who(user).id);
  }

  @Delete('views/:id')
  deleteView(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.deleteSavedView(id, who(user).id);
  }

  @Post('favorites')
  toggleFavorite(@ZodBody(favoriteInputSchema) body: z.infer<typeof favoriteInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.toggleFavorite(who(user).id, body.kind, body.refId);
  }

  @Get('focus')
  focus(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.focus(who(user).id);
  }

  @Post('focus')
  addFocus(@ZodBody(focusInputSchema) body: z.infer<typeof focusInputSchema>, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.addFocus(who(user).id, body.cardId);
  }

  @Delete('focus/:cardId')
  removeFocus(@Param('cardId') cardId: string, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.removeFocus(who(user).id, cardId);
  }

  @Get('notifications')
  notifications(@CurrentUser() user?: AuthenticatedUser) {
    return this.board.notifications(who(user).id);
  }

  @Post('notifications/read')
  markRead(@ZodBody(z.object({ ids: z.array(z.string()).optional() })) body: { ids?: string[] }, @CurrentUser() user?: AuthenticatedUser) {
    return this.board.markNotificationsRead(who(user).id, body.ids);
  }
}
