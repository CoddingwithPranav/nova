import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  artifactIdsOf,
  FailureCode,
  fileReferenceList,
  ToolCancelledError,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { classifyFailure, previewPlan, typeOf, type AgentProgress } from './events.js';

/**
 * One coding-agent run, whichever agent (docs/coding-agents.md).
 *
 * The flow is the same for Claude Code and Codex; only the command line and
 * the event format differ, and those are handed in. A run gets a sandbox (a
 * new one, the one a previous attempt made, or one the operator names to keep
 * working in), the starting files, the agent — then whatever it left in
 * `out/` becomes the node's files, a preview is started if it said how, and
 * the whole workspace is kept as an archive.
 *
 * The sandbox and the session are checkpointed **before** the agent starts
 * (ADR 0023): a retry after a crash resumes that conversation in that
 * workspace instead of paying for the work again.
 */

export const LAB_BRIEF = `You are working inside a sandbox for the operator's home lab, not on their computer.
- There is no person watching. Never ask a question or wait for approval; make sensible decisions and note them in your final message.
- Work in /workspace. Files the operator gave you are in /workspace/inputs.
- Put every deliverable a person should receive — a built site, a PDF, images, a zip, a document — in /workspace/out. Anything else stays in the workspace.
- If you built something that can be viewed in a browser, write /workspace/.lab/preview.json. Prefer a production build served as static files: {"static": "out"}. Use relative asset paths (Vite: base: './'), because the preview is served under a sub-path. Only if it truly needs a server: {"command": "npm run start", "port": 5173, "cwd": "app"} — it must listen on 0.0.0.0 on a port from 1024 to 65535, must not exit, and must serve under the base path in $PREVIEW_BASE.
- Install what you need with npm or pip; the internet is reachable through a proxy. Private addresses are not.
- End with a short summary: what you made, where it is, how to run it, and anything left undone.`;

export const agentInputFields = {
  task: ui(z.string().min(3).max(20_000).describe('What to build or do — as you would tell a developer.'), { control: 'textarea' }),
  files: fileReferenceList({ describe: 'Files to start from, put in /workspace/inputs (optional).', max: 20 }).optional(),
  gitUrl: z
    .string()
    .max(500)
    .regex(/^https:\/\/[^\s]+$/, 'An https:// git URL')
    .optional()
    .describe('A public repository to clone into /workspace/repo first (optional).'),
  sandboxId: z.string().regex(/^[a-z0-9]{8,32}$/).optional().describe('Keep working in an earlier run\'s sandbox — its id from that run\'s output.'),
  sessionId: z.string().max(100).optional().describe('Continue that run\'s conversation too, so the agent remembers it (optional).'),
  model: z.string().max(60).optional().describe('Leave empty for the account default.'),
  maxMinutes: z.number().int().min(2).max(120).default(30).describe('Stop the agent after this long.'),
  keepAliveHours: z.number().int().min(1).max(168).default(8).describe('Keep the sandbox (and its preview) this long after the run.'),
  memoryMb: z.number().int().min(1024).max(8192).default(2048).describe('Memory for the sandbox.'),
};

export const agentOutputSchema = z.object({
  summary: z.string(),
  ok: z.boolean(),
  sandboxId: z.string(),
  sessionId: z.string().nullable(),
  /** Where the preview is served through the lab; null when nothing was started or the lab has no public URL. */
  previewUrl: z.string().nullable(),
  /** `previews/<id>/<key>/` under the API — for a client that knows the lab's address when the worker does not. */
  previewPath: z.string().nullable(),
  previewStarted: z.boolean(),
  deliverables: z.array(z.object({ type: z.literal('file'), artifactId: z.string(), filename: z.string(), mimeType: z.string(), size: z.number() })),
  workspace: z.object({ type: z.literal('file'), artifactId: z.string(), filename: z.string(), mimeType: z.string(), size: z.number() }).nullable(),
  files: z.array(z.string()),
  exitCode: z.number(),
  costUsd: z.number().nullable(),
});

export interface AgentSpec {
  kind: 'claude-code' | 'codex';
  label: string;
  /** The command line. `resume` is the session to continue, if any. */
  command(options: { prompt: string; model?: string | undefined; resume: string | null; sessionId: string }): string[];
  parse(line: string): AgentProgress | null;
  /** Claude takes a session id up front; Codex names one in its first event. */
  presetSession: boolean;
}

export const agentInputSchema = z.object(agentInputFields);
type AgentInput = z.infer<typeof agentInputSchema> & { credentialId?: string | undefined };

const MAX_DELIVERABLES = 25;
const MAX_DELIVERABLE_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

export async function runAgent(spec: AgentSpec, input: AgentInput, ctx: ToolContext) {
  const sandbox = ctx.sandbox;
  if (!sandbox) {
    throw new ToolPermanentError('This lab has no sandboxer, so there is nowhere safe to run a coding agent.', undefined, {
      remediation: 'Start the sandboxer and sandbox-egress containers and set SANDBOXER_URL on the worker (docs/coding-agents.md).',
    });
  }
  const credentialId = input.credentialId ?? ctx.assignedCredentialId;
  if (!credentialId) {
    throw new ToolPermanentError(`No ${spec.label} account is connected.`, undefined, { remediation: 'Connect one on the Coding agents page.' });
  }

  // ── The workspace: named, remembered, or new ──
  const saved = ctx.checkpoint.previous;
  let sandboxId = input.sandboxId ?? (typeof saved?.['sandboxId'] === 'string' ? saved['sandboxId'] : null);
  let info = sandboxId ? await sandbox.get(sandboxId) : null;
  if (sandboxId && !info) {
    if (input.sandboxId) throw new ToolPermanentError(`Sandbox ${input.sandboxId} no longer exists — it expired or was deleted.`, undefined, { remediation: 'Leave "sandboxId" empty to start in a new one.' });
    sandboxId = null;
  }
  const fresh = !sandboxId;
  if (!sandboxId) {
    await ctx.reportProgress(3, 'Making a sandbox');
    info = await sandbox.create({ memoryMb: input.memoryMb, cpus: 1, keepAliveMinutes: input.keepAliveHours * 60, label: input.task.slice(0, 60) });
    sandboxId = info.id;
  }
  const previewPath = info?.previewPath ?? null;

  const resume = input.sessionId ?? (typeof saved?.['sessionId'] === 'string' ? saved['sessionId'] : null);
  const sessionId = resume ?? randomUUID();
  // Saved before the agent starts: a retry finds this workspace and this conversation.
  await ctx.checkpoint.save({ sandboxId, ...(spec.presetSession || resume ? { sessionId } : {}) });

  if (fresh) {
    const ids = artifactIdsOf(input.files ?? []);
    if (ids.length > 0) {
      await ctx.reportProgress(5, `Copying ${ids.length} file(s) in`);
      const files = [];
      for (const id of ids) {
        const artifact = await ctx.readArtifact(id);
        const chunks: Buffer[] = [];
        for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
        files.push({ path: `inputs/${artifact.filename.replace(/[\\/]/g, '_')}`, content: Buffer.concat(chunks) });
      }
      await sandbox.writeFiles(sandboxId, files);
    }
    if (input.gitUrl) {
      await ctx.reportProgress(7, 'Cloning the repository');
      const clone = await sandbox.exec(sandboxId, { command: ['git', 'clone', '--depth', '50', input.gitUrl, 'repo'], timeoutMs: 5 * 60_000, runId: `${ctx.jobId}-clone`, signal: ctx.signal });
      if (clone.exitCode !== 0) throw new ToolPermanentError(`Could not clone ${input.gitUrl} (exit ${clone.exitCode}).`, undefined, { remediation: 'Check the URL is a public https repository.' });
    }
  }

  // ── The agent ──
  await ctx.reportProgress(10, `${spec.label} is working`);
  const prompt = input.task.trim();
  let session: string | null = spec.presetSession || resume ? sessionId : null;
  let result = '';
  let isError = false;
  let costUsd: number | null = null;
  let lastNote = '';
  let notes = 0;
  const tail: string[] = [];
  const started = Date.now();
  const budget = input.maxMinutes * 60_000;

  const run = await sandbox.exec(sandboxId, {
    command: spec.command({ prompt, model: input.model, resume, sessionId }),
    timeoutMs: budget,
    runId: ctx.jobId,
    signal: ctx.signal,
    // Where the preview will be mounted, for a dev server that must know its base path.
    ...(previewPath ? { env: { PREVIEW_BASE: `/api/${previewPath}` } } : {}),
    agent: { type: spec.kind, credentialId },
    onLine: (line, stream) => {
      tail.push(line);
      if (tail.length > 60) tail.shift();
      const event = spec.parse(line);
      if (!event) {
        if (line.trim()) ctx.logger.debug(`[${stream}] ${line.slice(0, 500)}`);
        return;
      }
      if (event.sessionId && event.sessionId !== session) {
        session = event.sessionId;
        void ctx.checkpoint.save({ sandboxId, sessionId: session }).catch(() => undefined);
      }
      if (event.result !== undefined) result = event.result;
      if (event.isError) isError = true;
      if (event.error) tail.push(event.error);
      if (event.costUsd !== undefined) costUsd = event.costUsd;
      if (event.note && event.note !== lastNote) {
        lastNote = event.note;
        notes += 1;
        ctx.logger.info(event.note);
        // Time-based, capped short of the finishing steps: an agent's work has no known length.
        const percent = 10 + Math.min(70, Math.round(((Date.now() - started) / budget) * 70));
        if (notes % 3 === 1) void ctx.reportProgress(percent, event.note);
      }
    },
  });
  if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);

  if (run.exitCode !== 0 || isError) {
    const text = [result, ...tail].join('\n');
    // A checkpointed session the agent never actually started (the attempt
    // died first) cannot be resumed; forget it so the retry begins afresh in
    // the same workspace.
    if (resume && !input.sessionId && /no conversation found|session .*not found|thread .*not found|no rollout found/i.test(text)) {
      await ctx.checkpoint.save({ sandboxId });
      throw new ToolTransientError(`The earlier ${spec.label} session could not be resumed; retrying with a new one in the same sandbox.`);
    }
    const failure = classifyFailure(text);
    const timedOut = run.exitCode === 124 || run.exitCode === 137;
    if (failure.kind === 'signed-out') {
      throw new ToolTransientError(`${spec.label} is signed out: ${failure.message}`, undefined, {
        code: FailureCode.SIGNED_OUT,
        remediation: spec.kind === 'codex' ? 'Sign in again on the Coding agents page; the job resumes by itself.' : 'Run `claude setup-token` and paste the new token into the account; the job resumes by itself.',
      });
    }
    if (failure.kind === 'usage-limit') {
      throw new ToolTransientError(`${spec.label} hit its usage limit: ${failure.message}`, undefined, { code: FailureCode.RATE_LIMITED, retryAfterMs: failure.retryAfterMs });
    }
    // A timeout or a failure after real work still leaves a workspace worth
    // keeping; everything below runs, and `ok: false` says how it ended.
    if (!timedOut && !result && run.exitCode !== 0 && notes === 0) {
      throw new ToolTransientError(`${spec.label} stopped before doing anything (exit ${run.exitCode}): ${failure.message}`);
    }
    if (timedOut) result = `${result}\n\nStopped after ${input.maxMinutes} minutes.`.trim();
  }

  // ── What it made ──
  await ctx.reportProgress(84, 'Collecting what it made');
  const tree = await sandbox.listFiles(sandboxId);
  const outFiles = tree.filter((file) => file.path.startsWith('out/') && file.size <= MAX_DELIVERABLE_BYTES).slice(0, MAX_DELIVERABLES);
  const deliverables = [];
  for (const file of outFiles) {
    const bytes = await sandbox.readFile(sandboxId, file.path);
    if (!bytes) continue;
    const { mimeType, kind } = typeOf(file.path);
    const stored = await ctx.saveArtifact(bytes, { filename: file.path.slice('out/'.length).replace(/\//g, '__'), kind, mimeType, metadata: { sandboxId, path: file.path, agent: spec.kind } });
    deliverables.push({ type: 'file' as const, artifactId: stored.id, filename: stored.filename, mimeType, size: stored.bytes });
  }

  await ctx.reportProgress(90, 'Starting the preview');
  const planText = (await sandbox.readFile(sandboxId, '.lab/preview.json'))?.toString('utf8') ?? null;
  const plan = previewPlan(planText, tree.some((file) => file.path === 'out/index.html'));
  let previewStarted = false;
  if (plan) {
    try {
      await sandbox.startPreview(sandboxId, plan);
      previewStarted = true;
    } catch (error) {
      ctx.logger.warn(`The preview did not start: ${(error as Error).message}`);
    }
  }

  await ctx.reportProgress(94, 'Keeping the workspace');
  let workspace = null;
  const archive = await sandbox.archive(sandboxId).catch(() => null);
  if (archive && archive.length <= MAX_ARCHIVE_BYTES) {
    const stored = await ctx.saveArtifact(archive, { filename: `workspace-${sandboxId}.tar.gz`, kind: 'OTHER', mimeType: 'application/gzip', metadata: { sandboxId, agent: spec.kind } });
    workspace = { type: 'file' as const, artifactId: stored.id, filename: stored.filename, mimeType: 'application/gzip', size: stored.bytes };
  }
  await sandbox.touch(sandboxId, input.keepAliveHours * 60).catch(() => undefined);
  await ctx.checkpoint.clear();

  const ok = run.exitCode === 0 && !isError;
  await ctx.reportProgress(100, ok ? `${deliverables.length} file(s)${previewStarted ? ', preview running' : ''}` : 'Finished with problems');
  return toolResult(
    {
      summary: (result || tail.slice(-8).join('\n')).slice(0, 20_000),
      ok,
      sandboxId,
      sessionId: session,
      previewUrl: previewStarted && previewPath ? sandbox.previewUrl(previewPath) : null,
      previewPath: previewStarted ? previewPath : null,
      previewStarted,
      deliverables,
      workspace,
      files: tree.map((file) => file.path).slice(0, 500),
      exitCode: run.exitCode,
      costUsd,
    },
    {
      metadata: { agent: spec.kind, account: credentialId, sandboxId, sessionId: session, model: input.model ?? null },
      metrics: { deliverables: deliverables.length, files: tree.length, minutes: Math.round((Date.now() - started) / 60_000) },
    },
  );
}
