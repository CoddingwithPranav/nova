import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Node-only. Kept off the `@homelab/shared` barrel and reachable solely at
 * `@homelab/shared/env`, so the dashboard's browser bundle never pulls in
 * `node:fs`.
 */

const WORKSPACE_MARKER = 'pnpm-workspace.yaml';

/**
 * Walks up from `startDir` for the nearest `.env`, stopping once the workspace
 * root is checked so the search can never escape into the real filesystem.
 * Returns the absolute path, or `undefined` when there is no `.env` to load.
 */
export function findEnvFile(startDir: string): string | undefined {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    if (existsSync(join(dir, WORKSPACE_MARKER))) return undefined;

    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Populates `process.env` from the workspace `.env` before any module reads it.
 *
 * Every app has to run correctly from its own package directory — that is what
 * `turbo run dev` does — so the file is resolved relative to this module rather
 * than to `process.cwd()`. Real environment variables win over the file, which
 * leaves Docker and CI, where the variables are injected and no `.env` exists,
 * untouched.
 *
 * Returns the file that was loaded, or `undefined` when there was none.
 */
export function loadWorkspaceEnv(
  startDir = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const envFile = findEnvFile(startDir);
  if (envFile) process.loadEnvFile(envFile);
  return envFile;
}
