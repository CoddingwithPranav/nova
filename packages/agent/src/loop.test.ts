import { expect, test, vi } from 'vitest';
import { runAgent } from './loop.js';
import type { AgentDeps, AgentEvent, AgentFrame, AgentTool } from './types.js';

const READ_TOOL: AgentTool = {
  name: 'check',
  description: 'read something',
  parameters: { type: 'object', properties: {} },
};

const SPEND_TOOL: AgentTool = {
  name: 'run_workflow',
  description: 'spend something',
  parameters: { type: 'object', properties: {} },
  spends: true,
};

/** One scripted completion. */
async function* stream(...frames: AgentFrame[]): AsyncIterable<AgentFrame> {
  for (const frame of frames) yield frame;
}

function call(id: string, name: string, args = '{}'): AgentFrame {
  return {
    type: 'tool_calls',
    calls: [{ id, type: 'function', function: { name, arguments: args } }],
  };
}

/** Deps that reply with each scripted completion in turn. */
function deps(
  turns: AsyncIterable<AgentFrame>[],
  overrides: Partial<AgentDeps> = {},
): AgentDeps {
  let turn = 0;
  return {
    chat: async () => {
      const next = turns[turn++];
      if (!next) throw new Error('the loop asked for more turns than were scripted');
      return next;
    },
    invoke: async () => ({ ok: true }),
    confirm: async () => true,
    ...overrides,
  };
}

async function collect(events: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function user(text: string) {
  return [{ role: 'user' as const, content: text }];
}

test('a completion with no tool calls ends the turn', async () => {
  const events = await collect(
    runAgent(
      user('hello'),
      [READ_TOOL],
      deps([stream({ type: 'text', text: 'hi there' }, { type: 'finish', reason: 'stop' })]),
    ),
  );

  expect(events.filter((e) => e.type === 'delta').map((e) => e.text)).toEqual(['hi there']);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' });
});

test('the assistant message is reported for persistence, not left to be rebuilt', async () => {
  const events = await collect(
    runAgent(
      user('hello'),
      [READ_TOOL],
      deps([stream({ type: 'text', text: 'one ' }, { type: 'text', text: 'two' })]),
    ),
  );

  const messages = events.filter((e) => e.type === 'message');
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    message: { role: 'assistant', content: 'one two' },
  });
});

test('a tool call is invoked, answered, and the loop re-enters', async () => {
  const invoke = vi.fn().mockResolvedValue({ failed: 2 });
  const events = await collect(
    runAgent(
      user('what failed?'),
      [READ_TOOL],
      deps(
        [
          stream(call('c1', 'check', '{"runId":"r1"}'), { type: 'finish', reason: 'tool_calls' }),
          stream({ type: 'text', text: 'two nodes failed' }),
        ],
        { invoke },
      ),
    ),
  );

  // The call id rides along: a tool that has to ask the operator something
  // needs a key for the gate, and the loop stays unaware of which ones do.
  expect(invoke).toHaveBeenCalledWith('check', { runId: 'r1' }, expect.anything(), 'c1');
  expect(events).toContainEqual({ type: 'tool_start', callId: 'c1', name: 'check', args: { runId: 'r1' } });
  expect(events).toContainEqual({
    type: 'tool_end',
    callId: 'c1',
    name: 'check',
    ok: true,
    result: { failed: 2 },
  });

  const tool = events.find((e) => e.type === 'message' && e.message.role === 'tool');
  expect(tool).toMatchObject({
    message: { role: 'tool', tool_call_id: 'c1', name: 'check', content: '{"failed":2}' },
  });
  expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' });
});

test('the cap stops a model that never converges, and says so', async () => {
  const turns = Array.from({ length: 5 }, () => stream(call('c', 'check')));
  const events = await collect(
    runAgent(user('loop forever'), [READ_TOOL], deps(turns), { maxIterations: 3 }),
  );

  expect(events.at(-1)).toEqual({ type: 'done', status: 'max_iterations' });
});

test('a throwing tool becomes an answer the model can recover from', async () => {
  const invoke = vi.fn().mockRejectedValue(new Error('Postgres is down'));
  const events = await collect(
    runAgent(
      user('check it'),
      [READ_TOOL],
      deps([stream(call('c1', 'check')), stream({ type: 'text', text: 'it is down' })], { invoke }),
    ),
  );

  const end = events.find((e) => e.type === 'tool_end');
  expect(end).toMatchObject({ ok: false });
  expect(JSON.stringify(end)).toContain('Postgres is down');

  // The turn continued rather than dying with the tool.
  expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' });
});

test('a spending tool is confirmed before it runs', async () => {
  const confirm = vi.fn().mockResolvedValue(true);
  const invoke = vi.fn().mockResolvedValue({ runId: 'r9' });

  await collect(
    runAgent(
      user('run it'),
      [SPEND_TOOL],
      deps([stream(call('c1', 'run_workflow', '{"id":"w1"}')), stream({ type: 'text', text: 'started' })], {
        confirm,
        invoke,
      }),
    ),
  );

  expect(confirm).toHaveBeenCalledWith({ callId: 'c1', name: 'run_workflow', args: { id: 'w1' } });
  expect(invoke).toHaveBeenCalledOnce();
});

test('a declined confirmation never invokes, and tells the model why', async () => {
  const confirm = vi.fn().mockResolvedValue(false);
  const invoke = vi.fn();

  const events = await collect(
    runAgent(
      user('run it'),
      [SPEND_TOOL],
      deps([stream(call('c1', 'run_workflow')), stream({ type: 'text', text: 'ok, cancelled' })], {
        confirm,
        invoke,
      }),
    ),
  );

  expect(invoke).not.toHaveBeenCalled();
  expect(events).toContainEqual({ type: 'declined', callId: 'c1', name: 'run_workflow' });

  const tool = events.find((e) => e.type === 'message' && e.message.role === 'tool');
  expect(JSON.stringify(tool)).toContain('declined');
  expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' });
});

test('a read-only tool is never confirmed', async () => {
  const confirm = vi.fn();
  await collect(
    runAgent(
      user('check'),
      [READ_TOOL],
      deps([stream(call('c1', 'check')), stream({ type: 'text', text: 'done' })], { confirm }),
    ),
  );

  expect(confirm).not.toHaveBeenCalled();
});

test('a tool the model invented is answered, not crashed on', async () => {
  const invoke = vi.fn();
  const events = await collect(
    runAgent(
      user('go'),
      [READ_TOOL],
      deps([stream(call('c1', 'delete_everything')), stream({ type: 'text', text: 'sorry' })], { invoke }),
    ),
  );

  expect(invoke).not.toHaveBeenCalled();
  const end = events.find((e) => e.type === 'tool_end');
  expect(end).toMatchObject({ ok: false, name: 'delete_everything' });
  expect(JSON.stringify(end)).toContain('delete_everything');
});

test('malformed arguments are answered, not crashed on', async () => {
  const invoke = vi.fn();
  const events = await collect(
    runAgent(
      user('go'),
      [READ_TOOL],
      deps([stream(call('c1', 'check', '{"broken":')), stream({ type: 'text', text: 'retrying' })], {
        invoke,
      }),
    ),
  );

  expect(invoke).not.toHaveBeenCalled();
  const end = events.find((e) => e.type === 'tool_end');
  expect(end).toMatchObject({ ok: false, name: 'check' });
  expect(JSON.stringify(end)).toContain('JSON');
});

test('an abort stops the turn and reports it as stopped', async () => {
  const controller = new AbortController();
  const invoke = vi.fn().mockImplementation(async () => {
    controller.abort();
    return { ok: true };
  });

  const events = await collect(
    runAgent(
      user('go'),
      [READ_TOOL],
      deps([stream(call('c1', 'check')), stream({ type: 'text', text: 'never asked' })], { invoke }),
      { signal: controller.signal },
    ),
  );

  expect(events.at(-1)).toEqual({ type: 'done', status: 'stopped' });
});

test('a signal already aborted runs nothing at all', async () => {
  const chat = vi.fn();
  const events = await collect(
    runAgent(user('go'), [READ_TOOL], deps([], { chat }), {
      signal: AbortSignal.abort(),
    }),
  );

  expect(chat).not.toHaveBeenCalled();
  expect(events).toEqual([{ type: 'done', status: 'stopped' }]);
});

test('thoughts are forwarded but kept out of the persisted message', async () => {
  const events = await collect(
    runAgent(
      user('think'),
      [READ_TOOL],
      deps([stream({ type: 'thought', text: 'hmm' }, { type: 'text', text: 'answer' })]),
    ),
  );

  expect(events).toContainEqual({ type: 'thought', text: 'hmm' });
  const message = events.find((e) => e.type === 'message');
  expect(message).toMatchObject({ message: { content: 'answer' } });
});

test('several calls in one completion all run, in order', async () => {
  const seen: string[] = [];
  const invoke = vi.fn().mockImplementation(async (name: string, args: { n: number }) => {
    seen.push(`${name}:${args.n}`);
    return { ok: true };
  });

  await collect(
    runAgent(
      user('go'),
      [READ_TOOL],
      deps(
        [
          stream({
            type: 'tool_calls',
            calls: [
              { id: 'c1', type: 'function', function: { name: 'check', arguments: '{"n":1}' } },
              { id: 'c2', type: 'function', function: { name: 'check', arguments: '{"n":2}' } },
            ],
          }),
          stream({ type: 'text', text: 'both done' }),
        ],
        { invoke },
      ),
    ),
  );

  expect(seen).toEqual(['check:1', 'check:2']);
});

test('prepare completes the arguments before they are confirmed and run', async () => {
  const order: string[] = [];
  const prepare = vi.fn(async ({ args }: { args: unknown }) => {
    order.push('prepare');
    return { args: { ...(args as object), channel: 'cred-1' } };
  });
  const confirm = vi.fn(async () => {
    order.push('confirm');
    return true;
  });
  const invoke = vi.fn(async () => {
    order.push('invoke');
    return { ok: true };
  });

  await collect(
    runAgent(
      user('run it'),
      [SPEND_TOOL],
      deps([stream(call('c1', 'run_workflow', '{"id":"w1"}')), stream({ type: 'text', text: 'started' })], {
        prepare,
        confirm,
        invoke,
      }),
    ),
  );

  expect(order).toEqual(['prepare', 'confirm', 'invoke']);
  expect(confirm).toHaveBeenCalledWith({
    callId: 'c1',
    name: 'run_workflow',
    args: { id: 'w1', channel: 'cred-1' },
  });
  expect(invoke.mock.calls[0]?.[1]).toEqual({ id: 'w1', channel: 'cred-1' });
});

test('a prepare error is answered to the model and nothing is confirmed or run', async () => {
  const confirm = vi.fn();
  const invoke = vi.fn();

  const events = await collect(
    runAgent(
      user('run it'),
      [SPEND_TOOL],
      deps([stream(call('c1', 'run_workflow')), stream({ type: 'text', text: 'ok' })], {
        prepare: async () => ({ error: 'no youtube channel is connected' }),
        confirm,
        invoke,
      }),
    ),
  );

  expect(confirm).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'tool_end', callId: 'c1', ok: false, result: { error: 'no youtube channel is connected' } }),
  );
  expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' });
});

test('a call is announced when it starts, not when it finishes', async () => {
  let finished = false;
  const invoke = vi.fn(
    () =>
      new Promise((resolve) =>
        setTimeout(() => {
          finished = true;
          resolve({ ok: true });
        }, 20),
      ),
  );

  const seen: string[] = [];
  for await (const event of runAgent(
    user('check'),
    [READ_TOOL],
    deps([stream(call('c1', 'check')), stream({ type: 'text', text: 'done' })], { invoke }),
  )) {
    if (event.type === 'tool_start') seen.push(finished ? 'start-after-finish' : 'start-while-running');
    if (event.type === 'tool_end') seen.push('end');
  }

  expect(seen).toEqual(['start-while-running', 'end']);
});
