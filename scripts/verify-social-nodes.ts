/**
 * One real publish per connected platform, through the running worker.
 *
 *     pnpm verify:social <artifactId>                 # every platform with an account
 *     pnpm verify:social <artifactId> youtube tiktok  # only these
 *     pnpm verify:social --stats                      # a `recent` stats read per account instead
 *
 * Proves the lab's side of each seam — the credential vault's renewal, the
 * account picker's value, the upload, the checkpoint, the ingestion into
 * `published_post` — by doing what `POST /jobs` does: a Job row per node,
 * admitted by the scheduler. The worker must be running.
 *
 * **Every publish here is real.** YouTube goes up `private`, TikTok `SELF_ONLY`,
 * Facebook as a `DRAFT` on the Page; Instagram has no private option, so its
 * Reel is live — delete it in the app afterwards. The artifact must be a
 * 9:16 MP4 of 3–60 seconds.
 */
import { createPrismaClient } from '@homelab/db';
import { PLATFORMS, SOCIAL_PLATFORMS, type SocialPlatform } from '@homelab/shared';
import { toolRegistry } from '@homelab/tool-registry';

const prisma = createPrismaClient();
const args = process.argv.slice(2);
const stats = args.includes('--stats');
const artifactId = args.find((arg) => !arg.startsWith('--') && arg.length > 12 && !SOCIAL_PLATFORMS.some((p) => p.toLowerCase() === arg.toLowerCase()));
const only = args.filter((arg) => SOCIAL_PLATFORMS.some((p) => p.toLowerCase() === arg.toLowerCase())).map((arg) => arg.toUpperCase() as SocialPlatform);
const POLL_MS = 3_000;

if (!stats && !artifactId) {
  console.error('Usage: pnpm verify:social <artifactId> [youtube instagram facebook tiktok]   or   pnpm verify:social --stats');
  process.exit(2);
}

await prisma.$connect();
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
const jobs = new Map<string, { label: string }>();

for (const platform of SOCIAL_PLATFORMS) {
  if (only.length > 0 && !only.includes(platform)) continue;
  const meta = PLATFORMS[platform];
  const accounts = await prisma.credential.findMany({
    where: { type: meta.credentialType },
    select: { id: true, name: true, metadata: true },
    orderBy: { createdAt: 'asc' },
  });
  const connected = accounts.filter((row) => (row.metadata as Record<string, string> | null)?.['connectedAt']);
  if (connected.length === 0) {
    console.log(`  ${meta.label.padEnd(10)} no connected account — skipped`);
    continue;
  }
  const account = connected[0]!;
  const label = `${meta.label} → ${(account.metadata as Record<string, string>)['accountHandle'] ?? account.name}`;

  let toolId: string;
  let input: Record<string, unknown>;
  if (stats) {
    toolId = meta.statsTool;
    input = { account: account.id, operation: 'recent', limit: 10 };
  } else {
    toolId = meta.publishTool;
    const caption = `Home lab publish test ${stamp} #test`;
    input =
      platform === 'YOUTUBE'
        ? { account: account.id, video: artifactId, title: `Publish test ${stamp} #shorts`, description: caption, tags: 'test', privacy: 'private' }
        : platform === 'INSTAGRAM'
          ? { account: account.id, video: artifactId, caption, shareToFeed: false }
          : platform === 'FACEBOOK'
            ? {
                account: account.id,
                page: firstPage(account.metadata as Record<string, string> | null),
                video: artifactId,
                description: caption,
                state: 'DRAFT',
              }
            : { account: account.id, video: artifactId, caption, privacy: 'SELF_ONLY', aiGenerated: true };
  }

  const validated = toolRegistry.validateInput(toolId, input);
  const job = await prisma.job.create({
    data: {
      toolId,
      input: validated as object,
      priority: 5,
      events: { create: { level: 'INFO', message: `Queued by verify-social-nodes: ${label}`, progress: 0 } },
    },
    select: { id: true },
  });
  jobs.set(job.id, { label });
  console.log(`  queued ${label.padEnd(44)} ${job.id}`);
}

if (jobs.size === 0) {
  console.log('Nothing to run.');
  await prisma.$disconnect();
  process.exit(0);
}

const done = new Set<string>();
const started = Date.now();
while (done.size < jobs.size) {
  const rows = await prisma.job.findMany({
    where: { id: { in: [...jobs.keys()] } },
    select: { id: true, status: true, error: true, remediation: true, output: true, blockedReason: true, progress: true, events: { orderBy: { createdAt: 'desc' }, take: 1 } },
  });
  for (const row of rows) {
    if (done.has(row.id)) continue;
    const label = jobs.get(row.id)!.label;
    if (row.status === 'COMPLETED') {
      done.add(row.id);
      const output = row.output as Record<string, unknown> | null;
      const posted = (output?.['published'] as { url?: string | null; externalId?: string } | undefined) ?? null;
      console.log(`  ✓ ${label.padEnd(44)} ${posted ? (posted.url ?? posted.externalId) : `${(output?.['count'] as number | undefined) ?? '?'} posts read`}`);
    } else if (row.status === 'FAILED' || row.status === 'CANCELLED') {
      done.add(row.id);
      console.log(`  ✗ ${label.padEnd(44)} ${row.error ?? row.status}${row.remediation ? `\n      → ${row.remediation}` : ''}`);
    } else if (row.blockedReason) {
      process.stdout.write(`  … ${label.padEnd(44)} ${row.status}: ${row.blockedReason}\r`);
    }
  }
  if (done.size < jobs.size) {
    if (Date.now() - started > 90 * 60_000) {
      console.log('Gave up waiting after 90 minutes; the jobs are still on the Jobs page.');
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const recorded = await prisma.publishedPost.count({ where: { jobId: { in: [...jobs.keys()] } } });
if (!stats) console.log(`\n${recorded} of ${jobs.size} publishes recorded for the Performance page.`);
await prisma.$disconnect();

function firstPage(metadata: Record<string, string> | null): string {
  try {
    const pages = JSON.parse(metadata?.['pages'] ?? '[]') as Array<{ id: string }>;
    return pages[0]?.id ?? '';
  } catch {
    return '';
  }
}

