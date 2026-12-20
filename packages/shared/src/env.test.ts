import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findEnvFile } from './env.js';

/** A throwaway monorepo: <root>/pnpm-workspace.yaml, <root>/.env, <root>/apps/api. */
function scaffold(withEnv: boolean): { root: string; appDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'homelab-env-'));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  if (withEnv) writeFileSync(join(root, '.env'), 'DATABASE_URL=postgresql://x\n');
  const appDir = join(root, 'apps', 'api');
  mkdirSync(appDir, { recursive: true });
  return { root, appDir };
}

describe('findEnvFile', () => {
  it('finds the workspace-root .env when starting from an app directory', () => {
    const { root, appDir } = scaffold(true);
    expect(findEnvFile(appDir)).toBe(join(root, '.env'));
  });

  it('finds the same file when starting from the workspace root', () => {
    const { root } = scaffold(true);
    expect(findEnvFile(root)).toBe(join(root, '.env'));
  });

  it('prefers a nearer .env over the workspace-root one', () => {
    const { appDir } = scaffold(true);
    writeFileSync(join(appDir, '.env'), 'DATABASE_URL=postgresql://local\n');
    expect(findEnvFile(appDir)).toBe(join(appDir, '.env'));
  });

  it('stops at the workspace root rather than escaping into the real filesystem', () => {
    const { appDir } = scaffold(false);
    expect(findEnvFile(appDir)).toBeUndefined();
  });
});
