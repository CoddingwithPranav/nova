/**
 * Records every post a completed publisher reported, and every stats reading,
 * that is not in `published_post` yet.
 *
 *     pnpm social:backfill
 *     docker compose exec worker node apps/worker/dist/social-backfill.js
 *
 * For videos published before posts were recorded at all, and for any the
 * worker failed to record at the time (it logs a warning on the job and
 * carries on, because failing a publish that already went out would retry it).
 * Reads `Job.output` — the same thing the worker reads — so the rows are the
 * ones it would have written. Idempotent: an existing post is left as it is.
 */
import { createPrismaClient } from '@homelab/db';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { ingestSocialOutput, readPublished } from './social-ingest.js';

const prisma = createPrismaClient();
await prisma.$connect();

const socialTools = toolRegistry
  .list()
  .map((tool) => ({ id: tool.id, social: resolveToolManifest(tool).social }))
  .filter((tool) => tool.social !== null);
const byId = new Map(socialTools.map((tool) => [tool.id, tool.social]));

const jobs = await prisma.job.findMany({
  where: { status: 'COMPLETED', toolId: { in: socialTools.map((tool) => tool.id) } },
  select: { id: true, toolId: true, input: true, output: true, nodeRun: { select: { workflowRunId: true } } },
  orderBy: { createdAt: 'asc' },
});

let recorded = 0;
let skipped = 0;
for (const job of jobs) {
  const social = byId.get(job.toolId) ?? null;
  if (!social) continue;

  let output: unknown = job.output;
  if (social.role === 'publish') {
    // A publish from before publishers reported `published` — YouTube's old
    // output had only `videoId` and `url`. Rebuilt from those, since that is
    // all there is.
    if (!readPublished(output) && social.platform === 'YOUTUBE') {
      output = legacyYouTube(job.input, job.output);
    }
    const report = readPublished(output);
    if (!report) {
      skipped += 1;
      continue;
    }
    const exists = await prisma.publishedPost.findUnique({
      where: { platform_externalId: { platform: report.platform, externalId: report.externalId } },
      select: { id: true },
    });
    if (exists) {
      skipped += 1;
      continue;
    }
  } else {
    // Stats are only ever appended by the refresher; replaying old readings
    // would stack duplicate snapshots.
    continue;
  }

  await ingestSocialOutput(prisma, social, {
    id: job.id,
    workflowRunId: job.nodeRun?.workflowRunId ?? null,
    input: job.input,
    output,
  });
  recorded += 1;
}

console.log(`Recorded ${recorded} post${recorded === 1 ? '' : 's'}; ${skipped} already known or unreadable.`);
await prisma.$disconnect();

function legacyYouTube(input: unknown, output: unknown) {
  const i = (input ?? {}) as Record<string, unknown>;
  const o = (output ?? {}) as Record<string, unknown>;
  if (typeof o['videoId'] !== 'string') return output;
  const title = String(i['title'] ?? '');
  const description = String(i['description'] ?? '');
  return {
    ...o,
    published: {
      platform: 'YOUTUBE',
      credentialId: String(i['account'] ?? ''),
      externalId: o['videoId'],
      url: typeof o['url'] === 'string' ? o['url'] : null,
      title,
      caption: description,
      kind: /#shorts?\b/i.test(`${title} ${description} ${String(i['tags'] ?? '')}`) ? 'SHORT' : 'VIDEO',
      publishedAt: typeof o['publishedAt'] === 'string' ? o['publishedAt'] : new Date().toISOString(),
    },
  };
}
