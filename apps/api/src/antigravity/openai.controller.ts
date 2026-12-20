import { Controller, Get, Headers, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  AntigravityGateway,
  antigravityErrorResponse,
  antigravityModels,
  framesToCompletion,
  geminiFrameToChunk,
  parseSseFrames,
  reasoningEfforts,
  type ChatCompletionRequest,
  type GeminiPayload,
} from '@homelab/antigravity';
import { AntigravityAccountStore } from './account-store.js';

/**
 * The OpenAI-compatible surface.
 *
 * Kept because it is the reason the standalone server was useful outside its
 * own window: any OpenAI SDK can point at it and reach a signed-in Google
 * account. In the lab it needs **no key of its own** — the global AuthGuard
 * already accepts `Authorization: Bearer <lab api key>` against the `ApiKey`
 * table, so the key an operator mints in Settings is the key that works here.
 * That deletes the whole generated-bearer-key subsystem the server carried.
 *
 * In production the base URL is `https://<host>/api/v1`, because the API is
 * mounted behind `/api`. `x-antigravity-account-id` selects an account and is
 * echoed back, exactly as before, so an existing caller needs only its host
 * changed.
 */
@ApiTags('antigravity')
@Controller('v1')
export class AntigravityOpenAIController {
  private readonly gateway: AntigravityGateway;

  constructor(private readonly accounts: AntigravityAccountStore) {
    this.gateway = new AntigravityGateway(accounts, undefined, {
      requestTimeoutMs: 15 * 60_000,
    });
  }

  @Get('models')
  models() {
    return {
      object: 'list',
      data: antigravityModels().map((model) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: 'antigravity',
        // Not OpenAI's shape, and deliberately additive: a caller that wants
        // to know whether `reasoning_effort` will be accepted has no other way
        // to ask, and an SDK ignores what it does not recognise.
        reasoning_efforts: reasoningEfforts(model.id),
      })),
    };
  }

  @Get('accounts')
  async listAccounts() {
    // Redacted by construction: `AntigravityAccount` has nowhere to put a
    // token. Google's access and refresh tokens never leave the process.
    return { object: 'list', data: await this.accounts.list() };
  }

  @Get('quota')
  async quota(
    @Headers('x-antigravity-account-id') accountId: string | undefined,
    @Res() response: Response,
  ) {
    try {
      response.json(await this.gateway.quota(accountId ?? null));
    } catch (error) {
      const shaped = antigravityErrorResponse(error);
      response.status(shaped.status).json(shaped.body);
    }
  }

  /**
   * One completion, streamed or not.
   *
   * Written against `@Res()` rather than a return value because the streaming
   * half has to own the socket: it writes `text/event-stream` frames and must
   * flush each one. The non-streaming half buffers the frames and answers a
   * single body.
   */
  @Post('chat/completions')
  async completions(
    @Req() request: Request,
    @Res() response: Response,
    @Headers('x-antigravity-account-id') accountId: string | undefined,
  ): Promise<void> {
    const body = request.body as ChatCompletionRequest;

    if (!body?.model || !Array.isArray(body.messages) || body.messages.length === 0) {
      response.status(400).json({
        error: {
          message: 'A model and at least one message are required',
          type: 'invalid_request_error',
          code: 'invalid_request',
        },
      });
      return;
    }

    // Search and custom functions cannot be combined upstream. Refusing here
    // is the point: running without one of them and reporting success is how
    // a caller ends up trusting an ungrounded answer.
    if (body.web_search && body.tools && body.tools.length > 0) {
      response.status(400).json({
        error: {
          message: 'Google Search grounding cannot be combined with function tools',
          type: 'invalid_request_error',
          code: 'invalid_tool_combination',
        },
      });
      return;
    }

    // The client going away must abort the generation rather than leave it
    // holding the account.
    const abort = new AbortController();
    request.on('close', () => abort.abort());

    try {
      const result = await this.gateway.chat(body, accountId ?? null, abort.signal);
      response.setHeader('x-antigravity-account-id', result.accountId);

      if (!result.response.ok) {
        const text = await result.response.text();
        response.status(clamp(result.response.status)).json({
          error: {
            message: text.slice(0, 1000) || `Antigravity answered ${result.response.status}`,
            type: 'upstream_error',
            code: `antigravity_${result.response.status}`,
          },
        });
        return;
      }

      const id = `chatcmpl-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream) {
        response.setHeader('Content-Type', 'text/event-stream');
        response.setHeader('Cache-Control', 'no-cache, no-transform');
        response.setHeader('Connection', 'keep-alive');
        // nginx buffers server-sent events by default and nothing errors when
        // it does — the stream simply appears to stall. The deployed config
        // turns buffering off for the job stream; this header says so per
        // response for any proxy that honours it.
        response.setHeader('X-Accel-Buffering', 'no');
        response.flushHeaders();

        let terminal = false;
        for await (const frame of frames(result.response)) {
          response.write(
            `data: ${JSON.stringify(geminiFrameToChunk(frame, id, result.effectiveModel, created))}\n\n`,
          );
          if (finished(frame)) terminal = true;
        }

        if (!terminal) {
          // An SSE response whose headers are already sent cannot become a
          // non-200, so the only honest way to report a truncated stream is a
          // final frame that says so.
          response.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: result.effectiveModel,
              choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
              error: { message: 'Antigravity ended the stream before a terminal frame' },
            })}\n\n`,
          );
        }

        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }

      const collected: GeminiPayload[] = [];
      for await (const frame of frames(result.response)) collected.push(frame);
      if (!collected.some(finished)) {
        throw new Error('Antigravity ended the stream before a terminal frame');
      }
      response.json(framesToCompletion(collected, id, result.effectiveModel, created));
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      const shaped = antigravityErrorResponse(error);
      response.status(shaped.status).json(shaped.body);
    }
  }
}

function clamp(status: number): number {
  return status >= 400 && status <= 599 ? status : 502;
}

function finished(frame: GeminiPayload): boolean {
  const payload = frame.response ?? frame;
  return (payload.candidates ?? []).some((candidate) => Boolean(candidate.finishReason));
}

async function* frames(response: Response | globalThis.Response): AsyncGenerator<GeminiPayload> {
  const reader = (response as globalThis.Response).body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseFrames(buffer);
      buffer = parsed.remainder;
      for (const frame of parsed.frames) yield frame as GeminiPayload;
    }
    for (const frame of parseSseFrames(buffer).frames) yield frame as GeminiPayload;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
