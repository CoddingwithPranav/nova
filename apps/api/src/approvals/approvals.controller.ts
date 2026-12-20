import { Controller, Get, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { decideApprovalSchema, reviewerDecisionSchema } from '@homelab/shared';
import { ZodBody, ZodQuery } from '../common/zod-validation.pipe.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.guard.js';
import { Internal } from '../auth/internal-token.js';

/** A decision made through a provider, which knows who its reviewer is. */
const externalDecisionSchema = z.object({
  decision: reviewerDecisionSchema,
  comment: z.string().max(2000).optional(),
  reviewerId: z.string().min(1).max(64),
  reviewerName: z.string().min(1).max(120),
});
import { ApprovalsService } from './approvals.service.js';

const listQuerySchema = z.object({
  /** Defaults to pending only: the queue is what a reviewer opens this for. */
  all: z.coerce.boolean().optional(),
  workflowRunId: z.string().optional(),
});

@ApiTags('approvals')
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  list(@ZodQuery(listQuerySchema) query: z.infer<typeof listQuerySchema>) {
    return this.approvals.list({
      pending: !query.all,
      ...(query.workflowRunId ? { workflowRunId: query.workflowRunId } : {}),
    });
  }

  /** The topics a phone can choose to be notified about (docs/mobile.md, Push). */
  @Get('topics')
  topics() {
    return this.approvals.topics();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.approvals.get(id);
  }

  /**
   * Records a decision and resumes the run.
   *
   * The reviewer is taken from the session rather than the body: who approved
   * something is not a claim the client gets to make.
   */
  @Post(':id/decide')
  decide(
    @Param('id') id: string,
    @ZodBody(decideApprovalSchema) body: z.infer<typeof decideApprovalSchema>,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.approvals.decide(id, body, user?.id ?? null);
  }

  /**
   * The same decision, made from outside the dashboard.
   *
   * The worker's Discord listener posts here rather than writing the row
   * itself: the compare-and-swap, the resume and the event publishing all live
   * in the service, and a second implementation would be a second thing that
   * can disagree about what a decision does.
   *
   * It carries the reviewer's *provider* identity — a Discord user id and
   * username — which is why it is a separate route from the one above, where
   * the reviewer is taken from the session and the client is not trusted to
   * name them. The caller is authenticated like every other, so it is
   * already trusted; who clicked is established by the Gateway,
   * which is the only thing that can know it.
   *
   * `@Internal()` because the caller is the worker, which has no API key of
   * its own; it presents the token it shares with the API instead.
   */
  @Internal()
  @Post(':id/decide-external')
  decideExternal(
    @Param('id') id: string,
    @ZodBody(externalDecisionSchema) body: z.infer<typeof externalDecisionSchema>,
  ) {
    return this.approvals.decide(id, { decision: body.decision, comment: body.comment }, null, {
      id: body.reviewerId,
      name: body.reviewerName,
    });
  }
}
