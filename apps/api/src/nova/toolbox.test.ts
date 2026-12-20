import { describe, expect, it, vi } from 'vitest';
import { CATALOGUE_HEADING, NovaToolbox } from './toolbox.js';

/**
 * What Nova is allowed to do, and what it has to get right to do it.
 *
 * The behaviour worth pinning here is the part a model will get wrong: it
 * invents tool ids, it forgets that positions are computed, and it will reach
 * for `run_workflow` before `propose_workflow` if nothing stops it. The
 * spending gate is covered in `packages/agent` — this file covers the shape of
 * what reaches the orchestrator.
 */

const TOOLS = [
  {
    id: 'tts.kokoro',
    name: 'Speech (Kokoro)',
    description: 'Turns text into speech on the local server.',
    category: 'audio',
    enabled: true,
    approval: false,
    idempotent: true,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { artifactId: { type: 'string' } } },
    health: null,
  },
  {
    id: 'youtube.publish',
    name: 'Publish to YouTube',
    description: 'Uploads a video to a connected channel.',
    category: 'publishing',
    enabled: true,
    approval: false,
    idempotent: false,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    health: null,
  },
  {
    id: 'approval.request',
    name: 'Human approval',
    description: 'Pauses the run for a person to review.',
    category: 'utility',
    enabled: true,
    approval: true,
    idempotent: true,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { decision: { type: 'string' } } },
    health: null,
  },
  {
    id: 'video.retired',
    name: 'A switched-off renderer',
    description: 'Structurally disabled; admission would refuse it.',
    category: 'media',
    enabled: false,
    approval: false,
    idempotent: true,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    health: { status: 'UNAVAILABLE', checkedAt: '2026-09-24T00:00:00.000Z' },
  },
];

function toolbox(
  over: {
    problems?: { nodeId?: string; message: string }[];
    run?: { runId: string; status: string };
    recalled?: { title: string; source: string; content: string; distance: number }[];
    credentials?: unknown[];
  } = {},
) {
  const tools = { list: vi.fn(async () => TOOLS) };
  const workflows = {
    list: vi.fn(async () => []),
    validate: vi.fn(async () => over.problems ?? []),
    validateExplained: vi.fn(async () => over.problems ?? []),
    import: vi.fn(async (input: { name: string }) => ({ id: 'w-new', name: input.name })),
    create: vi.fn(async (input: { name: string }, _user?: string, _options?: { draftForDays?: number }) => ({ id: 'w-new', name: input.name })),
    findOne: vi.fn(async (id: string) =>
      id === 'w-saved'
        ? { id, name: 'Morning brief', draft: false, description: null, nodeCount: 3 }
        : { id, name: 'Draft · Morning brief · ab12', draft: true, description: 'Written by Nova.', nodeCount: 3 },
    ),
    keepDraft: vi.fn(async (id: string, name: string) => ({ id, name })),
    deleteDrafts: vi.fn(async () => 1),
    run: vi.fn(async () => over.run ?? { runId: 'run-1', status: 'QUEUED', warnings: [] }),
  };
  const runs = {
    findOne: vi.fn(),
    list: vi.fn(async () => ({ runs: [] })),
    cancel: vi.fn(async (id: string) => ({ id, status: 'CANCELLED' })),
    retryFailed: vi.fn(async (id: string) => ({ id, status: 'RUNNING' })),
  };
  const jobs = {
    create: vi.fn(async (input: { toolId: string }) => ({
      id: 'job-1',
      status: 'QUEUED',
      toolId: input.toolId,
    })),
    findOne: vi.fn(),
    cancel: vi.fn(async (id: string) => ({ id, status: 'CANCELLED' })),
  };
  const growth = { report: vi.fn(async () => ({ posts: [] })) };
  const memory = {
    recall: vi.fn(async () => over.recalled ?? []),
    remember: vi.fn(async (_s: string, title: string) => ({ ok: true, id: 'fact-1', title })),
    forget: vi.fn(async () => ({ ok: true })),
  };

  const credentials = { list: vi.fn(async () => over.credentials ?? []) };

  const schedules = {
    create: vi.fn(async (_workflowId: string, input: { name: string }) => ({ id: 's1', name: input.name, description: 'Every Monday at 09:00', nextRunAt: '2026-09-28T03:30:00.000Z' })),
    listAll: vi.fn(async () => [
      { id: 's1', name: 'Weekly workbook', workflowId: 'w1', workflowName: 'Factory', description: 'Every Monday at 09:00', enabled: true, nextRunAt: '2026-09-28T03:30:00.000Z', lastRunAt: null, lastError: null },
    ]),
    update: vi.fn(async (id: string) => ({ id, name: 'Weekly workbook' })),
    remove: vi.fn(async () => undefined),
  };

  const editor = {
    list: vi.fn(async () => [{ id: 'e1', name: 'Reel', aspect: '9:16', durationSeconds: 12.34, itemCount: 3, updatedAt: '2026-09-27T00:00:00.000Z' }]),
    assemble: vi.fn(async (input: { name: string; clips: string[] }) => ({
      id: 'e2',
      name: input.name,
      timeline: { fps: 30, items: [{ from: 0, durationInFrames: 90 }, { from: 90, durationInFrames: 60 }] },
      skipped: [],
    })),
    export: vi.fn(async () => ({ id: 'job-x' })),
  };

  const instance = new NovaToolbox(
    tools as never,
    workflows as never,
    runs as never,
    jobs as never,
    growth as never,
    memory as never,
    credentials as never,
    schedules as never,
    editor as never,
    { handles: () => false } as never,
  );

  return { instance, tools, workflows, runs, jobs, growth, memory, schedules, editor };
}

describe('the tool surface', () => {
  it('is a handful of meta-tools, not the lab\'s fifty', () => {
    const { instance } = toolbox();
    const names = instance.definitions().map((tool) => tool.name);

    // A handful, not the registry's sixty. The exact number is not a contract
    // — ADR 0037 says so — but the order of magnitude is the whole decision.
    // Scheduling (schedule_task, list_schedules, unschedule) took it to 20;
    // the lab's health, ideas and run cleanup (lab-tools.ts) to 29.
    expect(names.length).toBeLessThanOrEqual(30);
    // The registry is read through these, never handed over as functions.
    expect(names).toContain('find_tools');
    expect(names).toContain('describe_tool');
    expect(names).not.toContain('tts.kokoro');
  });

  it('marks exactly the tools that spend', () => {
    const { instance } = toolbox();
    const spending = instance
      .definitions()
      .filter((tool) => tool.spends)
      .map((tool) => tool.name);

    // A schedule commits every future run's quota at once, so it is asked for.
    // Exporting an edit takes a render slot; making one only writes a document.
    // Research spends Antigravity quota; a run delete cannot be undone.
    expect(spending.sort()).toEqual(['delete_runs', 'export_edit', 'research_ideas', 'retry_run', 'run_tool', 'run_workflow', 'schedule_task']);
  });

  /**
   * Choosing is not spending. The card is a fork put to the operator, and the
   * tool they pick still goes through `run_tool` — gating the question as well
   * as the answer would ask twice for one action.
   */
  it('does not gate the act of choosing', () => {
    const { instance } = toolbox();
    const choose = instance.definitions().find((tool) => tool.name === 'choose_tool');

    expect(choose).toBeDefined();
    expect(choose?.spends).toBeFalsy();
  });

  /**
   * Stopping is never gated, and this is the test that keeps it that way.
   *
   * A gate exists to stop Nova spending quota unasked. Stopping spends nothing,
   * and a confirmation in front of "stop" would mean Nova cannot obey the most
   * urgent thing anyone says to her — while the run she was told to stop keeps
   * going behind the dialog.
   */
  it('never gates stopping', () => {
    const { instance } = toolbox();
    const gated = new Set(
      instance.definitions().filter((tool) => tool.spends).map((tool) => tool.name),
    );
    for (const name of ['stop_run', 'stop_job']) {
      expect(gated.has(name)).toBe(false);
    }
  });

  it('can remember and forget without asking', () => {
    const { instance } = toolbox();
    const byName = new Map(instance.definitions().map((tool) => [tool.name, tool]));
    expect(byName.get('remember')?.spends).toBeFalsy();
    expect(byName.get('forget')?.spends).toBeFalsy();
  });
});

describe('find_tools', () => {
  it('matches on any word, across id, name and description', async () => {
    const { instance } = toolbox();
    const result = (await instance.invoke('find_tools', { query: 'speech' })) as {
      tools: { id: string }[];
    };

    expect(result.tools.map((tool) => tool.id)).toContain('tts.kokoro');
  });

  it('tells the model which nodes will pause for a person', async () => {
    const { instance } = toolbox();
    const result = (await instance.invoke('find_tools', { query: 'approval' })) as {
      tools: { id: string; approval: boolean }[];
    };

    expect(result.tools.find((tool) => tool.id === 'approval.request')?.approval).toBe(true);
  });
});

describe('describe_tool', () => {
  it('returns the full input schema a node has to satisfy', async () => {
    const { instance } = toolbox();
    const result = (await instance.invoke('describe_tool', { id: 'tts.kokoro' })) as {
      inputSchema: unknown;
    };

    expect(result.inputSchema).toEqual(TOOLS[0]?.inputSchema);
  });

  it('suggests near misses rather than just refusing', async () => {
    const { instance } = toolbox();

    // A model reaching for a plausible-but-wrong id is the common case, and
    // the list is what lets it recover without another search.
    await expect(instance.invoke('describe_tool', { id: 'youtube.upload' })).rejects.toThrow(
      /youtube\.publish/,
    );
  });
});

describe('propose_workflow', () => {
  it('computes node positions rather than trusting the model for them', async () => {
    const { instance } = toolbox();
    const result = (await instance.invoke('propose_workflow', {
      name: 'Speak then publish',
      nodes: [
        { id: 'speak', toolId: 'tts.kokoro', position: { x: 9999, y: 9999 } },
        { id: 'publish', toolId: 'youtube.publish' },
      ],
      edges: [{ source: 'speak', target: 'publish' }],
    })) as { graph: { nodes: { id: string; position: { x: number; y: number } }[] } };

    const speak = result.graph.nodes.find((node) => node.id === 'speak');
    const publish = result.graph.nodes.find((node) => node.id === 'publish');

    // The invented coordinates are discarded, and the layout is left to right.
    expect(speak?.position).not.toEqual({ x: 9999, y: 9999 });
    expect(publish?.position.x).toBeGreaterThan(speak?.position.x ?? 0);
  });

  it('reports problems for repair instead of throwing', async () => {
    const { instance } = toolbox({
      problems: [{ nodeId: 'publish', message: 'videoId is required' }],
    });

    const result = (await instance.invoke('propose_workflow', {
      name: 'Broken',
      nodes: [{ id: 'publish', toolId: 'youtube.publish' }],
    })) as { valid: boolean; problems: unknown[]; next: string };

    expect(result.valid).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.next).toMatch(/propose_workflow again/);
  });

  it('never starts a run', async () => {
    const { instance, workflows } = toolbox();
    await instance.invoke('propose_workflow', {
      name: 'Just checking',
      nodes: [{ id: 'speak', toolId: 'tts.kokoro' }],
    });

    expect(workflows.run).not.toHaveBeenCalled();
    expect(workflows.import).not.toHaveBeenCalled();
  });

  it('refuses an empty graph with a reason', async () => {
    const { instance } = toolbox();
    await expect(instance.invoke('propose_workflow', { name: 'Nothing', nodes: [] })).rejects.toThrow(
      /at least one node/,
    );
  });

  it('carries a conditional edge through', async () => {
    const { instance } = toolbox();
    const result = (await instance.invoke('propose_workflow', {
      name: 'Gated',
      nodes: [
        { id: 'review', toolId: 'approval.request' },
        { id: 'publish', toolId: 'youtube.publish' },
      ],
      edges: [{ source: 'review', target: 'publish', when: ['approve'] }],
    })) as { graph: { edges: { when?: string[] }[] } };

    expect(result.graph.edges[0]?.when).toEqual(['approve']);
  });
});

describe('run_workflow', () => {
  it('runs a new plan as an unsaved draft, so a one-off does not stay in Automation', async () => {
    const { instance, workflows } = toolbox();
    const result = (await instance.invoke('run_workflow', {
      name: 'Speak',
      nodes: [{ id: 'speak', toolId: 'tts.kokoro' }],
    })) as { workflowId: string; runId: string; draft: boolean };

    expect(workflows.create).toHaveBeenCalledOnce();
    expect(workflows.create.mock.calls[0]![2]).toEqual({ draftForDays: 7 });
    expect(workflows.create.mock.calls[0]![0].name).toMatch(/^Draft · Speak · [a-z0-9]{4}$/);
    expect(result).toMatchObject({ workflowId: 'w-new', runId: 'run-1', draft: true });
  });

  it('refuses an invalid plan without saving anything', async () => {
    const { instance, workflows } = toolbox({ problems: [{ nodeId: 'speak', message: '"text" is required but not set' }] });
    const result = (await instance.invoke('run_workflow', {
      name: 'Speak',
      nodes: [{ id: 'speak', toolId: 'tts.kokoro' }],
    })) as { started: boolean; problems: unknown[] };

    expect(result.started).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(workflows.create).not.toHaveBeenCalled();
    expect(workflows.run).not.toHaveBeenCalled();
  });

  it('runs a saved automation without re-saving it', async () => {
    const { instance, workflows } = toolbox();
    await instance.invoke('run_workflow', { workflowId: 'w-existing' });

    expect(workflows.import).not.toHaveBeenCalled();
    expect(workflows.run).toHaveBeenCalledWith('w-existing', { trigger: 'MANUAL' });
  });
});

describe('run_tool', () => {
  it('submits a bare Job rather than a one-node workflow', async () => {
    const { instance, jobs, workflows } = toolbox();
    const result = (await instance.invoke('run_tool', {
      toolId: 'tts.kokoro',
      input: { text: 'hello' },
    })) as { jobId: string };

    expect(jobs.create).toHaveBeenCalledWith({ toolId: 'tts.kokoro', input: { text: 'hello' } });
    expect(workflows.import).not.toHaveBeenCalled();
    expect(result.jobId).toBe('job-1');
  });
});

describe('check', () => {
  it('asks for one of the two ids rather than guessing', async () => {
    const { instance } = toolbox();
    await expect(instance.invoke('check', {})).rejects.toThrow(/runId or a jobId/);
  });

  /**
   * `run_tool` hands back a job id and nothing else, so this is the only way an
   * answer ever reaches the model. Without it Nova could run a tool, watch it
   * succeed, and still have nothing to report — which is what "what is the
   * news" looked like: a job completed, and no news.
   */
  it('carries what a finished job produced', async () => {
    const { instance, jobs } = toolbox();
    jobs.findOne.mockResolvedValue({
      id: 'job-1',
      toolId: 'antigravity.chat',
      status: 'COMPLETED',
      output: { text: 'Markets closed higher.' },
      artifacts: [],
    });

    const result = (await instance.invoke('check', { jobId: 'job-1' })) as {
      output: { text: string };
    };

    expect(result.output.text).toBe('Markets closed higher.');
  });

  it('truncates an output too large to sit in every later turn', async () => {
    const { instance, jobs } = toolbox();
    jobs.findOne.mockResolvedValue({
      id: 'job-1',
      toolId: 'data.dump',
      status: 'COMPLETED',
      output: 'x'.repeat(10_000),
      artifacts: [],
    });

    const result = (await instance.invoke('check', { jobId: 'job-1' })) as {
      output: string;
      outputTruncated?: true;
    };

    expect(result.outputTruncated).toBe(true);
    expect(result.output.length).toBeLessThan(5_000);
  });

  it('omits the field entirely when a job produced nothing', async () => {
    const { instance, jobs } = toolbox();
    jobs.findOne.mockResolvedValue({
      id: 'job-1',
      toolId: 'tts.kokoro',
      status: 'RUNNING',
      output: null,
      artifacts: [],
    });

    const result = (await instance.invoke('check', { jobId: 'job-1' })) as Record<string, unknown>;

    expect(result).not.toHaveProperty('output');
    expect(result.status).toBe('RUNNING');
  });
});

describe('check on a long job', () => {
  const running = {
    id: 'job-1',
    toolId: 'apiwrapper.flow.text-to-video',
    status: 'RUNNING',
    progress: 30,
    progressMessage: 'Flow text to video: running on profile-4 (1s)',
    createdAt: new Date(Date.now() - 90_000).toISOString(),
    startedAt: new Date(Date.now() - 90_000).toISOString(),
    scheduledFor: null,
    outageSince: null,
    output: null,
    artifacts: [],
  };

  // An unfinished answer used to be a bare RUNNING, and Nova had nothing to
  // tell the operator but that she was still waiting.
  it('says where an unfinished job is', async () => {
    const { instance, jobs } = toolbox();
    jobs.findOne.mockResolvedValue(running);

    const result = (await instance.invoke('check', { jobId: 'job-1' })) as Record<string, unknown>;

    expect(result.stage).toBe('Flow text to video: running on profile-4 (1s)');
    expect(result.progress).toBe(30);
    expect(result.elapsedSeconds).toBeGreaterThanOrEqual(89);
    expect(result).not.toHaveProperty('stillRunning');
  });

  // Measured on nova: twenty-five checks of one Flow clip in a silent turn.
  it('hands over after two waits, and stops waiting', async () => {
    vi.useFakeTimers();
    try {
      const { instance, jobs } = toolbox();
      jobs.findOne.mockResolvedValue(running);
      const turn = new AbortController().signal;
      const check = () => instance.invoke('check', { jobId: 'job-1', waitSeconds: 60 }, turn);

      const first = check();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await first).not.toHaveProperty('stillRunning');

      const second = check();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await second).toMatchObject({ stillRunning: true, next: expect.stringMatching(/Stop checking/) });

      const polls = jobs.findOne.mock.calls.length;
      await expect(check()).resolves.toMatchObject({ stillRunning: true });
      // Answered from one read: no waiting.
      expect(jobs.findOne.mock.calls.length).toBe(polls + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts waits per turn, so the next turn may wait again', async () => {
    vi.useFakeTimers();
    try {
      const { instance, jobs } = toolbox();
      jobs.findOne.mockResolvedValue(running);
      for (let turn = 0; turn < 2; turn += 1) {
        const signal = new AbortController().signal;
        const pending = instance.invoke('check', { jobId: 'job-1', waitSeconds: 60 }, signal);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await pending).not.toHaveProperty('stillRunning');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('says nothing of stages once the job has finished', async () => {
    const { instance, jobs } = toolbox();
    jobs.findOne.mockResolvedValue({ ...running, status: 'COMPLETED', progress: 100 });
    const result = (await instance.invoke('check', { jobId: 'job-1', waitSeconds: 60 }, new AbortController().signal)) as Record<string, unknown>;
    expect(result).not.toHaveProperty('stage');
    expect(result).not.toHaveProperty('stillRunning');
  });
});

describe('the operator-facing wording', () => {
  it('says what a run will cost before the gate is shown', () => {
    const { instance } = toolbox();
    const cost = instance.cost('run_workflow', { nodes: [{}, {}, {}] });

    expect(cost).toMatch(/3-node/);
    expect(cost).toMatch(/quota/);
  });

  it('names the tool a one-off will run', () => {
    const { instance } = toolbox();
    expect(instance.summarise('run_tool', { toolId: 'tts.kokoro' })).toContain('tts.kokoro');
  });
});

describe('an unknown tool', () => {
  it('is refused by name, not silently ignored', async () => {
    const { instance } = toolbox();
    await expect(instance.invoke('delete_everything', {})).rejects.toThrow(/delete_everything/);
  });
});


describe('stopping', () => {
  it('cancels the run it is given', async () => {
    const { instance, runs } = toolbox();
    await expect(instance.invoke('stop_run', { runId: 'run-9' })).resolves.toEqual({
      runId: 'run-9',
      status: 'CANCELLED',
    });
    expect(runs.cancel).toHaveBeenCalledWith('run-9');
  });

  it('cancels a job on its own', async () => {
    const { instance, jobs } = toolbox();
    await expect(instance.invoke('stop_job', { jobId: 'job-9' })).resolves.toEqual({
      jobId: 'job-9',
      status: 'CANCELLED',
    });
    expect(jobs.cancel).toHaveBeenCalledWith('job-9');
  });

  // Answered to the model rather than thrown, like every other failure in the
  // loop: an invented argument comes back as something it can correct.
  it('answers a missing id instead of throwing', async () => {
    const { instance, runs } = toolbox();
    await expect(instance.invoke('stop_run', {})).resolves.toMatchObject({ error: expect.any(String) });
    expect(runs.cancel).not.toHaveBeenCalled();
  });

  it('retries the failed nodes of a run', async () => {
    const { instance, runs } = toolbox();
    await instance.invoke('retry_run', { runId: 'run-3' });
    expect(runs.retryFailed).toHaveBeenCalledWith('run-3');
  });

  /**
   * A turn the operator stopped must not start the next call. The loop checks
   * between calls; this checks before one, which is the gap a long tool leaves.
   */
  it('does nothing once the turn is aborted', async () => {
    const { instance, runs } = toolbox();
    const controller = new AbortController();
    controller.abort();
    await expect(instance.invoke('stop_run', { runId: 'r' }, controller.signal)).resolves.toMatchObject({
      error: expect.any(String),
    });
    expect(runs.cancel).not.toHaveBeenCalled();
  });
});

describe('remembering', () => {
  it('writes a fact and reports its id', async () => {
    const { instance, memory } = toolbox();
    await expect(
      instance.invoke('remember', { title: 'Aspect ratio', content: 'Prefers 16:9 for compilations.' }),
    ).resolves.toMatchObject({ ok: true, id: 'fact-1' });
    expect(memory.remember).toHaveBeenCalledWith(
      'conversation',
      'Aspect ratio',
      'Prefers 16:9 for compilations.',
    );
  });

  it('refuses half a fact rather than storing a title with no content', async () => {
    const { instance, memory } = toolbox();
    await expect(instance.invoke('remember', { title: 'Only a title' })).resolves.toMatchObject({
      error: expect.any(String),
    });
    expect(memory.remember).not.toHaveBeenCalled();
  });

  it('forgets by id', async () => {
    const { instance, memory } = toolbox();
    await instance.invoke('forget', { id: 'fact-1' });
    expect(memory.forget).toHaveBeenCalledWith('fact-1');
  });
});

describe('the choose-a-tool card', () => {
  it('describes each candidate from the manifest, not from the model', async () => {
    const { instance } = toolbox();
    const options = await instance.choices(['tts.kokoro']);

    expect(options).toEqual([
      {
        toolId: 'tts.kokoro',
        name: 'Speech (Kokoro)',
        description: 'Turns text into speech on the local server.',
        category: 'audio',
        cost: 'One run of tts.kokoro.',
        health: null,
      },
    ]);
  });

  /**
   * A disabled tool fails `validateGraph` and is refused at admission with
   * TOOL_DISABLED. Offering it as a choice would be offering something that
   * cannot be taken.
   */
  it('drops a disabled tool rather than offering it', async () => {
    const { instance } = toolbox();
    const options = await instance.choices(['tts.kokoro', 'video.retired']);

    expect(options.map((option) => option.toolId)).toEqual(['tts.kokoro']);
  });

  it('drops an id the model invented, leaving the real ones', async () => {
    const { instance } = toolbox();
    const options = await instance.choices(['video.imaginary', 'youtube.publish']);

    expect(options.map((option) => option.toolId)).toEqual(['youtube.publish']);
  });

  it('comes back empty when nothing offered was real', async () => {
    const { instance } = toolbox();
    // The service turns this into an answer telling the model to call
    // find_tools again, rather than throwing and ending the turn.
    await expect(instance.choices(['nope.one', 'nope.two'])).resolves.toEqual([]);
  });
});

describe('the quick reference', () => {
  it('lists the most-used tools with their inputs, from their own manifests', async () => {
    const { instance } = toolbox();
    const text = await instance.quickReference();
    // tts.kokoro is on the list and registered here; its inputs come from the manifest.
    expect(text).toContain('- tts.kokoro — Turns text into speech on the local server. Inputs: text?: string.');
    // A quick tool that is not registered here.
    expect(text).not.toContain('antigravity.chat');
  });

  it('names every other enabled tool, so a new one reaches Nova without a list to edit', async () => {
    const { instance } = toolbox();
    const [quick, catalogue] = (await instance.quickReference()).split(CATALOGUE_HEADING);
    expect(catalogue).toContain('- youtube.publish — Uploads a video to a connected channel.');
    expect(catalogue).toContain('- approval.request — Pauses the run for a person to review.');
    expect(catalogue).not.toContain('tts.kokoro');
    expect(`${quick}${catalogue}`).not.toContain('video.retired');
  });
});

describe('the save card', () => {
  it('builds its proposal from the row, with the draft prefix taken off the name', async () => {
    const { instance } = toolbox();
    const proposal = await instance.draftProposal({ workflowId: 'w-draft' });
    expect(proposal).toMatchObject({ workflowId: 'w-draft', name: 'Morning brief', nodeCount: 3, schedule: null });
  });

  it('refuses to offer an automation that is already saved', async () => {
    const { instance } = toolbox();
    expect(await instance.draftProposal({ workflowId: 'w-saved' })).toMatchObject({ error: expect.stringMatching(/already saved/) });
  });

  it('keeps a draft and schedules it, or discards it', async () => {
    const { instance, workflows, schedules } = toolbox();
    const proposal = { workflowId: 'w-draft', name: 'Morning brief', summary: '', nodeCount: 3, schedule: null };

    const kept = await instance.applySave(proposal, {
      name: 'Morning brief',
      schedule: { kind: 'DAILY', hour: 7, minute: 0, timezone: 'Asia/Kathmandu' },
    });
    expect(kept).toMatchObject({ kept: true, scheduled: true });
    expect(workflows.keepDraft).toHaveBeenCalledWith('w-draft', 'Morning brief');
    expect(schedules.create).toHaveBeenCalledWith('w-draft', expect.objectContaining({ kind: 'DAILY', hour: 7, timezone: 'Asia/Kathmandu' }));

    const dropped = await instance.applySave(proposal, null);
    expect(dropped).toMatchObject({ kept: false });
    expect(workflows.deleteDrafts).toHaveBeenCalledWith({ id: 'w-draft' });
  });
});

describe('scheduling', () => {
  it('saves one tool as a real workflow and schedules it, with its input as literals', async () => {
    const { instance, workflows, schedules } = toolbox();
    const result = (await instance.invoke('schedule_task', {
      name: 'Morning voice note',
      toolId: 'tts.kokoro',
      input: { text: 'Good morning' },
      schedule: { kind: 'weekly', weekday: 1, hour: '9', timezone: 'Asia/Kolkata' },
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ scheduled: true, scheduleId: 's1', workflowId: 'w-new', createdWorkflow: true });
    const [saved, , options] = workflows.create.mock.calls[0]!;
    expect(options).toBeUndefined(); // not a draft: a schedule must outlive the draft sweep
    expect((saved as unknown as { graph: { nodes: { inputs: unknown }[] } }).graph.nodes[0]!.inputs).toEqual({ text: { kind: 'literal', value: 'Good morning' } });
    expect(schedules.create).toHaveBeenCalledWith('w-new', expect.objectContaining({ kind: 'WEEKLY', weekday: 1, hour: 9, minute: 0, timezone: 'Asia/Kolkata' }));
  });

  it('schedules a saved automation once, normalising the instant to UTC', async () => {
    const { instance, workflows, schedules } = toolbox();
    await instance.invoke('schedule_task', { name: 'Tomorrow', workflowId: 'w1', schedule: { kind: 'ONCE', runAt: '2026-09-27T09:00:00+05:30' } });
    expect(workflows.create).not.toHaveBeenCalled();
    expect(schedules.create).toHaveBeenCalledWith('w1', expect.objectContaining({ kind: 'ONCE', runAt: '2026-09-27T03:30:00.000Z' }));
  });

  it('answers an incomplete rule with the reason and saves nothing', async () => {
    const { instance, workflows, schedules } = toolbox();
    const result = (await instance.invoke('schedule_task', { name: 'x', toolId: 'tts.kokoro', schedule: { kind: 'WEEKLY', hour: 9 } })) as { scheduled: boolean; problems: string[] };
    expect(result.scheduled).toBe(false);
    expect(result.problems.join(' ')).toMatch(/weekday/);
    expect(workflows.create).not.toHaveBeenCalled();
    expect(schedules.create).not.toHaveBeenCalled();
  });

  it('asks first to schedule, but lists and pauses freely', () => {
    const { instance } = toolbox();
    const spends = (name: string) => instance.definitions().find((tool) => tool.name === name)?.spends === true;
    expect(spends('schedule_task')).toBe(true);
    expect(spends('list_schedules')).toBe(false);
    expect(spends('unschedule')).toBe(false);
  });

  it('pauses by default and deletes only when asked', async () => {
    const { instance, schedules } = toolbox();
    expect(await instance.invoke('unschedule', { scheduleId: 's1' })).toMatchObject({ paused: true });
    expect(schedules.update).toHaveBeenCalledWith('s1', { enabled: false });
    expect(await instance.invoke('unschedule', { scheduleId: 's1', delete: true })).toMatchObject({ deleted: true });
    expect(schedules.remove).toHaveBeenCalledWith('s1');
  });
});

describe('the editor tools', () => {
  it('make_edit assembles a project from ids in order and answers with its link', async () => {
    const { instance, editor } = toolbox();
    const answer = (await instance.invoke('make_edit', { name: 'Reel', clips: ['a', 'b'], music: 'm', aspect: '9:16' })) as Record<string, unknown>;
    expect(editor.assemble).toHaveBeenCalledWith({ name: 'Reel', aspect: '9:16', clips: ['a', 'b'], music: 'm' });
    expect(answer).toMatchObject({ projectId: 'e2', link: '/editor/e2', seconds: 5 });
  });

  it('make_edit with no clips is answered, not thrown', async () => {
    const { instance, editor } = toolbox();
    expect(await instance.invoke('make_edit', { clips: [] })).toMatchObject({ error: expect.stringContaining('clips') });
    expect(editor.assemble).not.toHaveBeenCalled();
  });

  it('export_edit queues the export and points at check', async () => {
    const { instance, editor } = toolbox();
    expect(await instance.invoke('export_edit', { projectId: 'e1', quality: 'draft' })).toMatchObject({ jobId: 'job-x' });
    expect(editor.export).toHaveBeenCalledWith('e1', { quality: 'draft', format: 'mp4' });
  });
});
