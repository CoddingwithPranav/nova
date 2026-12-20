import type {
  AgentDeps,
  AgentEvent,
  AgentMessage,
  AgentOptions,
  AgentTool,
  AgentToolCall,
} from './types.js';

/**
 * The agent loop.
 *
 * Ask the model, run what it asked for, tell it what happened, ask again —
 * until it answers without asking for anything, the operator stops it, or the
 * cap is reached.
 *
 * It is pure on purpose. The cases worth being sure about are the ones a
 * running lab makes expensive to reproduce: a model that calls the same tool
 * forever, a tool that throws mid-chain, a confirmation declined after the
 * model has already committed to a plan, an abort between a call and its
 * result. None of those need Postgres to be true, and none of them should need
 * Postgres to be tested (docs/adr/0037).
 *
 * Everything that touches the world arrives as `AgentDeps`.
 */
export async function* runAgent(
  history: readonly AgentMessage[],
  tools: readonly AgentTool[],
  deps: AgentDeps,
  options: AgentOptions = {},
): AsyncGenerator<AgentEvent> {
  const maxIterations = options.maxIterations ?? 8;
  const signal = options.signal ?? new AbortController().signal;

  const messages: AgentMessage[] = [...history];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (signal.aborted) {
      yield { type: 'done', status: 'stopped' };
      return;
    }

    let text = '';
    const calls: AgentToolCall[] = [];

    for await (const frame of await deps.chat(messages, [...tools], signal)) {
      if (frame.type === 'text') {
        text += frame.text;
        yield { type: 'delta', text: frame.text };
      } else if (frame.type === 'thought') {
        // Forwarded so the operator can watch the model work, but never
        // persisted: a thought is not part of the answer, and replaying one
        // back to the model on the next turn invites it to argue with itself.
        yield { type: 'thought', text: frame.text };
      } else if (frame.type === 'tool_calls') {
        calls.push(...frame.calls);
      }
    }

    const assistant: AgentMessage = {
      role: 'assistant',
      content: text.length > 0 ? text : null,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    };
    messages.push(assistant);
    yield { type: 'message', message: assistant };

    if (calls.length === 0) {
      yield { type: 'done', status: 'complete' };
      return;
    }

    for (const call of calls) {
      if (signal.aborted) {
        yield { type: 'done', status: 'stopped' };
        return;
      }

      // Delegated rather than collected: `tool_start` has to reach the page
      // when the call begins, not together with its result. Collected, a
      // fifty-second wait arrived as a start and an end in the same instant,
      // and every step in the trace read 0 ms.
      const result = yield* execute(call, byName, deps, signal);

      const message: AgentMessage = {
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: JSON.stringify(result ?? null),
      };
      messages.push(message);
      yield { type: 'message', message };
    }
  }

  // Not `complete`. The model was still working, and calling that finished
  // would hide a loop that never converged behind a tidy-looking answer.
  yield { type: 'done', status: 'max_iterations' };
}

/**
 * One call: resolve it, parse it, gate it, run it.
 *
 * Every failure here is *answered* rather than thrown. A model that invented a
 * tool, emitted broken JSON, or asked for something the operator refused can
 * read what went wrong and try something else; a thrown error would end the
 * turn and leave the operator with nothing.
 */
async function* execute(
  call: AgentToolCall,
  byName: ReadonlyMap<string, AgentTool>,
  deps: AgentDeps,
  signal: AbortSignal,
): AsyncGenerator<AgentEvent, unknown> {
  const name = call.function.name;
  const tool = byName.get(name);
  if (!tool) {
    const known = [...byName.keys()].join(', ');
    return yield* failure(call, `No tool named "${name}". The tools available are: ${known}.`);
  }

  let args: unknown;
  try {
    const raw = call.function.arguments;
    args = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch (error) {
    return yield* failure(
      call,
      `The arguments were not valid JSON: ${messageOf(error)}. Send the arguments again as one JSON object.`,
    );
  }

  if (deps.prepare) {
    try {
      const prepared = await deps.prepare({ callId: call.id, name, args, signal });
      if ('error' in prepared) return yield* failure(call, prepared.error);
      args = prepared.args;
    } catch (error) {
      return yield* failure(call, messageOf(error));
    }
  }

  yield { type: 'tool_start', callId: call.id, name, args };

  if (tool.spends) {
    const approved = await deps.confirm({ callId: call.id, name, args });
    if (!approved) {
      yield { type: 'declined', callId: call.id, name };
      const result = {
        declined: true,
        message: 'The operator declined this. Do not try it again; ask what they would prefer.',
      };
      yield { type: 'tool_end', callId: call.id, name, ok: false, result };
      return result;
    }
  }

  try {
    const result = (await deps.invoke(name, args, signal, call.id)) ?? null;
    yield { type: 'tool_end', callId: call.id, name, ok: true, result };
    return result;
  } catch (error) {
    const result = { error: messageOf(error) };
    yield { type: 'tool_end', callId: call.id, name, ok: false, result };
    return result;
  }
}

function* failure(call: AgentToolCall, message: string): Generator<AgentEvent, unknown> {
  const result = { error: message };
  yield { type: 'tool_end', callId: call.id, name: call.function.name, ok: false, result };
  return result;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
