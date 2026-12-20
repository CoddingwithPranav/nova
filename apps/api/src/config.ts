import { z } from 'zod';
import { loadStorageConfig, type StorageConfig } from '@homelab/storage';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  BETTER_AUTH_SECRET: z.string().min(16, 'BETTER_AUTH_SECRET must be at least 16 characters'),
  BETTER_AUTH_URL: z.string().default('http://localhost:3001'),
  /**
   * Where this API answers, as the outside world reaches it.
   *
   * Separate from `BETTER_AUTH_URL`, and it has to be. Better Auth composes its
   * router path from that value's *path* plus its own `basePath`, so production
   * deliberately sets it to the bare origin — otherwise the library serves at
   * `/api/api/auth` and every auth route 404s. But the API itself is mounted
   * behind `/api`, so anything that builds a public URL from the origin alone
   * builds one that does not exist.
   *
   * That is not hypothetical: the OAuth callback was derived from
   * `BETTER_AUTH_URL`, so a deployed lab handed Google
   * `https://host/credentials/oauth/callback` — a 404 — while the route lived
   * at `https://host/api/credentials/oauth/callback`. The grant could never
   * complete, and it read as a credential that simply would not connect.
   *
   * Defaults to `BETTER_AUTH_URL` so a laptop, where the two genuinely are the
   * same, needs no new setting.
   */
  API_PUBLIC_URL: z.string().optional(),
  /**
   * Whether anyone may create an account.
   *
   * Open on a laptop, closed on a public host. There are no roles in this
   * application — every authenticated principal can reach every destructive
   * route — so the sign-up route is the only thing standing between the
   * internet and the whole lab. `deploy.sh` creates the operator account
   * during bootstrap and then flips this to `false`.
   */
  SIGNUP_ENABLED: envBoolean('SIGNUP_ENABLED', true),
});

/**
 * `z.coerce.boolean()` turns the string `'false'` into `true`, which is the
 * opposite of what an operator writing `SIGNUP_ENABLED=false` means. Mirrors
 * the same helper in `@homelab/storage`.
 */
function envBoolean(name: string, fallback: boolean) {
  return z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value.trim() === '') return fallback;
      const normalised = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalised)) return true;
      if (['false', '0', 'no', 'off'].includes(normalised)) return false;
      throw new Error(`${name} must be a boolean, got "${value}"`);
    });
}

/**
 * Storage is validated by its own schema in `@homelab/storage` and merged in
 * here, so the API and the worker cannot end up disagreeing about where
 * artifacts live — which they could when one read a validated `STORAGE_ROOT`
 * and the other read `process.env` directly.
 */
export type AppConfig = z.infer<typeof envSchema> & { storage: StorageConfig };

/**
 * Fails fast at boot rather than at the first request that needs a missing
 * variable — a misconfigured lab should not look healthy.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = z.prettifyError(result.error);
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return { ...result.data, storage: loadStorageConfig(env) };
}

export const CONFIG = Symbol('APP_CONFIG');
