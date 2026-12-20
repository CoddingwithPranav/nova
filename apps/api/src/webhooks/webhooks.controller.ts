import {
  All,

  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Public } from '../auth/public.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { WebhooksService } from './webhooks.service.js';

const createSchema = z.object({
  nodeId: z.string().min(1),
  methods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])).min(1).optional(),
  authMode: z.enum(['NONE', 'HMAC_SHA256', 'BEARER']).optional(),
  responseMode: z.enum(['ASYNC', 'SYNC']).optional(),
  waitTimeoutMs: z.number().int().min(1000).max(120_000).optional(),
});

const updateSchema = z.object({
  enabled: z.boolean().optional(),
  responseMode: z.enum(['ASYNC', 'SYNC']).optional(),
});

/**
 * The public delivery route.
 *
 * `@Public()` because it authenticates by token and signature rather than by
 * session — this is the only route besides `/health` outside the global guard,
 * and every refusal it makes answers the same way so it cannot be used to
 * discover which tokens exist.
 */
@ApiTags('webhooks')
@Controller('webhooks')
export class WebhookDeliveryController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Public()
  @All(':token')
  async receive(
    @Param('token') token: string,
    @Req() request: Request & { rawBody?: Buffer },
    @Res() response: Response,
    @Query('wait') wait?: string,
  ): Promise<void> {
    const result = await this.webhooks.receive({
      token,
      method: request.method,
      headers: normaliseHeaders(request.headers),
      query: flattenQuery(request.query),
      body: request.body,
      rawBody: request.rawBody,
      path: request.path,
      wait: wait === '1' || wait === 'true',
    });

    response.status(result.status).json(result.body);
  }
}

/** Management of endpoints, behind the ordinary auth guard. */
@ApiTags('webhooks')
@Controller()
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get('workflows/:id/webhooks')
  list(@Param('id') workflowId: string) {
    return this.webhooks.list(workflowId);
  }

  @Post('workflows/:id/webhooks')
  create(
    @Param('id') workflowId: string,
    @ZodBody(createSchema) body: z.infer<typeof createSchema>,
  ) {
    return this.webhooks.create(workflowId, body);
  }

  @Post('webhook-endpoints/:id/rotate')
  rotate(@Param('id') id: string) {
    return this.webhooks.rotate(id);
  }

  @Patch('webhook-endpoints/:id')
  update(@Param('id') id: string, @ZodBody(updateSchema) body: z.infer<typeof updateSchema>) {
    return this.webhooks.update(id, body);
  }

  @Delete('webhook-endpoints/:id')
  async remove(@Param('id') id: string) {
    await this.webhooks.remove(id);
    return { deleted: true };
  }
}

/**
 * Query values as plain strings.
 *
 * Express parses `a[b]=1` into a nested object and `a=1&a=2` into an array.
 * Neither shape is useful to a workflow binding, so both are reduced to the
 * first scalar — and anything that is neither is dropped rather than
 * stringified into "[object Object]".
 */
function flattenQuery(query: Request['query']): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === 'string') flat[key] = value;
    else if (Array.isArray(value) && typeof value[0] === 'string') flat[key] = value[0];
  }
  return flat;
}

/** Header names lowercased, and multi-value headers reduced to the first. */
function normaliseHeaders(headers: Request['headers']): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    flat[name.toLowerCase()] = Array.isArray(value) ? (value[0] ?? '') : String(value);
  }
  return flat;
}
