import { z } from 'zod';
import { credential, defineTool } from '@homelab/tool-sdk';
import { agentInputFields, agentOutputSchema, LAB_BRIEF, runAgent, type AgentSpec } from './agent.js';
import { claudeEvent, codexEvent } from './events.js';

export * from './events.js';
export { LAB_BRIEF } from './agent.js';

/**
 * Claude Code and Codex as nodes (docs/coding-agents.md).
 *
 * Two independent tools, each on its own account type and pool — a Claude
 * run never waits on a Codex account — sharing one runner. The official CLIs
 * do the work inside a sandbox, signed in with the operator's subscription;
 * the lab supplies the workspace, the files, the preview and the archive.
 */

export const claudeSpec: AgentSpec = {
  kind: 'claude-code',
  label: 'Claude Code',
  presetSession: true,
  command({ prompt, model, resume, sessionId }) {
    return [
      'claude',
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      // Safe only because it is a sandbox: no host, no private network, no secrets but its own.
      '--dangerously-skip-permissions',
      '--append-system-prompt',
      LAB_BRIEF,
      ...(model ? ['--model', model] : []),
      ...(resume ? ['--resume', resume] : ['--session-id', sessionId]),
    ];
  },
  parse: claudeEvent,
};

export const codexSpec: AgentSpec = {
  kind: 'codex',
  label: 'Codex',
  presetSession: false,
  command({ prompt, model, resume }) {
    // Codex has no appended system prompt; the brief leads the task instead.
    const full = `${LAB_BRIEF}\n\nThe task:\n${prompt}`;
    const flags = ['--json', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', ...(model ? ['-m', model] : [])];
    return resume ? ['codex', 'exec', 'resume', resume, ...flags, full] : ['codex', 'exec', ...flags, '-C', '/workspace', full];
  },
  parse: codexEvent,
};

const claudeInput = z.object({
  ...agentInputFields,
  credentialId: credential('claude-code', { label: 'Claude account', optional: true }).describe('Leave empty to use any connected account.'),
});

const codexInput = z.object({
  ...agentInputFields,
  credentialId: credential('codex', { label: 'ChatGPT account', optional: true }).describe('Leave empty to use any connected account.'),
});

async function healthy() {
  return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
}

export const claudeCodeTool = defineTool({
  id: 'claude.code',
  name: 'Claude Code',
  version: '1.0.0',
  description:
    'Runs Claude Code on your Claude subscription in a sandbox: it builds, writes and runs code, and hands back what it put in out/, a live preview link for anything viewable, and the whole workspace. Continue a run by passing its sandbox and session.',
  category: 'coding',
  inputSchema: claudeInput,
  outputSchema: agentOutputSchema,
  // A run is the agent's whole session, and the sandbox's memory is the host's.
  resources: { pool: 'claude-code', memoryMb: 2048, cpuCores: 1 },
  timeoutMs: 130 * 60_000,
  retry: { attempts: 2, backoffMs: 60_000 },
  // A retry resumes the checkpointed session in the same workspace rather
  // than starting over, but the agent may still redo work it had begun.
  idempotent: false,
  node: { icon: 'SquareTerminal' },
  healthCheck: healthy,
  execute: (input, ctx) => runAgent(claudeSpec, input, ctx),
});

export const codexTool = defineTool({
  id: 'codex.code',
  name: 'Codex',
  version: '1.0.0',
  description:
    'Runs OpenAI Codex on your ChatGPT plan in a sandbox: it builds, writes and runs code, and hands back what it put in out/, a live preview link for anything viewable, and the whole workspace. Continue a run by passing its sandbox and session.',
  category: 'coding',
  inputSchema: codexInput,
  outputSchema: agentOutputSchema,
  resources: { pool: 'codex', memoryMb: 2048, cpuCores: 1 },
  timeoutMs: 130 * 60_000,
  retry: { attempts: 2, backoffMs: 60_000 },
  idempotent: false,
  node: { icon: 'SquareTerminal', brand: 'chatgpt' },
  healthCheck: healthy,
  execute: (input, ctx) => runAgent(codexSpec, input, ctx),
});
