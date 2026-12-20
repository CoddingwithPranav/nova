import {
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  RequestMethod,
  Sse,
} from '@nestjs/common';
import { z } from 'zod';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { ApiTags } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import {
  createNovaConversationSchema,
  novaConfirmSchema,
  type NovaConfirmBody,
  novaTurnSchema,
  updateNovaConversationSchema,
  type NovaEvent,
} from '@homelab/shared';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { NovaConversationsService } from './conversations.service.js';
import { NovaService } from './nova.service.js';
import { NovaMemoryService, type StoredFact } from './memory.service.js';

/**
 * An SSE route that takes a POST.
 *
 * Nest's `@Sse` is GET by default, which is right for a broadcast and wrong for
 * a turn: a turn carries a body and mutates the conversation, and a GET that
 * does either is a route a browser will prefetch and a proxy will cache.
 */
const SSE_POST = { [METHOD_METADATA]: RequestMethod.POST };

/**
 * Nova's surface.
 *
 * Never `@Public()` — the global AuthGuard covers it, and it must: these routes
 * can start a run that spends quota and publishes.
 */
@ApiTags('nova')
@Controller('nova')
export class NovaController {
  constructor(
    private readonly nova: NovaService,
    private readonly conversations: NovaConversationsService,
    private readonly memory: NovaMemoryService,
  ) {}

  /** What Nova has indexed, by corpus. */
  @Get('memory')
  memoryStats() {
    return this.memory.stats();
  }

  /**
   * Starts rebuilding the `doc` corpus from the repo's own writing.
   *
   * Returns immediately — the rebuild is minutes of work and a proxied
   * response idle for 100 seconds becomes a 524. Watch `GET /nova/memory` for
   * progress. Safe at any time: it replaces `doc` rows wholesale and never
   * touches `fact` rows, which were learned rather than indexed.
   */
  /**
   * What Nova has been told, and a way to take it back.
   *
   * A memory nobody can read or correct is one nobody trusts — and a wrong
   * fact is worse than a missing one, because it is recalled confidently for
   * ever. Facts only: the `doc` corpus belongs to the reindex.
   */
  /**
   * Nova's memory as a brain — neurons, synapses and positions, no content.
   * Content is per neuron, on the route below, so opening the brain moves a
   * few tens of kilobytes rather than every fact and page.
   */
  @Get('memory/graph')
  memoryGraph() {
    return this.memory.graph();
  }

  /**
   * A query parameter, not a path segment: a doc neuron's id is a path
   * (`doc:docs/adr/0037.md`), and nginx decodes `%2F` when it strips `/api`.
   */
  @Get('memory/neuron')
  async memoryNeuron(@Query('id') id: string) {
    if (!id) throw new NotFoundException('No neuron with that id.');
    const neuron = await this.memory.neuron(id);
    if (!neuron) throw new NotFoundException('No neuron with that id.');
    return neuron;
  }

  @Get('memory/facts')
  async facts(): Promise<{ data: StoredFact[] }> {
    return { data: await this.memory.facts() };
  }

  @Delete('memory/facts/:id')
  async forget(@Param('id') id: string): Promise<{ ok: boolean; error?: string }> {
    return this.memory.forget(id);
  }

  @Post('memory/reindex')
  reindex() {
    return this.memory.start(process.cwd());
  }

  @Get('conversations')
  async listConversations() {
    // Wrapped, like `/antigravity/conversations`: the dashboard reads `data`,
    // and the bare array this returned left the conversation menu empty and
    // every header reading "Untitled".
    return { data: await this.conversations.list() };
  }

  /** The conversation's tool calls, with summaries and timing, for Activity. */
  @Get('conversations/:id/activity')
  activity(@Param('id') id: string) {
    return this.nova.activity(id);
  }

  @Post('conversations')
  createConversation(@ZodBody(createNovaConversationSchema) body: { credentialId: string; model: string }) {
    return this.conversations.create(body);
  }

  @Get('conversations/:id')
  getConversation(@Param('id') id: string) {
    return this.conversations.get(id);
  }

  @Patch('conversations/:id')
  updateConversation(
    @Param('id') id: string,
    @ZodBody(updateNovaConversationSchema) body: z.infer<typeof updateNovaConversationSchema>,
  ) {
    return this.conversations.update(id, body);
  }

  /** Clear all history. A conversation mid-turn is kept and counted as skipped. */
  @Delete('conversations')
  removeAllConversations() {
    return this.conversations.removeAll(this.nova.busyConversations());
  }

  @Delete('conversations/:id')
  removeConversation(@Param('id') id: string) {
    return this.conversations.remove(id);
  }

  /** One turn. The stream stays open across every tool call it makes. */
  @Sse('conversations/:id/messages', SSE_POST)
  send(@Param('id') id: string, @ZodBody(novaTurnSchema) body: { content: string }) {
    return stream(this.nova.send(id, body), () => this.nova.stop(id));
  }

  /**
   * Turns nobody asked for — Nova coming back to say a render finished.
   *
   * A GET, and a broadcast: the page holds one open while Nova is on screen,
   * and every follow-up on the conversation arrives here as the same
   * `NovaEvent`s a typed turn streams, so it renders with the same code. A
   * ping every 25 s keeps an idle proxy from closing it; the page reconnects
   * when it does anyway.
   */
  @Sse('conversations/:id/events')
  events(@Param('id') id: string): Observable<{ data: NovaEvent | { type: 'ping' } }> {
    return new Observable((subscriber) => {
      const unsubscribe = this.nova.subscribe(id, (event) => subscriber.next({ data: event }));
      const ping = setInterval(() => subscriber.next({ data: { type: 'ping' } }), 25_000);
      ping.unref?.();
      subscriber.next({ data: { type: 'ping' } });
      return () => {
        clearInterval(ping);
        unsubscribe();
      };
    });
  }

  /**
   * Answers a confirmation the turn is blocked on.
   *
   * A separate request rather than something on the stream, because the stream
   * only runs one way. `resolved: false` means nothing was waiting — a double
   * press, or a gate that already timed out — which is not an error.
   */
  /**
   * Stops the conversation's running turn, now.
   *
   * Aborting the fetch is not enough on its own: the stream's teardown waits
   * for the generator's next event, which during a long tool call is minutes.
   */
  @Post('conversations/:id/stop')
  stop(@Param('id') id: string) {
    return this.nova.stop(id);
  }

  @Post('conversations/:id/confirm/:callId')
  confirm(
    @Param('id') id: string,
    @Param('callId') callId: string,
    @ZodBody(novaConfirmSchema) body: NovaConfirmBody,
  ) {
    if ('approved' in body) return this.nova.answer(id, callId, body.approved);
    if ('values' in body) return this.nova.answerFields(id, callId, body.values);
    if ('save' in body) return this.nova.answerSave(id, callId, body.save);
    return this.nova.choose(id, callId, body.toolId);
  }
}

/**
 * The generator, as an Observable Nest can stream.
 *
 * The cleanup path matters more than the happy one: when the client
 * disconnects, Nest unsubscribes, and `generator.return()` is what runs the
 * service's `finally` — which aborts the loop, releases any confirmation still
 * waiting on a person who has gone, and settles the transcript. Without it an
 * abandoned stream would leave a turn reading as though it had finished, and an
 * Antigravity account's queue slot held until the process restarted.
 */
function stream(
  generator: AsyncGenerator<NovaEvent>,
  onClose?: () => void,
): Observable<{ data: NovaEvent }> {
  return new Observable<{ data: NovaEvent }>((subscriber) => {
    let closed = false;
    let completed = false;

    void (async () => {
      try {
        for await (const event of generator) {
          if (closed) break;
          subscriber.next({ data: event });
        }
        completed = true;
        if (!closed) subscriber.complete();
      } catch (error) {
        if (!closed) {
          subscriber.next({
            data: {
              type: 'error',
              message: error instanceof Error ? error.message : 'The turn failed',
              code: null,
            },
          });
          subscriber.complete();
        }
      }
    })();

    return () => {
      closed = true;
      // Before `return()`, which queues behind the pending `next()` and so
      // does nothing until the turn next emits.
      if (!completed) onClose?.();
      void generator.return(undefined as never).catch(() => undefined);
    };
  });
}
