import { betterAuth } from 'better-auth';
import { prismaAdapter } from '@better-auth/prisma-adapter';
import { bearer } from 'better-auth/plugins/bearer';
import type { PrismaClient } from '@homelab/db';

export const AUTH = Symbol('BETTER_AUTH');

/**
 * Better Auth is mounted inside the API rather than in the Next.js app, so
 * there is exactly one auth authority. The dashboard talks to it over HTTP
 * with the Better Auth client.
 */
export function createAuth(prisma: PrismaClient) {
  return betterAuth({
    database: prismaAdapter(prisma, { provider: 'postgresql' }),
    // `/api/auth` — the same path the app is reached at in production, which
    // is why nginx forwards `/api/auth/` *without* stripping the prefix while
    // stripping it for every other `/api/` route.
    //
    // The alternative, mounting at `/auth` and letting the proxy rewrite, does
    // not work: Better Auth composes its router path from `baseURL`'s path
    // plus `basePath`. Give `baseURL` a path — as `https://host/api` has — and
    // it serves at `/api/auth` however `basePath` is set, and every auth route
    // 404s with nothing in the log to say why. Keeping the two identical means
    // the absolute URLs it generates are also correct, which matters the day
    // social sign-in is configured.
    basePath: '/api/auth',
    baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3001',
    secret: process.env.BETTER_AUTH_SECRET,
    emailAndPassword: {
      enabled: true,
      // A LAN-only lab has no mail server; verification would lock you out.
      requireEmailVerification: false,
      // Sign-up is open on a laptop and closed on a public host. `deploy.sh`
      // creates the operator account during bootstrap and then sets
      // SIGNUP_ENABLED=false, because an open sign-up route on a public IP is
      // an open door to every destructive endpoint in the API — the guard
      // knows sessions and API keys, not roles.
      disableSignUp: (process.env.SIGNUP_ENABLED ?? 'true').toLowerCase() === 'false',
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    // `homelab://` is the phone app's scheme (`apps/mobile`): a native fetch
    // usually sends no Origin at all, but one that does must not be refused.
    trustedOrigins: [process.env.CORS_ORIGIN ?? 'http://localhost:3000', 'homelab://'],
    // The phone has no cookie jar it can hand a WebSocket upgrade, so it signs
    // in, keeps the session token from `set-auth-token`, and sends it as
    // `Authorization: Bearer`. The guard and the voice upgrade both try an API
    // key first and fall through to `getSession`, which this plugin teaches to
    // read the header — so a session and a key share the one header.
    plugins: [bearer()],
  });
}

/** Inferred rather than annotated: betterAuth's return type is generic in the
 *  exact options object, so a widened annotation does not typecheck. */
export type Auth = ReturnType<typeof createAuth>;
