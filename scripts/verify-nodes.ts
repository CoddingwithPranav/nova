/**
 * Exercises every configured credential against the real provider.
 *
 *     pnpm verify:nodes            # every configured credential
 *     pnpm verify:nodes groq cloudflare   # only these types
 *
 * Not a health check: it opens each credential from the vault and makes a real
 * authenticated request, because a key existing is not evidence that it works,
 * and an endpoint answering is not evidence that the model a node names is one
 * the account may actually use.
 *
 * For AI providers it also lists the account's models and compares them with
 * the ids this repo seeds, which is how a seed that has gone stale becomes
 * visible before a workflow fails on it at three in the morning.
 *
 * Read-only. Nothing here writes to a provider, and the requests chosen are
 * the cheapest each one offers.
 */
import { CredentialVault, loadKeyring } from '@homelab/credentials';
import { createPrismaClient } from '@homelab/db';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { AI_PROVIDERS, discoverModels } from '@homelab/ai-providers';
import { SEARCH_PROVIDERS } from '@homelab/search-providers';

interface Row {
  type: string;
  name: string;
  detail: string;
  ok: boolean;
  note: string;
}

// `{ policy }`, not the policy itself: the constructor takes an options object,
// so passing the policy positionally left every probe on the default policy —
// which refuses private addresses. Nothing noticed until a gateway on loopback.
const http = new GuardedHttpClient({ policy: loadSsrfPolicy(process.env) });

async function main(): Promise<void> {
  const only = process.argv.slice(2);
  const keyring = loadKeyring();
  const prisma = createPrismaClient();
  await prisma.$connect();

  const rows: Row[] = [];

  try {
    const vault = new CredentialVault(prisma, keyring);
    const stored = await prisma.credential.findMany({
      select: { id: true, type: true, name: true },
      orderBy: { type: 'asc' },
    });

    const subjects = only.length ? stored.filter((c) => only.includes(c.type)) : stored;

    console.log(`\n  Verifying ${subjects.length} credential(s)\n`);

    for (const credential of subjects) {
      process.stdout.write(`  ${credential.type.padEnd(12)} ${credential.name} … `);
      let row: Row;
      try {
        // Resolved through the vault, exactly as the worker does — so a
        // credential that cannot be opened fails here the same way it would
        // fail a node.
        const secrets = await vault.resolve(credential.id, credential.type);
        row = await probe(credential.type, credential.name, secrets);
      } catch (error) {
        row = {
          type: credential.type,
          name: credential.name,
          detail: '',
          ok: false,
          note: error instanceof Error ? error.message : String(error),
        };
      }
      rows.push(row);
      console.log(row.ok ? `ok  ${row.detail}` : `FAILED  ${row.note}`);
    }
  } finally {
    await prisma.$disconnect();
  }

  report(rows);
  // Non-zero when anything failed, so this is usable from CI or a pre-flight.
  process.exitCode = rows.some((row) => !row.ok) ? 1 : 0;
}

async function probe(
  type: string,
  name: string,
  secrets: Readonly<Record<string, string>>,
): Promise<Row> {
  const base = { type, name };

  const aiProvider = AI_PROVIDERS.find((provider) => provider.id === type);
  if (aiProvider) {
    // A provider with no `listModels` has nothing to discover, and its seed is
    // the whole truth by design — Cloudflare Workers AI publishes no model
    // index. Reporting that as a failure would be reporting the design.
    if (!aiProvider.listModels) {
      return {
        ...base,
        ok: true,
        detail: `${aiProvider.models.length} seeded (no index)`,
        note: '',
      };
    }

    const discovered = await discoverModels(aiProvider, { http, credentials: secrets });
    if (discovered.source === 'seed') {
      return {
        ...base,
        ok: false,
        detail: '',
        note: discovered.error ?? 'Model discovery returned nothing; seed list used',
      };
    }

    const live = new Set(discovered.models.map((model) => model.id));
    // The check that matters: does every id this repo ships still exist on the
    // account? A stale seed is exactly what produces "the model does not exist
    // or you do not have access to it" at run time.
    const stale = aiProvider.models.map((m) => m.id).filter((id) => !live.has(id));

    return {
      ...base,
      ok: stale.length === 0,
      detail: `${live.size} models`,
      note: stale.length ? `seeded but unavailable: ${stale.join(', ')}` : '',
    };
  }

  const searchProvider = SEARCH_PROVIDERS.find((provider) => provider.id === type);
  if (searchProvider) {
    const response = await searchProvider.search(
      { query: 'homelab', count: 1, safeSearch: 'moderate' },
      { http, credentials: secrets },
    );
    return { ...base, ok: true, detail: `${response.results.length} result(s)`, note: '' };
  }

  return probeOther(base, secrets);
}

async function probeOther(
  base: { type: string; name: string },
  secrets: Readonly<Record<string, string>>,
): Promise<Row> {
  const ok = (detail: string): Row => ({ ...base, ok: true, detail, note: '' });
  const bad = (note: string): Row => ({ ...base, ok: false, detail: '', note });

  switch (base.type) {
    case 'kaggle': {
      // The cheapest authenticated call Kaggle offers. It spends no GPU quota,
      // which a notebook push would.
      // `user=`, not `mine=true`: the REST API rejects `mine` outright with
      // {"code":400,"message":"Invalid field 'mine'"}, even though the CLI
      // exposes a --mine flag. Filtering by the account's own handle is the
      // equivalent, and it also proves the username half of the pair is right.
      const response = await http.request(
        `https://www.kaggle.com/api/v1/kernels/list?user=${encodeURIComponent(
          secrets['username'] ?? '',
        )}&pageSize=1`,
        {
          headers: {
            accept: 'application/json',
            authorization: `Basic ${Buffer.from(
              `${secrets['username'] ?? ''}:${secrets['key'] ?? ''}`,
            ).toString('base64')}`,
          },
          timeoutMs: 30_000,
        },
      );
      if (response.status === 200) return ok(`authenticated as ${secrets['username'] ?? '?'}`);
      if (response.status === 401) return bad('401 — username or key rejected');
      return bad(`${response.status} from kernels/list`);
    }

    case 'api-wrapper': {
      // The gateway's own authenticated model list: static, spends no provider
      // quota, and behind the same `x-api-key` the generation routes are.
      // `/health` is unauthenticated, so a wrong key would sail through it.
      const baseUrl = (secrets['baseUrl'] ?? '').replace(/\/+$/, '');
      if (!baseUrl) return bad('no base URL configured');

      const key = secrets['apiKey'] ?? '';
      const response = await http.request(`${baseUrl}/gemini/v1/models`, {
        headers: { accept: 'application/json', ...(key ? { 'x-api-key': key } : {}) },
        timeoutMs: 30_000,
      });
      if (response.status === 200) return ok(`gateway reachable at ${baseUrl}`);
      if (response.status === 401 || response.status === 403) return bad('401 — API key rejected');
      // Auth runs before the route, so a 503 means the key was accepted and a
      // provider's browser session is down. Not this credential's fault.
      if (response.status === 503) return ok('reachable; a provider session is degraded');
      return bad(`${response.status} from the gateway`);
    }

    case 'pexels': {
      const response = await http.request('https://api.pexels.com/v1/search?query=sky&per_page=1', {
        // Pexels sends the key bare, with no `Bearer` prefix.
        headers: { authorization: secrets['apiKey'] ?? '' },
        timeoutMs: 30_000,
      });
      return response.status === 200 ? ok('search returned') : bad(`${response.status}`);
    }

    case 'unsplash': {
      const response = await http.request(
        'https://api.unsplash.com/search/photos?query=sky&per_page=1',
        // `accessKey`, matching the credential spec — and `Client-ID`, not
        // `Bearer`, which is Unsplash's own convention.
        {
          headers: { authorization: `Client-ID ${secrets['accessKey'] ?? ''}` },
          timeoutMs: 30_000,
        },
      );
      if (response.status === 200) return ok('search returned');
      // Unsplash answers 403 for both a bad key and a spent rate limit; only
      // the remaining header separates them.
      if (response.status === 403) {
        const remaining = response.headers['x-ratelimit-remaining'];
        return bad(remaining === '0' ? 'rate limit spent for the hour' : '403 — key rejected');
      }
      return bad(`${response.status}`);
    }

    case 'jina': {
      const response = await http.request('https://r.jina.ai/https://example.com', {
        headers: { authorization: `Bearer ${secrets['apiKey'] ?? ''}` },
        timeoutMs: 45_000,
      });
      return response.status === 200 ? ok('reader returned') : bad(`${response.status}`);
    }

    case 'maileroo': {
      // Deliberately invalid: it authenticates without delivering anything.
      const response = await http.request('https://smtp.maileroo.com/api/v2/emails', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-API-Key': secrets['apiKey'] ?? '',
        },
        body: JSON.stringify({}),
        timeoutMs: 30_000,
      });
      return response.status === 401 || response.status === 403
        ? bad(`${response.status} — key rejected`)
        : ok(`key accepted (${response.status} on an empty payload)`);
    }

    case 'smtp':
      // A real check means opening a socket and speaking SMTP, which the
      // credential's own Test button does through nodemailer. Not repeated
      // here rather than half-done.
      return { ...base, ok: true, detail: 'not probed — use Test in Settings', note: '' };

    default:
      return { ...base, ok: true, detail: 'no probe defined', note: '' };
  }
}

function report(rows: Row[]): void {
  console.log(`\n  ${'TYPE'.padEnd(12)} ${'CREDENTIAL'.padEnd(18)} ${'RESULT'.padEnd(8)} DETAIL`);
  console.log(`  ${'-'.repeat(74)}`);
  for (const row of rows) {
    console.log(
      `  ${row.type.padEnd(12)} ${row.name.slice(0, 17).padEnd(18)} ` +
        `${(row.ok ? 'PASS' : 'FAIL').padEnd(8)} ${row.ok ? row.detail : row.note}`,
    );
  }
  const failed = rows.filter((row) => !row.ok).length;
  console.log(`\n  ${rows.length - failed} passed, ${failed} failed\n`);
}

await main();
