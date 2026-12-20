import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  AntigravityGateway,
  antigravityErrorResponse,
  antigravityHttpFailure,
  frameFinished,
  frameText,
  frameThought,
  frameToolCalls,
  readFrames,
  type ChatCompletionRequest,
  type ChatMessage,
} from '@homelab/antigravity';
import { canonicalModel, MODEL_FALLBACKS, reasoningEfforts } from '@homelab/antigravity';
import { homePlace } from '@homelab/shared';
import { errorCodeOf, FailureCode } from '@homelab/tool-sdk';
import { runAgent, type AgentFrame, type AgentMessage } from '@homelab/agent';
import type {
  NovaSaveAnswer,
  PlacesSettings,
  AntigravityToolCall,
  NovaActivity,
  NovaConversationDto,
  NovaEvent,
  NovaMessageStatus,
  NovaTurn,
} from '@homelab/shared';
import { AntigravityAccountStore } from '../antigravity/account-store.js';
import { NovaConversationsService } from './conversations.service.js';
import { McpService, type McpTurnTools } from '../mcp/mcp.service.js';
import { NovaToolbox } from './toolbox.js';
import { NovaMemoryService } from './memory.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { Channel } from './channel.js';
import { buildActivity } from './activity.js';
import { mcpPrompt, QUICK_TOOLS_PROMPT, SYSTEM_PROMPT, SPOKEN_PROMPT } from './prompt.js';
import { isLowRiskCall } from './low-risk.js';
import { toolRegistry } from '@homelab/tool-registry';

/**
 * How long a confirmation may sit unanswered.
 *
 * The turn holds its Antigravity account's queue slot while it waits, which is
 * deliberate — the operator is looking at the orb and answering takes a second.
 * But a tab closed mid-question would otherwise hold that slot until the
 * process restarts, so an unanswered gate declines itself. Declining is the
 * safe direction: nothing was spent.
 */
const CONFIRM_TIMEOUT_MS = 10 * 60_000;
/**
 * How long a save card offered by a follow-up stays answerable. It blocks
 * nothing, so it can wait far longer than a gate; the draft itself lasts a
 * week, and the card is in memory, so a restart forgets it (not the draft).
 */
const DETACHED_SAVE_MS = 6 * 60 * 60_000;

/** How often, and for how long, a finished turn's unfinished work is watched. */
const FOLLOW_UP_POLL_MS = 5_000;
const FOLLOW_UP_MAX_MS = 6 * 60 * 60_000;

/**
 * What a follow-up turn is handed in place of a question. A user-role message
 * the transcript never stores: the loop only persists assistant and tool
 * messages, so the operator sees Nova's report and not this.
 */
function followUpNotice(refs: { jobId?: string; runId?: string }[]): string {
  const named = refs
    .map((ref) => (ref.runId ? `run ${ref.runId}` : `job ${ref.jobId}`))
    .join(', ');
  return (
    `[Automatic notice from the lab, not typed by the operator] The work you started earlier has ` +
    `finished: ${named}. Call check on it, then tell the operator in one or two natural sentences, ` +
    `the way a colleague leaning in would — open with what finished ("Your video is ready — …"), ` +
    `or what failed and why. The operator may have moved on to something else; do not repeat ` +
    `anything already said in this conversation, and if the last exchange was about something ` +
    `else, end by offering to carry on with it. No preamble, no sentence before check. Do not ` +
    `start any new work.`
  );
}

/**
 * Nova: one turn of the agent loop, streamed.
 *
 * Like an Antigravity chat turn this is not a Job — it streams, and ADR 0005's
 * rule is about *work*, which is what this starts rather than what it is. What
 * it starts goes through the job pipeline in the ordinary way, because Nova
 * writes a graph and hands it to the orchestrator rather than executing a
 * pipeline itself (docs/adr/0037).
 *
 * The transcript is persisted as the loop reports it, message by message,
 * rather than rebuilt from deltas at the end: a rebuild is where a turn the
 * operator interrupted stops being distinguishable from one that finished.
 */
/** What an open gate is eventually settled with. */
type NovaAnswer =
  | { kind: 'confirm'; approved: boolean }
  | { kind: 'choice'; toolId: string | null }
  | { kind: 'fields'; values: Record<string, string> | null }
  | { kind: 'save'; save: NovaSaveAnswer | null };

type FieldsAnswer = Extract<NovaAnswer, { kind: 'fields' }>;
const FIELDS_DECLINED: FieldsAnswer = { kind: 'fields', values: null };
type SaveAnswer = Extract<NovaAnswer, { kind: 'save' }>;
/** An unanswered save card keeps nothing — the draft expires on its own. */
const SAVE_DECLINED: SaveAnswer = { kind: 'save', save: null };

interface Gate {
  kind: NovaAnswer['kind'];
  settle: (answer: NovaAnswer) => void;
}

@Injectable()
export class NovaService {
  private readonly logger = new Logger(NovaService.name);
  private readonly gateway: AntigravityGateway;

  /**
   * Gates waiting on an operator, keyed `<conversationId>:<callId>`.
   *
   * Two kinds now — a yes/no and a pick-one — through one map, because
   * everything else about them is identical: both block the turn, both decline
   * themselves after ten minutes, and both are released by the same teardown.
   * The kind is stored beside the resolver so a timeout knows which shape of
   * refusal to settle with.
   */
  private readonly pending = new Map<string, Gate>();
  /** Save cards a follow-up offered, answerable after its turn ended. */
  private readonly detachedSaves = new Map<string, (save: NovaSaveAnswer | null) => void>();

  /**
   * Conversations with a turn in flight, and a follow-up waiting for each to
   * end. A follow-up never interleaves with a turn the operator started.
   */
  private readonly active = new Map<string, Promise<void>>();

  /**
   * Each conversation's running turns, so Stop can reach them directly.
   *
   * A stream's teardown runs through `generator.return()`, and an async
   * generator's `return()` queues behind the `next()` already waiting — so
   * while Nova was blocked in a tool (a fifty-second `check`, a render) Stop
   * did nothing until the next event happened to arrive. Aborting the turn's
   * own controller does not wait on anything.
   */
  private readonly turns = new Map<string, Set<AbortController>>();

  /**
   * Who is listening for turns nobody asked for, per conversation.
   *
   * A follow-up used to run with its events thrown away — persisted, so the
   * report existed, but the page only saw it once something made it re-read
   * the transcript, and a voice session never spoke it. The operator learned a
   * render had finished by asking "is it done?". The page holds one stream on
   * `GET /nova/conversations/:id/events` and the voice socket subscribes too;
   * both are handed the follow-up's events as they happen.
   */
  private readonly listeners = new Map<string, Set<(event: NovaEvent) => void>>();

  /** Conversations with a follow-up report running; a new turn waits for it. */
  private readonly reporting = new Set<string>();

  /** Hears every unprompted turn on a conversation. Returns the unsubscribe. */
  subscribe(conversationId: string, listener: (event: NovaEvent) => void): () => void {
    const set = this.listeners.get(conversationId) ?? new Set();
    set.add(listener);
    this.listeners.set(conversationId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(conversationId);
    };
  }

  private publish(conversationId: string, event: NovaEvent): void {
    for (const listener of this.listeners.get(conversationId) ?? []) {
      try {
        listener(event);
      } catch (cause) {
        this.logger.warn(`A Nova listener on ${conversationId} threw`, String(cause));
      }
    }
  }

  /** Stops every turn running on a conversation, now. */
  /** Conversations with a turn or a follow-up report in flight — never deleted from under them. */
  busyConversations(): string[] {
    return [...new Set([...this.active.keys(), ...this.turns.keys(), ...this.reporting])];
  }

  stop(conversationId: string): { stopped: number } {
    const running = this.turns.get(conversationId);
    if (!running) return { stopped: 0 };
    for (const controller of running) controller.abort();
    this.releaseGates(conversationId);
    return { stopped: running.size };
  }

  constructor(
    private readonly accounts: AntigravityAccountStore,
    private readonly conversations: NovaConversationsService,
    private readonly toolbox: NovaToolbox,
    private readonly memory: NovaMemoryService,
    private readonly labSettings: LabSettingsService,
    private readonly mcp: McpService,
  ) {
    this.gateway = new AntigravityGateway(accounts, undefined, {
      requestTimeoutMs: 15 * 60_000,
    });
  }

  /**
   * Answers a pending confirmation.
   *
   * Returns false when nothing was waiting — a double-press, or a gate that
   * already timed out. That is not an error worth failing the request over;
   * the page just learns the button did nothing.
   */
  answer(conversationId: string, callId: string, approved: boolean): { resolved: boolean } {
    return this.settle(conversationId, callId, { kind: 'confirm', approved });
  }

  /**
   * Which tool the operator picked off a choose-a-tool card. `null` is "none of
   * these", which declines exactly as an unanswered card eventually does.
   */
  choose(conversationId: string, callId: string, toolId: string | null): { resolved: boolean } {
    return this.settle(conversationId, callId, { kind: 'choice', toolId });
  }

  /** The operator's picks off a fields card. `null` is Cancel. */
  answerFields(
    conversationId: string,
    callId: string,
    values: Record<string, string> | null,
  ): { resolved: boolean } {
    return this.settle(conversationId, callId, { kind: 'fields', values });
  }

  /** The save card's answer: keep the draft under a name, or `null` to discard. */
  answerSave(conversationId: string, callId: string, save: NovaSaveAnswer | null): { resolved: boolean } {
    const settled = this.settle(conversationId, callId, { kind: 'save', save });
    if (settled.resolved) return settled;
    const detached = this.detachedSaves.get(`${conversationId}:${callId}`);
    if (!detached) return settled;
    detached(save);
    return { resolved: true };
  }

  private settle(conversationId: string, callId: string, answer: NovaAnswer): { resolved: boolean } {
    const key = `${conversationId}:${callId}`;
    const gate = this.pending.get(key);
    // Nothing waiting: the turn moved on, or the gate already timed out. The
    // page just learns the button did nothing.
    if (!gate) return { resolved: false };
    this.pending.delete(key);
    gate.settle(answer);
    return { resolved: true };
  }

  async *send(conversationId: string, turn: NovaTurn): AsyncGenerator<NovaEvent> {
    const conversation = await this.conversations.get(conversationId);
    await this.ensureAccountUsable(conversation);

    await this.conversations.appendUser(conversationId, turn.content);
    // The question as a placeholder title now; a proper name once answered.
    const first = await this.conversations.titleFrom(conversationId, turn.content);

    // Retrieved once per turn, from the question that was actually asked.
    // ~5 ms locally, so it costs nothing perceptible; a failure returns null
    // and the turn proceeds on the tools alone.
    const recalled = await this.memory.context(turn.content);
    if (recalled) yield { type: 'recalled', ids: recalled.neurons };

    yield* this.run(conversationId, turn, recalled?.text ?? null);
    if (first) void this.nameConversation(conversation, turn);
  }

  /**
   * A short name for a conversation, written by the model after its first turn.
   *
   * The first message verbatim made a rail of "hi", "hi", "h" and "hi" — no
   * way to tell one conversation from another. The first turn's question is
   * what the conversation is about, so it is summarised into three to six
   * words. Best effort: the placeholder title stays on any failure.
   */
  private async nameConversation(conversation: NovaConversationDto, turn: NovaTurn): Promise<void> {
    try {
      const signal = AbortSignal.timeout(30_000);
      const response = await this.askWithFallback(
        conversation,
        { content: turn.content },
        [
          {
            role: 'system',
            content:
              'Name this conversation in three to six words, Title Case, no quotes, no trailing ' +
              'punctuation. Say what it is about, not that it is a conversation. For a bare greeting, ' +
              'answer "Quick Chat". Reply with the name only.',
          },
          { role: 'user', content: turn.content.slice(0, 2000) },
        ],
        [],
        signal,
        () => undefined,
      );
      let text = '';
      for await (const frame of readFrames(response)) text += frameText(frame) ?? '';
      const title = text.trim().split('\n')[0]!.replace(/^["'*#\s]+|["'.*\s]+$/g, '').slice(0, 60);
      if (title) await this.conversations.rename(conversation.id, title);
    } catch (error) {
      this.logger.debug?.(`Could not name conversation ${conversation.id}: ${String(error)}`);
    }
  }

  /**
   * The loop, drained onto one stream.
   *
   * Two things emit: the loop itself, and the confirmation gate — which has to
   * speak from *inside* `deps.confirm`, while the loop is blocked awaiting it.
   * A promise cannot yield, so both push into a `Channel` and the route reads
   * that.
   */
  private async *run(
    conversationId: string,
    turn: NovaTurn,
    recalled: string | null = null,
    notice: string | null = null,
  ): AsyncGenerator<NovaEvent> {
    // One turn at a time per conversation, so a follow-up waits for the
    // operator's turn to end rather than writing into the middle of it.
    let release!: () => void;
    const previous = this.active.get(conversationId);
    const mine = new Promise<void>((resolve) => (release = resolve));
    this.active.set(conversationId, mine);
    // And a turn the operator starts while Nova is mid-report waits for her
    // to finish the sentence — two turns writing one transcript at once is
    // how answers interleave.
    if (previous && (notice || this.reporting.has(conversationId))) await previous;

    try {
      yield* this.runTurn(conversationId, turn, recalled, notice);
    } finally {
      release();
      if (this.active.get(conversationId) === mine) this.active.delete(conversationId);
    }
  }

  private async *runTurn(
    conversationId: string,
    turn: NovaTurn,
    recalled: string | null,
    notice: string | null,
  ): AsyncGenerator<NovaEvent> {
    /** Nobody is watching a follow-up: nothing it asks can be answered. */
    const unattended = notice !== null;
    /** What this turn started, to report on when it finishes after the turn does. */
    const started: { jobId?: string; runId?: string }[] = [];
    const conversation = await this.conversations.get(conversationId);
    const controller = new AbortController();
    const running = this.turns.get(conversationId) ?? new Set<AbortController>();
    running.add(controller);
    this.turns.set(conversationId, running);
    // Stop ends the stream at once: the page hears `done` now, and the
    // driver finishes its own persistence behind it.
    controller.signal.addEventListener(
      'abort',
      () => {
        channel.push({ type: 'done', status: 'stopped' });
        channel.close();
      },
      { once: true },
    );
    const channel = new Channel<NovaEvent>();
    /**
     * Tool ids the operator picked off a card this turn, each good for exactly
     * one run. Per turn rather than per conversation: an authority granted for
     * one request must not still be standing three questions later.
     */
    const chosen = new Set<string>();
    /**
     * What the operator picked off a fields card this turn, `<toolId>|<field>`
     * → value, so proposing a plan and then running it asks once.
     */
    const answered = new Map<string, string>();

    let status: NovaMessageStatus = 'stopped';
    let announced = false;
    /** Who actually answered, stamped on every assistant row this turn writes. */
    let answeredBy: { model: string; accountId: string } | null = null;

    // Read before the loop: the reference of the most-used tools, which saves
    // the two lookup steps a request used to open with. Cached in the toolbox.
    const quick = await this.toolbox.quickReference().catch(() => '');
    // Read once per turn: flipping the switch mid-turn changes the next one.
    // A read that fails falls towards asking, the direction nothing is spent.
    const lab = await this.labSettings.get().catch(() => null);
    const autoApprove = lab?.nova.autoApprove ?? false;
    const autoApproveSafe = lab?.nova.autoApproveSafe ?? false;
    const context = turnContext(lab?.places ?? { homeId: null, places: [] }, turn.position, new Date());
    // Read from the cache, once per turn: the loop holds the list fixed for
    // the turn anyway, and a server that is down must not delay a question
    // that never needed it. A failed read is a turn without MCP, not no turn.
    const meta = this.toolbox.definitions();
    const external: McpTurnTools = await this.mcp
      .turnTools(new Set(meta.map((tool) => tool.name)))
      .catch(() => ({ tools: [], routes: new Map(), servers: [] }));
    const describe = (name: string, args: unknown) => describeMcp(external, name, args) ?? this.toolbox.summarise(name, args);

    const driver = (async () => {
      try {
        const events = runAgent(
          [
            { role: 'system', content: this.systemPrompt(turn, quick, external.servers) },
            { role: 'system', content: context },
            ...(recalled ? [{ role: 'system' as const, content: recalled }] : []),
            ...toAgentMessages(conversation),
            ...(notice ? [{ role: 'user' as const, content: notice }] : []),
          ],
          [...meta, ...external.tools],
          {
            chat: async (messages, tools, signal) => {
              const result = await this.askWithFallback(
                conversation,
                turn,
                messages,
                tools,
                signal,
                (model, accountId, asked) => {
                  // The catalogue id that was asked, not the gateway's
                  // effective name ("gemini-3.8-flash-medium"): it is what the
                  // conversation's own `model` is compared against, and the two
                  // spellings never match.
                  answeredBy = { model: asked, accountId };
                  if (announced) return;
                  announced = true;
                  channel.push({ type: 'start', model, accountId });
                },
              );
              return toAgentFrames(result);
            },

            // The signal is threaded through rather than dropped. Without it,
            // aborting a turn left whatever it had already called running on
            // unobserved — the operator stops Nova and the work carries on.
            invoke: async (name, args, signal, callId) => {
              // `choose_tool` is the one meta-tool whose work is asking the
              // operator something, so it is answered here rather than in the
              // toolbox: the channel and the gate map both live at this level.
              if (name === 'choose_tool') {
                return this.chooseTool(conversationId, callId, args, channel, chosen, controller.signal);
              }
              if (name === 'choose_option') {
                return this.chooseOption(conversationId, callId, args, channel, controller.signal);
              }
              if (name === 'save_workflow') {
                if (unattended) return this.offerSaveLater(conversationId, callId, args, channel);
                return this.offerSave(conversationId, callId, args, channel, controller.signal);
              }
              const route = external.routes.get(name);
              if (route) return this.mcp.call(route, args, signal);
              // The signal is threaded through rather than dropped. Without it,
              // aborting a turn left whatever it had already called running on
              // unobserved — the operator stops Nova and the work carries on.
              return this.toolbox.invoke(name, args, signal);
            },

            // Ahead of the spend gate, so the confirm card names the account
            // that will actually be used and not the model's first draft.
            prepare: async ({ callId, name, args }) => {
              const prepared = await this.toolbox.prepareCall(name, withDevicePosition(name, args, turn.position), answered);
              if (prepared.errors.length > 0) return { error: prepared.errors.join(' ') };
              if (prepared.pending.length === 0) return { args: prepared.args };
              if (unattended) return { error: 'Nobody is here to choose. Report what finished; start nothing.' };

              channel.push({
                type: 'fields',
                callId,
                purpose: describe(name, args),
                fields: prepared.pending,
              });
              const answer = await this.openGate(conversationId, callId, controller.signal, FIELDS_DECLINED);
              channel.push({ type: 'fields_answered', callId, values: answer.values });

              if (!answer.values) {
                const labels = prepared.pending.map((field) => field.label).join(', ');
                return {
                  error:
                    `The operator cancelled instead of choosing ${labels}. Do not retry this call; ` +
                    'ask what they would prefer.',
                };
              }
              for (const [key, value] of Object.entries(answer.values)) {
                const as = prepared.rememberAs.get(key);
                if (as) answered.set(as, value);
              }
              return { args: prepared.apply(answer.values) };
            },

            confirm: async ({ callId, name, args }) => {
              // A tool the operator picked off a card a moment ago is already
              // authorised. Asking twice for one action — "which one?" then
              // "are you sure?" — is the thing that makes a chooser worse than
              // no chooser. Single-use, so the authority does not outlive the
              // choice it came from.
              const toolId = (args as { toolId?: unknown } | null)?.toolId;
              if (name === 'run_tool' && typeof toolId === 'string' && chosen.delete(toolId)) {
                return true;
              }
              // A follow-up only reports. Spending with nobody watching the
              // confirm card would be the one thing the gate exists to stop.
              if (unattended) return false;
              // The operator turned the gate off in Nova's header. Their
              // choice, made once and knowingly; the call still shows in
              // Activity as it runs.
              if (autoApprove) return true;
              // Harmless calls only — nothing published, sent or scarce spent.
              if (autoApproveSafe && isLowRiskCall(name, args, manifestOf)) return true;

              channel.push({
                type: 'confirm',
                callId,
                name,
                summary: describe(name, args),
                cost: external.routes.has(name)
                  ? `Whatever ${external.routes.get(name)!.serverName} does with it — an outside MCP server, not metered by the lab.`
                  : this.toolbox.cost(name, args),
              });
              const answer = await this.openGate(conversationId, callId, controller.signal, {
                kind: 'confirm' as const,
                approved: false,
              });
              return answer.approved;
            },
          },
          { signal: controller.signal },
        );

        for await (const event of events) {
          switch (event.type) {
            case 'delta':
            case 'thought':
              channel.push(event);
              break;

            case 'tool_start':
              channel.push({
                type: 'tool_start',
                callId: event.callId,
                name: event.name,
                summary: describe(event.name, event.args),
              });
              break;

            case 'tool_end':
              if (event.ok && (event.name === 'run_tool' || event.name === 'run_workflow' || event.name === 'retry_run')) {
                const { ref } = refFields(event.result);
                if (ref) started.push(ref);
              }
              channel.push({
                type: 'tool_end',
                callId: event.callId,
                name: event.name,
                ok: event.ok,
                summary: resultSummary(event.ok, event.result),
                ...refFields(event.result),
              });
              break;

            case 'declined':
              channel.push(event);
              break;

            case 'message':
              await this.persist(conversationId, event.message, answeredBy);
              break;

            case 'done':
              status = event.status;
              break;
          }
        }
      } catch (error) {
        const shaped = antigravityErrorResponse(error);
        // The shaped message is deliberately "Internal server error" on a 500,
        // which is right for the wire and useless here — so the cause is
        // logged beside it. Without this a failed turn says nothing at all.
        this.logger.warn(
          `Nova turn on ${conversationId} failed: ${shaped.body.error.message}`,
          error instanceof Error ? (error.stack ?? error.message) : String(error),
        );
        channel.push({
          type: 'error',
          message: shaped.body.error.message,
          code: shaped.body.error.code,
        });
      } finally {
        // A turn cut short keeps what arrived, and says so. Recorded before
        // `done` reaches the client so a page that reloads on it reads the
        // settled transcript rather than racing the write.
        if (status !== 'complete') {
          await this.conversations
            .markLastStatus(conversationId, status)
            .catch((cause: unknown) =>
              this.logger.error(`Could not settle the Nova turn on ${conversationId}`, cause),
            );
        }
        channel.push({ type: 'done', status });
        channel.close();
        // Whatever ended the turn, not only a complete one: stopping a turn
        // does not stop the job it started. A turn cut off mid-`check` — a
        // dropped stream, stray audio starting another turn — left a Flow
        // clip that finished a minute later with nobody ever told.
        if (!unattended && started.length > 0) {
          void this.followUp(conversationId, started, turn);
        }
      }
    })();

    try {
      yield* channel.drain();
    } finally {
      // The client left, or the route was torn down. Stop the loop, release
      // every gate still waiting on a person who is no longer there, and let
      // the driver finish its own persistence.
      controller.abort();
      this.releaseGates(conversationId);
      await driver.catch(() => undefined);
      running.delete(controller);
      if (running.size === 0) this.turns.delete(conversationId);
    }
  }

  /**
   * Comes back when work a turn started finishes after the turn has ended.
   *
   * A Flow render is minutes and a workflow can be an hour; Nova's turn ends
   * long before, and the operator used to have to ask again to learn it was
   * done. This watches what the turn started and, once all of it has settled,
   * runs one more turn that reads the result and says it — persisted like any
   * other, so the page picks it up on its next read. Anything that was already
   * finished inside the turn (a `check` with `waitSeconds` that saw it end) is
   * skipped, since Nova has already reported it.
   *
   * In memory, not durable: a restart of the API forgets what it was watching.
   * The work itself is unaffected, only the unprompted report is lost.
   */
  private async followUp(
    conversationId: string,
    refs: { jobId?: string; runId?: string }[],
    turn: NovaTurn,
  ): Promise<void> {
    try {
      const open = [];
      for (const ref of refs) if (!(await this.toolbox.settled(ref))) open.push(ref);
      if (open.length === 0) return;

      const deadline = Date.now() + FOLLOW_UP_MAX_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, FOLLOW_UP_POLL_MS).unref?.());
        const states = await Promise.all(open.map((ref) => this.toolbox.settled(ref)));
        if (states.every(Boolean)) break;
      }

      this.reporting.add(conversationId);
      for await (const event of this.run(
        conversationId,
        { content: 'follow-up', spoken: turn.spoken ?? false },
        null,
        followUpNotice(open),
      )) {
        this.publish(conversationId, event);
      }
    } catch (error) {
      this.logger.warn(
        `Nova follow-up on ${conversationId} failed`,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.reporting.delete(conversationId);
    }
  }

  /**
   * One completion, walking the model ladder on a rate limit.
   *
   * **A 429 is about the model before it is about the account.** Every text
   * node in the lab gets this from `askAntigravity`, which walks
   * `MODEL_FALLBACKS` — but that is the one-shot Q&A path and sends no tools,
   * so Nova goes through `gateway.chat()` directly and would otherwise be the
   * only caller in the lab that fails hard where the others recover. Measured
   * on nova the day this was written: `gemini-flash` answered "Resource has
   * been exhausted" while the same account served `claude-sonnet-4-6`
   * instantly and every quota bucket read 100%.
   *
   * Nothing is submitted on a 429, so the ladder ends where it started and no
   * request moves to another account — this is not the account walk ADR 0032
   * forbids.
   */
  private async askWithFallback(
    conversation: NovaConversationDto,
    turn: NovaTurn,
    messages: AgentMessage[],
    tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
    signal: AbortSignal,
    onStart: (model: string, accountId: string, asked: string) => void,
  ): Promise<Response> {
    const asked = canonicalModel(conversation.model);
    const ladder = [asked, ...MODEL_FALLBACKS.filter((model) => model !== asked)];

    let lastCapacityFailure: unknown = null;

    for (const [index, model] of ladder.entries()) {
      const result = await this.gateway.chat(
        this.request(conversation, turn, messages, tools, model),
        conversation.credentialId,
        signal,
      );

      if (result.response.ok) {
        onStart(result.effectiveModel, result.accountId, model);
        return result.response;
      }

      // The body is the provider's own words, and it is the only place the
      // reason is written down. Reading it consumes the response, which is
      // correct: a non-ok response has no frames to stream.
      const body = await result.response.text();
      const failure = antigravityHttpFailure(result.response, result.accountId, body);

      const outOfCapacity = errorCodeOf(failure) === FailureCode.RATE_LIMITED;
      if (!outOfCapacity || index === ladder.length - 1) throw failure;

      lastCapacityFailure = failure;
      this.logger.warn(
        `Antigravity has no capacity for ${model} on ${result.accountId}; asking ${ladder[index + 1]} instead`,
      );
    }

    throw lastCapacityFailure;
  }

  private systemPrompt(turn: NovaTurn, quick = '', mcpServers: readonly string[] = []): string {
    const reference = quick ? `\n\n${QUICK_TOOLS_PROMPT}\n${quick}` : '';
    const mcp = mcpServers.length > 0 ? `\n\n${mcpPrompt(mcpServers)}` : '';
    return `${SYSTEM_PROMPT}${reference}${mcp}${turn.spoken ? `\n\n${SPOKEN_PROMPT}` : ''}`;
  }

  private request(
    conversation: NovaConversationDto,
    turn: NovaTurn,
    messages: AgentMessage[],
    tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
    model: string = conversation.model,
  ): ChatCompletionRequest {
    // A spoken reply is one or two sentences and someone is waiting to hear
    // it, so it thinks lightly unless the turn asked for more. Only where the
    // model offers it: the ladder's fallbacks (Claude, GPT-OSS) have no `low`,
    // and asking one for it throws rather than answering.
    const wanted =
      turn.reasoningEffort ?? (turn.spoken ? 'low' : (conversation.reasoningEffort ?? undefined));
    const effort = wanted && reasoningEfforts(model).includes(wanted) ? wanted : undefined;

    return {
      model,
      messages: messages as ChatMessage[],
      stream: true,
      // The conversation's own id, so every turn shares one Antigravity
      // session rather than starting a fresh one each time.
      user: conversation.id,
      // Never set. Google's own grounding *replaces* the tool list upstream
      // rather than joining it, so asking for search here would silently take
      // away everything Nova can do. Searching the web is a registered lab
      // tool instead.
      web_search: false,
      ...(effort ? { reasoning_effort: effort } : {}),
      tools: tools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      })) as ChatCompletionRequest['tools'],
      tool_choice: 'auto',
    };
  }

  /**
   * Put a fork to the operator and wait.
   *
   * Every failure here is *answered to the model* rather than thrown, which is
   * the loop's own convention: a made-up tool id comes back with nothing to
   * choose from and the model can call `find_tools` again, where a thrown error
   * would end the turn and leave the operator with nothing.
   */
  private async chooseTool(
    conversationId: string,
    callId: string,
    args: unknown,
    channel: Channel<NovaEvent>,
    chosen: Set<string>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const record = (args ?? {}) as Record<string, unknown>;
    const candidates = Array.isArray(record.candidates)
      ? record.candidates.filter((id): id is string => typeof id === 'string')
      : [];

    const options = await this.toolbox.choices(candidates);
    if (options.length === 0) {
      return {
        error:
          'None of those tool ids is a registered, enabled tool. Call find_tools and offer ids from ' +
          'what it returns.',
      };
    }

    const purpose = typeof record.purpose === 'string' ? record.purpose : '';
    channel.push({ type: 'choose', callId, purpose, options });

    const answer = await this.openGate(conversationId, callId, signal, {
      kind: 'choice' as const,
      toolId: null,
    });

    channel.push({ type: 'chosen', callId, toolId: answer.toolId });

    if (!answer.toolId) {
      return {
        chosen: null,
        message: 'The operator picked none of them. Ask what they would prefer rather than choosing for them.',
      };
    }

    // Picking is also authorising: `run_tool` will not ask again for this id.
    chosen.add(answer.toolId);
    return { chosen: answer.toolId };
  }

  /**
   * The model's own "which one?", put as a selection instead of a question.
   *
   * The options are the model's, unlike a credential card's — there is no
   * registry to build them from — so they are checked for shape and nothing
   * else, and the answer is always one of them.
   */
  private async chooseOption(
    conversationId: string,
    callId: string,
    args: unknown,
    channel: Channel<NovaEvent>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const record = (args ?? {}) as Record<string, unknown>;
    const question = typeof record.question === 'string' ? record.question : 'Choose one';
    const options = (Array.isArray(record.options) ? record.options : [])
      .map((raw) => (raw ?? {}) as Record<string, unknown>)
      .filter((option) => typeof option.value === 'string' && option.value.length > 0)
      .slice(0, 12)
      .map((option) => ({
        value: option.value as string,
        label: typeof option.label === 'string' && option.label ? option.label : (option.value as string),
        ...(typeof option.detail === 'string' && option.detail ? { detail: option.detail } : {}),
      }));
    if (options.length < 2) {
      return { error: 'choose_option needs at least two options, each with a value and a label.' };
    }

    channel.push({
      type: 'fields',
      callId,
      purpose: question,
      fields: [{ key: 'choice', field: 'choice', label: question, toolName: '', options }],
    });
    const answer = await this.openGate(conversationId, callId, signal, FIELDS_DECLINED);
    channel.push({ type: 'fields_answered', callId, values: answer.values });

    const picked = answer.values?.choice;
    if (!picked || !options.some((option) => option.value === picked)) {
      return { chosen: null, message: 'The operator picked none of them. Ask what they would prefer.' };
    }
    return { chosen: picked };
  }

  /**
   * The save card: keep a draft automation, optionally on a schedule, or let it go.
   *
   * The proposal comes from the workflow row, not the model, so the card can
   * only offer to keep a draft that exists. An unanswered card keeps nothing;
   * the draft simply expires. A timeout or a closed tab discards nothing either
   * — only the operator's own Discard deletes it at once.
   */
  private async offerSave(
    conversationId: string,
    callId: string,
    args: unknown,
    channel: Channel<NovaEvent>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const proposal = await this.toolbox.draftProposal(args);
    if ('error' in proposal) return proposal;

    channel.push({ type: 'save', callId, proposal });
    const answer = await this.openGate(conversationId, callId, signal, SAVE_DECLINED);
    const settled = answer === SAVE_DECLINED;
    if (settled) {
      channel.push({ type: 'saved', callId, kept: false, workflowId: proposal.workflowId, name: null, scheduled: false });
      return { kept: false, message: 'The operator did not answer. The draft stays unsaved and expires in a week.' };
    }
    const result = await this.toolbox.applySave(proposal, answer.save);
    channel.push({ type: 'saved', callId, kept: result.kept, workflowId: result.workflowId, name: result.name, scheduled: result.scheduled });
    return result;
  }

  /**
   * The save card, from a follow-up: shown, and left answerable after the
   * turn ends.
   *
   * A follow-up runs with nobody attached, so it cannot block on a card — the
   * operator's next question waits for it. It used to refuse outright ("Nobody
   * is here to answer a save card"), and then say "let me know if you'd like
   * to keep it" about a draft with no way to keep it. So the card is pushed
   * like any other and answered through the same route; the answer applies
   * the save on its own and reports back as a small turn of its own, which is
   * what the page's follow-up stream knows how to paint and settle.
   */
  private async offerSaveLater(
    conversationId: string,
    callId: string,
    args: unknown,
    channel: Channel<NovaEvent>,
  ): Promise<unknown> {
    const proposal = await this.toolbox.draftProposal(args);
    if ('error' in proposal) return proposal;

    const key = `${conversationId}:${callId}`;
    const timer = setTimeout(() => this.detachedSaves.delete(key), DETACHED_SAVE_MS);
    timer.unref?.();
    this.detachedSaves.set(key, (save) => {
      this.detachedSaves.delete(key);
      clearTimeout(timer);
      void this.toolbox
        .applySave(proposal, save)
        .then((result) => {
          this.publish(conversationId, {
            type: 'saved',
            callId,
            kept: result.kept,
            workflowId: result.workflowId,
            name: result.name,
            scheduled: result.scheduled,
          });
        })
        .catch((cause: unknown) => {
          this.logger.warn(`Could not apply a follow-up save on ${conversationId}`, String(cause));
          this.publish(conversationId, { type: 'error', message: 'The automation could not be saved.', code: null });
        })
        .finally(() => this.publish(conversationId, { type: 'done', status: 'complete' }));
    });

    channel.push({ type: 'save', callId, proposal });
    return {
      offered: true,
      message:
        'The save card is on the operator’s screen and stays there after this reply; they keep or ' +
        'discard it themselves. Mention it in a few words. Do not ask again.',
    };
  }

  /**
   * Blocks the turn until the operator answers, the timeout fires, or it aborts.
   *
   * `declined` is the value every one of those three failure paths settles
   * with, named by the caller because what "no" means differs by gate: a
   * confirmation refuses, a choice picks nothing. Declining is the safe
   * direction either way — nothing has been spent at the point a gate is open.
   */
  private openGate<T extends NovaAnswer>(
    conversationId: string,
    callId: string,
    signal: AbortSignal,
    declined: T,
  ): Promise<T> {
    const key = `${conversationId}:${callId}`;

    return new Promise<T>((resolve) => {
      let settled = false;
      const settle = (answer: NovaAnswer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(key);
        // The kind cannot disagree: only the matching route can reach this
        // key, and every other path settles with `declined`.
        resolve(answer as T);
      };

      const timer = setTimeout(() => settle(declined), CONFIRM_TIMEOUT_MS);
      // Nothing was spent, so an unattended gate declines. The account's queue
      // slot matters less than never starting work nobody watched begin.
      if (typeof timer.unref === 'function') timer.unref();

      const onAbort = () => settle(declined);
      signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(key, { kind: declined.kind, settle });
    });
  }

  private releaseGates(conversationId: string): void {
    for (const [key, gate] of this.pending) {
      if (key.startsWith(`${conversationId}:`)) {
        this.pending.delete(key);
        gate.settle(
          gate.kind === 'confirm'
            ? { kind: 'confirm', approved: false }
            : gate.kind === 'choice'
              ? { kind: 'choice', toolId: null }
              : gate.kind === 'save'
                ? SAVE_DECLINED
                : { kind: 'fields', values: null },
        );
      }
    }
  }

  private async persist(
    conversationId: string,
    message: AgentMessage,
    answeredBy: { model: string; accountId: string } | null,
  ): Promise<void> {
    if (message.role !== 'assistant' && message.role !== 'tool') return;
    const signed = message.role === 'assistant' && answeredBy;

    await this.conversations
      .appendFromAgent(conversationId, {
        role: message.role,
        content: message.content ?? null,
        toolCalls: (message.tool_calls as AntigravityToolCall[] | undefined) ?? null,
        toolCallId: message.tool_call_id ?? null,
        name: message.name ?? null,
        model: signed ? answeredBy.model : null,
        credentialId: signed ? answeredBy.accountId : null,
      })
      .catch((cause: unknown) => {
        this.logger.error(`Could not record a Nova message on ${conversationId}`, cause);
      });
  }

  /**
   * The account has to be usable *before* the question is written down.
   *
   * The same lesson as the Antigravity workspace: OAuth success is not model
   * access, and a transcript holding a question Google never saw is worse than
   * one that refused to accept it.
   */
  private async ensureAccountUsable(conversation: NovaConversationDto): Promise<void> {
    try {
      await this.gateway.ensureAvailable(conversation.credentialId);
    } catch (error) {
      const shaped = antigravityErrorResponse(error);
      throw new BadRequestException(
        `${shaped.body.error.message}${await this.readyElsewhere(conversation.credentialId)}`,
      );
    }
  }

  /**
   * " — <account> is ready; switch to it from Nova's header", or nothing.
   *
   * The account is the operator's choice now, so a refusal names another
   * account that would work rather than leaving them to find one.
   */
  private async readyElsewhere(current: string): Promise<string> {
    const readiness = await this.gateway.readiness().catch(() => null);
    const other = readiness?.data.find((account) => account.ready && account.id !== current);
    if (!other) return '';
    return ` — ${other.email ?? other.id} is ready; switch to it from the account menu in Nova's header.`;
  }

  /** Used by the account page: disconnecting an account takes its conversations. */
  async removeForAccount(credentialId: string) {
    return this.conversations.removeForAccount(credentialId);
  }

  /** Every tool call in a conversation, for the Activity panel's history. */
  async activity(conversationId: string): Promise<NovaActivity[]> {
    const conversation = await this.requireConversation(conversationId);
    return buildActivity(conversation.messages, {
      summarise: (name, args) => this.toolbox.summarise(name, args),
      result: resultSummary,
      ref: refFields,
    });
  }

  async requireConversation(id: string): Promise<NovaConversationDto> {
    const conversation = await this.conversations.get(id).catch(() => null);
    if (!conversation) throw new NotFoundException('Conversation not found');
    return conversation;
  }
}

/**
 * What Nova cannot know on her own, stated once per turn: the date and time
 * at home, the operator's saved places, and where their device is if they
 * let the browser say. Without it a model answers "what's the date" from its
 * training and "the weather at home" by guessing a city.
 */
export function turnContext(
  places: PlacesSettings,
  position: NovaTurn['position'],
  now: Date,
): string {
  const home = homePlace(places);
  const zone = home?.timezone ?? 'UTC';
  const stamp = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(now);
  const lines = [`# Right now`, `It is ${stamp} (${zone}${home ? `, at home in ${home.name}` : ''}).`];
  if (places.places.length > 0) {
    lines.push(
      `Saved places (use the id as \`place\`): ` +
        places.places
          .map((place) => `${place.id} = ${place.name}${place.id === home?.id ? ' (home)' : ''}, ${place.timezone}`)
          .join('; ') +
        '.',
    );
  } else {
    lines.push('No places are saved yet; "home" is unknown — ask, or suggest Settings → Places.');
  }
  lines.push(
    position
      ? `The operator's device is at ${position.latitude.toFixed(4)}, ${position.longitude.toFixed(4)}` +
          `${position.accuracy ? ` (±${Math.round(position.accuracy)} m)` : ''}. "Here" means this: ` +
          'location.current with source "device" (the coordinates are filled in for you).'
      : 'The device position is not shared; "here" means home.',
  );
  return lines.join('\n');
}

/** Fills a device-sourced `location.current` call with the turn's position. */
function withDevicePosition(name: string, args: unknown, position: NovaTurn['position']): unknown {
  if (name !== 'run_tool' || !position) return args;
  const record = (args ?? {}) as { toolId?: unknown; input?: Record<string, unknown> };
  if (record.toolId !== 'location.current') return args;
  const input = { ...(record.input ?? {}) };
  if (input['source'] !== undefined && input['source'] !== 'device') return args;
  if (input['latitude'] === undefined || input['longitude'] === undefined) {
    input['source'] = 'device';
    input['latitude'] = position.latitude;
    input['longitude'] = position.longitude;
    if (position.accuracy !== undefined) input['accuracyMeters'] = position.accuracy;
  }
  return { ...record, input };
}

/** The stored transcript, as the loop wants it. */
export function toAgentMessages(conversation: NovaConversationDto): AgentMessage[] {
  return conversation.messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool' as const,
        content: message.content ?? '',
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        ...(message.name ? { name: message.name } : {}),
      };
    }
    if (message.role === 'assistant') {
      // A thought signature is valid only for the model that wrote it. After
      // the operator moves the conversation to another model, replaying the
      // old one is a request the new model may refuse outright; without one
      // the codec sends the skip marker, which every model accepts.
      const foreign = message.model !== null && message.model !== conversation.model;
      const calls = foreign
        ? message.toolCalls?.map(({ thoughtSignature: _dropped, ...call }) => call)
        : message.toolCalls;
      return {
        role: 'assistant' as const,
        content: message.content,
        ...(calls ? { tool_calls: calls } : {}),
      };
    }
    return { role: 'user' as const, content: message.content ?? '' };
  });
}

/**
 * "DeepWiki → Ask a question (repoName: …)", for a routed MCP call; null for
 * the lab's own tools, which the toolbox describes.
 */
function describeMcp(external: McpTurnTools, name: string, args: unknown): string | null {
  const route = external.routes.get(name);
  if (!route) return null;
  const preview = JSON.stringify(args ?? {});
  return `${route.serverName} → ${route.title}${preview && preview !== '{}' ? ` ${preview.slice(0, 160)}` : ''}`;
}

/** Gemini frames, as the loop wants them. */
export async function* toAgentFrames(response: Response): AsyncGenerator<AgentFrame> {
  for await (const frame of readFrames(response)) {
    const text = frameText(frame);
    if (text) yield { type: 'text', text };

    const thought = frameThought(frame);
    if (thought) yield { type: 'thought', text: thought };

    // No mapping: `OpenAIToolCall` and `AgentToolCall` are the same shape on
    // purpose, so a call's id cannot be lost in a conversion.
    const calls = frameToolCalls(frame);
    if (calls) yield { type: 'tool_calls', calls };

    // The finish frame is the end of the answer, whether or not the socket
    // agrees. Upstream sends it and then holds the connection open — measured
    // locally on 2026-09-26: "finished" at once, no close in 45 s — and the
    // loop, which waits for the stream to end, hung every turn with the reply
    // streamed and never persisted, `done` never sent. Returning here cancels
    // the reader; everything in this frame has already been yielded above.
    if (frameFinished(frame)) {
      yield { type: 'finish', reason: null };
      return;
    }
  }
}

/**
 * A tool's outcome in one line.
 *
 * The full result goes to the model; the operator gets the shape of it. A
 * transcript that pasted a thirty-node graph into the page would bury the one
 * sentence that matters.
 */
/**
 * The run or job a call started, if it started one.
 *
 * `run_workflow` and `run_tool` already return the id; this lifts it onto the
 * event so the Work column can follow the job's progress without parsing a
 * summary sentence.
 */
function refFields(result: unknown): { ref?: { jobId?: string; runId?: string } } {
  if (!result || typeof result !== 'object') return {};
  const record = result as Record<string, unknown>;
  const jobId = typeof record.jobId === 'string' ? record.jobId : undefined;
  const runId = typeof record.runId === 'string' ? record.runId : undefined;
  if (!jobId && !runId) return {};
  return { ref: { ...(jobId ? { jobId } : {}), ...(runId ? { runId } : {}) } };
}

function resultSummary(ok: boolean, result: unknown): string {
  if (!ok) {
    const error = (result as { error?: string; declined?: boolean } | null) ?? {};
    if (error.declined) return 'Declined.';
    return error.error ? error.error.slice(0, 200) : 'Failed.';
  }

  const value = (result ?? {}) as Record<string, unknown>;
  if (typeof value.count === 'number') return `${value.count} found.`;
  if (typeof value.runId === 'string') return `Run ${value.runId} started.`;
  if (typeof value.jobId === 'string') return `Job ${value.jobId} queued.`;
  if (typeof value.valid === 'boolean') {
    const problems = Array.isArray(value.problems) ? value.problems.length : 0;
    return value.valid ? 'The plan is valid.' : `${problems} problem${problems === 1 ? '' : 's'}.`;
  }
  if (typeof value.status === 'string') return `Status: ${value.status}.`;
  return 'Done.';
}

/** A registered tool's manifest, or null for an id the model invented. */
function manifestOf(toolId: string) {
  try {
    return toolRegistry.manifest(toolId);
  } catch {
    return null;
  }
}
