/**
 * Manage sign-in accounts without the sign-up route, which a public lab keeps
 * closed (`SIGNUP_ENABLED=false`, `auth.provider.ts`).
 *
 *     node apps/api/dist/cli/users.js list
 *     node apps/api/dist/cli/users.js create <email> [name]
 *     node apps/api/dist/cli/users.js set-password <email>
 *     node apps/api/dist/cli/users.js set-password --all-except <email>
 *
 * Every password is generated here and printed once. It goes through Better
 * Auth's own context — the same hasher sign-in verifies with — so a hash can
 * never be in a format the login form refuses. Setting a password signs the
 * user out everywhere: a reset is for when the old one should stop working,
 * and so should the sessions it opened.
 */
import { randomBytes } from 'node:crypto';
import { createLocalAccountIssuer } from 'better-auth/db';
import { createPrismaClient } from '@homelab/db';
import { createAuth } from '../auth/auth.provider.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** 20 characters from an alphabet without look-alikes (0/O, 1/l/I). */
export function generatePassword(length = 20): string {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (const byte of bytes) {
    // Reject the biased tail so every character is equally likely.
    if (byte >= 256 - (256 % ALPHABET.length)) continue;
    out += ALPHABET[byte % ALPHABET.length];
    if (out.length === length) break;
  }
  return out.length === length ? out : generatePassword(length);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const prisma = createPrismaClient();
  await prisma.$connect();
  const auth = createAuth(prisma);
  const ctx = await auth.$context;

  const setPassword = async (userId: string, email: string) => {
    const password = generatePassword();
    const hash = await ctx.password.hash(password);
    const credential = await ctx.internalAdapter.findCredentialAccount(userId);
    if (credential) await ctx.internalAdapter.updatePassword(userId, hash);
    else await ctx.internalAdapter.linkAccount({ userId, providerId: 'credential', issuer: createLocalAccountIssuer('credential'), accountId: userId, password: hash });
    await ctx.internalAdapter.deleteUserSessions(userId);
    console.log(`  ${email.padEnd(32)} ${password}`);
  };

  try {
    switch (command) {
      case 'list': {
        const users = await prisma.user.findMany({ orderBy: { createdAt: 'asc' } });
        for (const user of users) {
          console.log(`  ${user.email.padEnd(32)} ${user.name.padEnd(20)} ${user.createdAt.toISOString().slice(0, 10)}`);
        }
        console.log(`\n  ${users.length} user(s)`);
        break;
      }
      case 'create': {
        const [rawEmail, ...nameParts] = args;
        const email = rawEmail?.trim().toLowerCase();
        if (!email || !email.includes('@')) throw new Error('Usage: create <email> [name]');
        if (await prisma.user.findUnique({ where: { email } })) throw new Error(`${email} already has an account — use set-password.`);
        const name = nameParts.join(' ').trim() || email.split('@')[0]!;
        const user = await ctx.internalAdapter.createUser({ email, name, emailVerified: true }, { method: 'admin' });
        console.log('\n  Created');
        await setPassword(user.id, email);
        break;
      }
      case 'set-password': {
        const exceptIndex = args.indexOf('--all-except');
        const where =
          exceptIndex >= 0
            ? { email: { not: (args[exceptIndex + 1] ?? '').trim().toLowerCase() } }
            : { email: (args[0] ?? '').trim().toLowerCase() };
        const users = await prisma.user.findMany({ where, orderBy: { createdAt: 'asc' } });
        if (users.length === 0) throw new Error('No matching user.');
        console.log('\n  New passwords (every session of these users was signed out)');
        for (const user of users) await setPassword(user.id, user.email);
        break;
      }
      default:
        console.log('Usage: users list | create <email> [name] | set-password <email> | set-password --all-except <email>');
        process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`\n  ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
