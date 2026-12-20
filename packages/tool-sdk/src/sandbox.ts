/**
 * A container a tool can run code in (docs/coding-agents.md).
 *
 * The coding-agent nodes need a workspace where Claude Code or Codex may write
 * and run anything. A tool never touches Docker and never sees the agent's
 * secret: it names a credential in `exec({agent})`, and the worker opens it,
 * hands it to the one process that needs it and — for Codex, whose tokens
 * rotate — seals the refreshed file back into the vault afterwards.
 *
 * Optional on the context, like `settings`: a lab without the sandboxer
 * (a laptop that never started it) simply has none, and a tool says so.
 */
export interface ToolSandbox {
  create(options?: { memoryMb?: number; cpus?: number; keepAliveMinutes?: number; label?: string }): Promise<SandboxInfo>;
  get(id: string): Promise<SandboxInfo | null>;
  /** Extends its life; an idle sandbox is stopped (workspace kept) and an expired one removed. */
  touch(id: string, keepAliveMinutes: number): Promise<void>;
  /** Paths are relative to /workspace. */
  writeFiles(id: string, files: { path: string; content: Buffer | string; mode?: number }[]): Promise<void>;
  readFile(id: string, path: string): Promise<Buffer | null>;
  /** Every file under /workspace, without node_modules, .git and .venv. */
  listFiles(id: string): Promise<{ path: string; size: number; modifiedAt: string }[]>;
  /** The workspace as a .tar.gz, the same exclusions. */
  archive(id: string): Promise<Buffer>;
  exec(id: string, options: SandboxExecOptions): Promise<{ exitCode: number }>;
  /** Serves `port` from inside the sandbox through the lab, at its `previewPath`. */
  startPreview(id: string, options: { port: number; command?: string; cwd?: string }): Promise<{ url: string | null }>;
  /** The absolute preview URL for a path, or null when the lab has no public address (a laptop). */
  previewUrl(previewPath: string): string | null;
  destroy(id: string): Promise<void>;
}

export interface SandboxInfo {
  id: string;
  running: boolean;
  expiresAt: string | null;
  previewPort: number | null;
  /**
   * `previews/<id>/<key>/`, relative to the API root. The key is the
   * preview's only credential — no lab cookie is sent or accepted — so the
   * path is also its share link, and dies with the sandbox.
   */
  previewPath: string | null;
}

export interface SandboxExecOptions {
  command: string[];
  env?: Record<string, string>;
  /** Relative to /workspace. */
  cwd?: string;
  timeoutMs: number;
  /** Names the run so `signal` can stop it — and everything it started. */
  runId: string;
  signal?: AbortSignal;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /**
   * The agent's account, opened by the worker for this one command:
   * `claude-code` puts its token in the environment, `codex` writes its
   * auth.json into a private CODEX_HOME and seals the refreshed copy back.
   */
  agent?: { type: 'claude-code' | 'codex'; credentialId: string };
}
