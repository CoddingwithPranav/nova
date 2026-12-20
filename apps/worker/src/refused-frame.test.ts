import './load-env.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPrismaClient, type PrismaClient } from '@homelab/db';
import { Redis } from 'ioredis';
import type { WorkflowGraph } from '@homelab/shared';
import { createOrchestrator } from './orchestrator.js';

/**
 * Against the real Postgres and Redis: what is being tested is a set of row
 * writes across NodeRun and Job — the reset, the marker that bounds it to
 * once, and the checkpoint flag the video node reads — and a fake Prisma
 * would only prove the fake was written the way the test expected.
 */
const hasDatabase = Boolean(process.env['DATABASE_URL']);
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6380';

let redis: Redis | null = null;
try {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  await redis.connect();
} catch {
  redis?.disconnect();
  redis = null;
}
const describeLab = hasDatabase && redis ? describe : describe.skip;

let prisma: PrismaClient;
let workflowId: string;

/** story → scene3 (Flow image-to-video) → frame3 (ffmpeg last frame) → scene4 (Flow image-to-video). */
const graph: WorkflowGraph = {
  version: 1,
  nodes: [
    { id: 'story', toolId: 'echo', inputs: {}, position: { x: 0, y: 0 } },
    // An approval gate parked WAITING, so another test file's orphan sweep
    // (same database, run in parallel) never sees this run as all-terminal
    // and settles it from under the assertions.
    { id: 'gate', toolId: 'approval.request', inputs: {}, position: { x: 0, y: 0 } },
    {
      id: 'scene3',
      toolId: 'apiwrapper.flow.image-to-video',
      inputs: { image: { kind: 'literal', value: 'upload-1' }, prompt: { kind: 'binding', fromNode: 'story', path: 'text' } },
      position: { x: 0, y: 0 },
    },
    {
      id: 'frame3',
      toolId: 'ffmpeg',
      inputs: {
        operation: { kind: 'literal', value: 'lastFrame' },
        files: { kind: 'list', items: [{ kind: 'binding', fromNode: 'scene3', path: 'video' }] },
      },
      position: { x: 0, y: 0 },
    },
    {
      id: 'scene4',
      toolId: 'apiwrapper.flow.image-to-video',
      inputs: { image: { kind: 'binding', fromNode: 'frame3', path: 'file' }, prompt: { kind: 'binding', fromNode: 'story', path: 'text' } },
      position: { x: 0, y: 0 },
    },
  ],
  edges: [
    { id: 'a', source: 'story', target: 'scene3' },
    { id: 'g', source: 'story', target: 'gate' },
    { id: 'b', source: 'scene3', target: 'frame3' },
    { id: 'c', source: 'frame3', target: 'scene4' },
    { id: 'd', source: 'story', target: 'scene4' },
  ],
};

beforeAll(async () => {
  if (!hasDatabase || !redis) return;
  prisma = createPrismaClient();
  await prisma.$connect();
  for (const id of ['echo', 'ffmpeg', 'apiwrapper.flow.image-to-video', 'approval.request', 'apiwrapper.character', 'apiwrapper.image']) {
    await prisma.tool.upsert({ where: { id }, create: { id }, update: {} });
  }
  const workflow = await prisma.workflow.create({
    data: { name: 'refused-frame test', versions: { create: { version: 1, graph: graph as never } } },
  });
  workflowId = workflow.id;
});

afterAll(async () => {
  if (redis) redis.disconnect();
  if (!hasDatabase || !prisma) return;
  if (workflowId) await prisma.workflow.delete({ where: { id: workflowId } }).catch(() => undefined);
  await prisma.$disconnect();
});

async function seedRun() {
  const version = await prisma.workflowVersion.findFirstOrThrow({ where: { workflowId } });
  // Created terminal and flipped to RUNNING once every node exists: the
  // orphan sweep another test file runs against the same database settles a
  // QUEUED/RUNNING run whose nodes are all terminal, and mid-seed this one is.
  const run = await prisma.workflowRun.create({
    data: { workflowId, workflowVersionId: version.id, status: 'CANCELLED', startedAt: new Date() },
  });
  const done = (nodeId: string, toolId: string, output: unknown) =>
    prisma.nodeRun.create({
      data: {
        workflowRunId: run.id,
        nodeId,
        toolId,
        status: 'COMPLETED',
        output: output as never,
        finishedAt: new Date(),
        job: { create: { toolId, status: 'COMPLETED', input: {}, output: output as never, checkpoint: { gatewayJobId: 'old-render', wrapper: 'flow', path: '/v1/video' } } },
      },
    });
  await done('story', 'echo', { text: 'a scene' });
  await prisma.nodeRun.create({ data: { workflowRunId: run.id, nodeId: 'gate', toolId: 'approval.request', status: 'WAITING' } });
  await done('scene3', 'apiwrapper.flow.image-to-video', { video: { artifactId: 'v3' } });
  await done('frame3', 'ffmpeg', { file: { artifactId: 'f3' } });
  await prisma.nodeRun.create({
    data: {
      workflowRunId: run.id,
      nodeId: 'scene4',
      toolId: 'apiwrapper.flow.image-to-video',
      status: 'FAILED',
      error: 'Flow refused',
      errorCode: 'CONTENT_REFUSED',
      finishedAt: new Date(),
      job: { create: { toolId: 'apiwrapper.flow.image-to-video', status: 'FAILED', input: {}, error: 'Flow refused', errorCode: 'CONTENT_REFUSED' } },
    },
  });
  await prisma.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
  return run.id;
}

/**
 * The shape that actually failed on nova: sheet → opening frame → scene.
 * `sheet` is `apiwrapper.character`, and a safety refusal of `scene` has to
 * reach it — a face the filter refuses is refused in every later episode too.
 */
const safetyGraph: WorkflowGraph = {
  version: 1,
  nodes: [
    { id: 'story', toolId: 'echo', inputs: {}, position: { x: 0, y: 0 } },
    { id: 'gate', toolId: 'approval.request', inputs: {}, position: { x: 0, y: 0 } },
    {
      id: 'sheet',
      toolId: 'apiwrapper.character',
      inputs: {
        series: { kind: 'literal', value: 'Test Series' },
        cast: { kind: 'literal', value: 'A woman of fifty-five in a crystal kitchen, an original design.' },
      },
      position: { x: 0, y: 0 },
    },
    {
      id: 'frame0',
      toolId: 'apiwrapper.image',
      inputs: { image: { kind: 'binding', fromNode: 'sheet', path: 'sheet' }, prompt: { kind: 'binding', fromNode: 'story', path: 'text' } },
      position: { x: 0, y: 0 },
    },
    {
      id: 'scene1',
      toolId: 'apiwrapper.flow.image-to-video',
      inputs: { image: { kind: 'binding', fromNode: 'frame0', path: 'image' }, prompt: { kind: 'binding', fromNode: 'story', path: 'text' } },
      position: { x: 0, y: 0 },
    },
  ],
  edges: [
    { id: 'a', source: 'story', target: 'sheet' },
    { id: 'g', source: 'story', target: 'gate' },
    { id: 'b', source: 'sheet', target: 'frame0' },
    { id: 'c', source: 'frame0', target: 'scene1' },
  ],
};

describeLab('a refusal that names minors', () => {
  // Flow's verdict, word for word, from run cmu9p3ols003r08m8m7a8jg59.
  const MINORS =
    'Flow image to video failed (account 9nd11cxy-profile-7): Flow failed the generation: warning Failed This prompt might violate our policies about generating harmful content related to minors.';

  it('redraws the character sheet too, and never asks to keep the character', async () => {
    // A unique name, and torn down in `finally`: a workflow left behind by a
    // failed assertion makes every later run of this file fail on the name
    // rather than on what it is testing.
    const name = `safety refusal test ${Date.now()}`;
    const workflow = await prisma.workflow.create({
      data: { name, versions: { create: { version: 1, graph: safetyGraph as never } } },
    });
    const version = await prisma.workflowVersion.findFirstOrThrow({ where: { workflowId: workflow.id } });
    const run = await prisma.workflowRun.create({
      data: { workflowId: workflow.id, workflowVersionId: version.id, status: 'CANCELLED', startedAt: new Date() },
    });
    const done = (nodeId: string, toolId: string, output: unknown) =>
      prisma.nodeRun.create({
        data: {
          workflowRunId: run.id,
          nodeId,
          toolId,
          status: 'COMPLETED',
          output: output as never,
          finishedAt: new Date(),
          job: { create: { toolId, status: 'COMPLETED', input: {}, output: output as never, checkpoint: { gatewayJobId: 'old', wrapper: 'gemini' } } },
        },
      });
    await done('story', 'echo', { text: 'a scene' });
    await prisma.nodeRun.create({ data: { workflowRunId: run.id, nodeId: 'gate', toolId: 'approval.request', status: 'WAITING' } });
    await done('sheet', 'apiwrapper.character', { sheet: { artifactId: 's1' }, version: 1 });
    await done('frame0', 'apiwrapper.image', { image: { artifactId: 'i1' } });
    await prisma.nodeRun.create({
      data: {
        workflowRunId: run.id,
        nodeId: 'scene1',
        toolId: 'apiwrapper.flow.image-to-video',
        status: 'FAILED',
        error: MINORS,
        errorCode: 'CONTENT_REFUSED',
        finishedAt: new Date(),
        job: { create: { toolId: 'apiwrapper.flow.image-to-video', status: 'FAILED', input: {}, error: MINORS, errorCode: 'CONTENT_REFUSED' } },
      },
    });
    await prisma.workflowRun.update({ where: { id: run.id }, data: { status: 'RUNNING' } });

    const orchestrator = createOrchestrator({
      prisma,
      redis: redis!,
      workflowQueue: { add: vi.fn(async () => undefined) } as never,
      publish: vi.fn(async () => undefined),
    });
    await orchestrator.advance(run.id);

    const nodes = await prisma.nodeRun.findMany({ where: { workflowRunId: run.id }, include: { job: true } });
    const byId = Object.fromEntries(nodes.map((node) => [node.nodeId, node]));
    // The sheet is reset too — one hop further back than an originality
    // refusal reaches. It is the first thing to run, so it is what queues.
    expect(byId['sheet']!.status).toBe('QUEUED');
    expect(byId['frame0']!.status).toBe('PENDING');
    expect(byId['scene1']!.status).toBe('PENDING');
    // `unsafe` is the whole fix: without it the image node prepends "keep the
    // reference character exactly as shown", and on nova the new frame was
    // refused for the same reason 2m36s later.
    expect(byId['sheet']!.job!.checkpoint).toEqual({ nodeState: { redesign: true, unsafe: true } });
    expect(byId['frame0']!.job!.checkpoint).toEqual({ nodeState: { redesign: true, unsafe: true } });
    expect(byId['scene1']!.metadata).toMatchObject({ frameRegenerated: { regenerated: 'frame0', reason: 'safety', sheet: 'sheet' } });

    await prisma.workflowRun.delete({ where: { id: run.id } });
    await prisma.workflow.delete({ where: { id: workflow.id } });
  });

  afterAll(async () => {
    if (!hasDatabase || !prisma) return;
    await prisma.workflow.deleteMany({ where: { name: { startsWith: 'safety refusal test' } } }).catch(() => undefined);
  });
});

describeLab('a refused source frame', () => {
  it('re-renders the scene the frame came from, once, with the redesign flag', async () => {
    const runId = await seedRun();
    const orchestrator = createOrchestrator({
      prisma,
      redis: redis!,
      workflowQueue: { add: vi.fn(async () => undefined) } as never,
      publish: vi.fn(async () => undefined),
    });

    await orchestrator.advance(runId);
    const nodes = await prisma.nodeRun.findMany({ where: { workflowRunId: runId }, include: { job: true } });
    const byId = Object.fromEntries(nodes.map((node) => [node.nodeId, node]));
    // The chain was reset; the scene is queued again, the rest wait on it.
    expect(byId['scene3']!.status).toBe('QUEUED');
    expect(byId['frame3']!.status).toBe('PENDING');
    expect(byId['scene4']!.status).toBe('PENDING');
    expect(byId['story']!.status).toBe('COMPLETED');
    // The video node will read this and prepend the redesign instruction —
    // and the old gateway job id is gone, so it renders rather than resumes.
    expect(byId['scene3']!.job!.checkpoint).toEqual({ nodeState: { redesign: true } });
    expect(byId['scene4']!.metadata).toMatchObject({ frameRegenerated: { regenerated: 'scene3' } });

    // Rung 2: the new frame was refused too, so the *wording* is what is
    // left. Only the refused node comes back, and the flag it comes back
    // with is the only thing that lets an image-to-video node rewrite its
    // own prompt. Before this rung existed all three attempts sent a
    // byte-identical prompt.
    const settle = async (nodeId: string, output: unknown) => {
      await prisma.nodeRun.update({ where: { id: byId[nodeId]!.id }, data: { status: 'COMPLETED', output: output as never } });
      await prisma.job.update({ where: { id: byId[nodeId]!.job!.id }, data: { status: 'COMPLETED' } });
    };
    const refuseScene4 = async (error: string) => {
      await prisma.nodeRun.update({ where: { id: byId['scene4']!.id }, data: { status: 'FAILED', errorCode: 'CONTENT_REFUSED', error } });
      await prisma.job.update({ where: { id: byId['scene4']!.job!.id }, data: { status: 'FAILED' } });
    };
    await settle('scene3', { video: { artifactId: 'v3b' } });
    await settle('frame3', { file: { artifactId: 'f3b' } });
    await refuseScene4('Flow refused again');

    await orchestrator.advance(runId);
    const second = await prisma.nodeRun.findMany({ where: { workflowRunId: runId }, include: { job: true } });
    const afterTwo = Object.fromEntries(second.map((node) => [node.nodeId, node]));
    expect(Object.fromEntries(second.map((node) => [node.nodeId, node.status]))).toEqual({
      story: 'COMPLETED',
      gate: 'WAITING',
      // Untouched: rung 2 is the wording of the refused node alone, so the
      // frame that was already redrawn is not thrown away and re-paid for.
      scene3: 'COMPLETED',
      frame3: 'COMPLETED',
      scene4: 'QUEUED',
    });
    expect(afterTwo['scene4']!.job!.checkpoint).toEqual({ nodeState: { rewriteAfterFrame: true, reason: 'originality' } });
    expect(afterTwo['scene4']!.metadata).toMatchObject({
      frameRegenerated: { regenerated: 'scene3' },
      wordingRewritten: { reason: 'originality' },
    });

    // Rung 3: both rungs are on the row, so nothing fires and the refusal
    // is final.
    await refuseScene4('Flow refused a third time');
    await orchestrator.advance(runId);
    const third = await prisma.nodeRun.findMany({ where: { workflowRunId: runId } });
    expect(Object.fromEntries(third.map((node) => [node.nodeId, node.status]))).toEqual({
      story: 'COMPLETED',
      gate: 'WAITING',
      scene3: 'COMPLETED',
      frame3: 'COMPLETED',
      scene4: 'FAILED',
    });

    await prisma.workflowRun.delete({ where: { id: runId } });
  });
});
