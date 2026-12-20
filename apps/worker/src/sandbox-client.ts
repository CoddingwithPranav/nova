import type { CredentialVault } from '@homelab/credentials';
import { ToolPermanentError, ToolTransientError, type SandboxExecOptions, type SandboxInfo, type ToolSandbox } from '@homelab/tool-sdk';

/**
 * `ctx.sandbox`, spoken to the sandboxer (docs/coding-agents.md).
 *
 * The worker is the one place an agent's secret is opened for a sandbox: a
 * tool names the credential, this reads it from the vault, passes it to the
 * one command that needs it, and — for Codex, whose auth.json is rewritten
 * with rotated tokens after a run — seals the refreshed copy back. The secret
 * never passes through the tool, the job's input or its output.
 *
 * Plain `fetch` rather than `ctx.http`: this is infrastructure calling a
 * service on the compose network the operator configured, not a tool reaching
 * a URL it was handed — the same reasoning as the worker's own API calls.
 */

const BASE = process.env['SANDBOXER_URL']?.trim().replace(/\/+$/, '') || undefined;
const TOKEN = process.env['INTERNAL_API_TOKEN']?.trim() || undefined;
const PUBLIC = process.env['API_PUBLIC_URL']?.trim().replace(/\/+$/, '') || undefined;

/** Where Codex keeps its home for one run — outside /workspace, so the agent's own archive never carries the tokens. */
const CODEX_HOME = '/home/agent/.codex-run';

export function sandboxConfigured(): boolean {
  return Boolean(BASE && TOKEN);
}

export function createSandboxClient(vault: CredentialVault | undefined): ToolSandbox | undefined {
  if (!BASE || !TOKEN) return undefined;
  const base = BASE;
  const headers = { authorization: `Bearer ${TOKEN}` };

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new ToolTransientError(`The sandboxer is not answering: ${(cause as Error).message}`, cause, {
        code: 'UPSTREAM_DOWN',
        remediation: 'Check that the sandboxer container is running (docs/coding-agents.md).',
      });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const message = safeError(text) ?? `HTTP ${response.status}`;
      if (response.status === 429) throw new ToolTransientError(message, undefined, { retryAfterMs: 5 * 60_000 });
      if (response.status >= 500) throw new ToolTransientError(`The sandboxer failed: ${message}`);
      throw new ToolPermanentError(message);
    }
    return (await response.json()) as T;
  }

  async function secretOf(agent: NonNullable<SandboxExecOptions['agent']>): Promise<Record<string, string>> {
    if (!vault) throw new ToolPermanentError('This worker has no credential vault configured, so the agent cannot sign in.');
    try {
      return { ...(await vault.resolve(agent.credentialId, agent.type)) };
    } catch (cause) {
      throw new ToolPermanentError(`The ${agent.type} account could not be opened: ${(cause as Error).message}`, cause, {
        remediation: 'Pick a connected account on the node, or connect one on the Coding agents page.',
      });
    }
  }

  const client: ToolSandbox = {
    async create(options = {}) {
      return toInfo(await call<Record<string, unknown>>('POST', '/sandboxes', options));
    },
    async get(id) {
      try {
        return toInfo(await call<Record<string, unknown>>('GET', `/sandboxes/${id}`));
      } catch (error) {
        if (error instanceof ToolPermanentError) return null;
        throw error;
      }
    },
    async touch(id, keepAliveMinutes) {
      await call('POST', `/sandboxes/${id}/touch`, { keepAliveMinutes });
    },
    async writeFiles(id, files) {
      await call('PUT', `/sandboxes/${id}/files`, {
        files: files.map((file) => ({ path: file.path, base64: Buffer.from(file.content).toString('base64'), ...(file.mode ? { mode: file.mode } : {}) })),
      });
    },
    async readFile(id, path) {
      const response = await fetch(`${base}/sandboxes/${id}/file?path=${encodeURIComponent(path)}`, { headers });
      if (response.status === 404) return null;
      if (!response.ok) throw new ToolTransientError(`Could not read ${path}: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    async listFiles(id) {
      return (await call<{ files: { path: string; size: number; modifiedAt: string }[] }>('GET', `/sandboxes/${id}/tree`)).files;
    },
    async archive(id) {
      const response = await fetch(`${base}/sandboxes/${id}/archive`, { headers });
      if (!response.ok) throw new ToolTransientError(`Could not archive the workspace: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    async exec(id, options) {
      const env: Record<string, string> = { ...(options.env ?? {}) };
      let codexHome = false;
      if (options.agent?.type === 'claude-code') {
        const secret = await secretOf(options.agent);
        if (!secret['token']) throw new ToolPermanentError('The Claude Code account has no setup token.');
        env['CLAUDE_CODE_OAUTH_TOKEN'] = secret['token'];
      } else if (options.agent?.type === 'codex') {
        const secret = await secretOf(options.agent);
        if (!secret['authJson']) throw new ToolPermanentError('The Codex account has no auth.json — sign in again on the Coding agents page.');
        // Written into the agent's home, never /workspace, and removed after.
        await call('PUT', `/sandboxes/${id}/files`, {
          root: 'home',
          files: [{ path: `${CODEX_HOME.slice('/home/agent/'.length)}/auth.json`, base64: Buffer.from(secret['authJson']).toString('base64'), mode: 0o600 }],
        });
        env['CODEX_HOME'] = CODEX_HOME;
        codexHome = true;
      }

      const controller = new AbortController();
      const onAbort = () => {
        controller.abort();
        void fetch(`${base}/sandboxes/${id}/interrupt`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ runId: options.runId }) }).catch(() => undefined);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      let exitCode = -1;
      try {
        const response = await fetch(`${base}/sandboxes/${id}/exec`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ cmd: options.command, env, cwd: options.cwd ? `/workspace/${options.cwd.replace(/^\/+/, '')}` : '/workspace', timeoutMs: options.timeoutMs, runId: options.runId }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => '');
          throw new ToolTransientError(`The sandboxer refused the command: ${safeError(text) ?? response.status}`);
        }
        const decoder = new TextDecoder();
        let pending = '';
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (!line) continue;
            const frame = parseFrame(line);
            if (!frame) continue;
            if (typeof frame.exit === 'number') exitCode = frame.exit;
            else if (typeof frame.line === 'string') options.onLine?.(frame.line, frame.stream === 'stderr' ? 'stderr' : 'stdout');
          }
        }
        const last = parseFrame(pending);
        if (last && typeof last.exit === 'number') exitCode = last.exit;
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
        if (codexHome && options.agent) {
          // Codex rotated its tokens during the run (or refreshed a stale
          // session at start); the lab's copy must follow, or the next run
          // presents a superseded refresh token and is signed out.
          const refreshed = await fetch(`${base}/sandboxes/${id}/file?root=home&path=${encodeURIComponent(`${CODEX_HOME.slice('/home/agent/'.length)}/auth.json`)}`, { headers })
            .then(async (response) => (response.ok ? Buffer.from(await response.arrayBuffer()) : null))
            .catch(() => null);
          if (refreshed && vault) {
            await vault.replaceSecrets(options.agent.credentialId, { authJson: refreshed.toString('utf8') }).catch(() => undefined);
          }
          await fetch(`${base}/sandboxes/${id}/exec`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ cmd: ['rm', '-rf', CODEX_HOME], timeoutMs: 20_000, runId: `${options.runId}-cleanup` }),
          })
            .then((response) => response.text())
            .catch(() => undefined);
        }
      }
      return { exitCode };
    },
    async startPreview(id, options) {
      const info = toInfo(await call<Record<string, unknown>>('POST', `/sandboxes/${id}/preview`, options));
      return { url: info.previewPath ? client.previewUrl(info.previewPath) : null };
    },
    previewUrl(previewPath) {
      return PUBLIC ? `${PUBLIC}/${previewPath}` : null;
    },
    async destroy(id) {
      await call('DELETE', `/sandboxes/${id}`);
    },
  };
  return client;
}

function toInfo(body: Record<string, unknown>): SandboxInfo {
  return {
    id: String(body['id'] ?? ''),
    running: body['running'] === true,
    expiresAt: typeof body['expiresAt'] === 'string' ? body['expiresAt'] : null,
    previewPort: typeof body['previewPort'] === 'number' ? body['previewPort'] : null,
    previewPath: typeof body['previewPath'] === 'string' ? body['previewPath'] : null,
  };
}

function parseFrame(line: string): { stream?: string; line?: string; exit?: number } | null {
  try {
    return JSON.parse(line) as { stream?: string; line?: string; exit?: number };
  } catch {
    return null;
  }
}

function safeError(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : null;
  } catch {
    return text ? text.slice(0, 300) : null;
  }
}
