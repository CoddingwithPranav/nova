/**
 * One-time fresh start: deletes every Antigravity account and wipes every
 * gateway Firefox session (Flow/Gemini/ChatGPT/Qwen/Facebook), so they can
 * all be signed in again from scratch.
 *
 *     pnpm ai-accounts:reset                      # dry run — prints the plan, changes nothing
 *     pnpm ai-accounts:reset --confirm --i-have-a-backup
 *
 * This is destructive and irreversible for the deleted sessions and runs
 * against a *live* lab (point `--api-url` at the real one, nova by default
 * being `.env`'s `API_URL` or the flag). It is meant to be run by a person,
 * interactively, never from CI or a schedule.
 *
 * Needs a `hl_…` API key (Settings → nothing yet mints one from the UI as of
 * writing — `POST /api-keys` while signed in, or ask an operator for one),
 * as `--api-key` or `HOMELAB_API_KEY_FOR_SCRIPTS`. The gateway is reached
 * through the lab's own `/gateway/:credentialId/accounts` proxy, not
 * directly, so no second credential is needed.
 *
 * Sequence, matching docs/server-operations.md's backup and the credential
 * model's own rules (CLAUDE.md, "removing an Antigravity account takes its
 * conversations" / "deleting a credential never refuses on usage"):
 *   1. Pause every enabled schedule on a workflow that uses an Antigravity
 *      account about to be deleted — the API's own delete never does this.
 *   2. Delete every Antigravity account (`DELETE /antigravity/accounts/:id`),
 *      which already cleans up its conversations.
 *   3. Wipe every gateway Firefox profile (`DELETE
 *      /gateway/:credentialId/accounts/:accountId`) for every `api-wrapper`
 *      credential found — never the credential row itself, only what is
 *      imported into the gateway it points at.
 *
 * `--confirm` is required to mutate anything; `--i-have-a-backup` is a second,
 * separate flag that must also be passed, because nothing here can verify a
 * backup was actually taken (`./scripts/deploy.sh backup` on the server,
 * before running this with `--confirm`). Even with both, a typed prompt asks
 * once more before the first delete.
 */
import { createInterface } from 'node:readline/promises';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const has = (name: string): boolean => args.includes(name);

const API_URL = (flag('--api-url') ?? process.env['API_URL'] ?? 'http://localhost:3001').replace(/\/+$/, '');
const API_KEY = flag('--api-key') ?? process.env['HOMELAB_API_KEY_FOR_SCRIPTS'];
const CONFIRM = has('--confirm');
const HAVE_BACKUP = has('--i-have-a-backup');

interface CredentialDto {
  id: string;
  name: string;
  type: string;
}

interface AntigravityAccountDto {
  id: string;
  email: string | null;
  label: string | null;
}

interface WorkflowDto {
  id: string;
  name: string;
}

interface ScheduleDto {
  id: string;
  enabled: boolean;
  name: string;
}

interface GatewayRoster {
  imported: Array<{ id: string; email?: string | null; label?: string | null }>;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status}: ${body.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function main(): Promise<void> {
  if (!API_KEY) {
    console.error(
      '\n  Needs an API key. Mint one with the dashboard signed in (`POST /api-keys {"name": "..."}`),\n' +
        '  then pass it as --api-key hl_... or HOMELAB_API_KEY_FOR_SCRIPTS=hl_...\n',
    );
    process.exitCode = 1;
    return;
  }

  console.log(`\n  Reset against ${API_URL}${CONFIRM ? '' : ' (dry run)'}\n`);

  // ─── 1. Find every Antigravity account and what depends on it ────────────
  const antigravity = await api<{ data: AntigravityAccountDto[] }>('/antigravity/accounts');
  const workflows = await api<WorkflowDto[]>('/workflows');
  const workflowByName = new Map(workflows.map((workflow) => [workflow.name, workflow]));

  const toPause: Array<{ workflow: WorkflowDto; schedule: ScheduleDto }> = [];
  for (const account of antigravity.data) {
    const usages = await api<{ workflows: string[] }>(`/credentials/${account.id}/usages`);
    for (const workflowName of usages.workflows) {
      const workflow = workflowByName.get(workflowName);
      if (!workflow) continue;
      const schedules = await api<ScheduleDto[]>(`/workflows/${workflow.id}/schedules`);
      for (const schedule of schedules) {
        if (schedule.enabled) toPause.push({ workflow, schedule });
      }
    }
  }

  // ─── 2. Find every gateway and its imported Firefox profiles ─────────────
  const gatewayCredentials = await api<CredentialDto[]>('/credentials?type=api-wrapper');
  const gatewayProfiles: Array<{ credential: CredentialDto; profile: GatewayRoster['imported'][number] }> = [];
  for (const credential of gatewayCredentials) {
    const roster = await api<GatewayRoster>(`/gateway/${credential.id}/accounts`);
    for (const profile of roster.imported) gatewayProfiles.push({ credential, profile });
  }

  // ─── The plan ──────────────────────────────────────────────────────────
  console.log(`  Antigravity accounts to delete: ${antigravity.data.length}`);
  for (const account of antigravity.data) console.log(`    - ${account.id}  ${account.email ?? account.label ?? ''}`);

  console.log(`\n  Schedules to pause first (depend on an account above): ${toPause.length}`);
  for (const { workflow, schedule } of toPause) console.log(`    - "${schedule.name}" on workflow "${workflow.name}"`);

  console.log(`\n  Gateway credentials found: ${gatewayCredentials.length}`);
  console.log(`  Firefox profiles to wipe: ${gatewayProfiles.length}`);
  for (const { credential, profile } of gatewayProfiles) {
    console.log(`    - ${profile.id}  ${profile.email ?? profile.label ?? ''}  (via credential "${credential.name}")`);
  }

  if (!CONFIRM) {
    console.log('\n  Dry run only — nothing was changed. Pass --confirm --i-have-a-backup to proceed.\n');
    return;
  }

  if (!HAVE_BACKUP) {
    console.error(
      '\n  Refusing to proceed without --i-have-a-backup.\n' +
        '  Take one first — on the server: ./scripts/deploy.sh backup\n' +
        '  (it includes the gateway-data volume, i.e. every session about to be wiped)\n' +
        '  then run this again with --confirm --i-have-a-backup.\n',
    );
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const typed = await rl.question(
    `\n  This deletes ${antigravity.data.length} Antigravity account(s) and ${gatewayProfiles.length} gateway session(s), irreversibly.\n` +
      '  Type DELETE EVERYTHING to proceed: ',
  );
  rl.close();
  if (typed.trim() !== 'DELETE EVERYTHING') {
    console.log('\n  Not confirmed — nothing was changed.\n');
    return;
  }

  // ─── 3. Pause dependent schedules ──────────────────────────────────────
  let pausedCount = 0;
  for (const { schedule } of toPause) {
    try {
      await api(`/schedules/${schedule.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
      pausedCount += 1;
    } catch (error) {
      console.error(`  ! Could not pause schedule ${schedule.id}: ${String(error)}`);
    }
  }

  // ─── 4. Delete every Antigravity account ───────────────────────────────
  let deletedAccounts = 0;
  for (const account of antigravity.data) {
    try {
      await api(`/antigravity/accounts/${account.id}`, { method: 'DELETE' });
      deletedAccounts += 1;
    } catch (error) {
      console.error(`  ! Could not delete Antigravity account ${account.id}: ${String(error)}`);
    }
  }

  // ─── 5. Wipe every gateway Firefox profile ─────────────────────────────
  let wipedProfiles = 0;
  const skippedProfiles: Array<{ id: string; reason: string }> = [];
  for (const { credential, profile } of gatewayProfiles) {
    try {
      await api(`/gateway/${credential.id}/accounts/${profile.id}`, { method: 'DELETE' });
      wipedProfiles += 1;
    } catch (error) {
      // A 409 (a live display session on that profile) or a 404 are both
      // "skip and report", not a reason to stop wiping the rest; a 503
      // means the gateway has no profile root configured at all, which is
      // worth seeing but still shouldn't block the other gateways.
      skippedProfiles.push({ id: profile.id, reason: String(error) });
    }
  }

  console.log('\n  Done.');
  console.log(`    Schedules paused: ${pausedCount}/${toPause.length}`);
  console.log(`    Antigravity accounts deleted: ${deletedAccounts}/${antigravity.data.length}`);
  console.log(`    Gateway profiles wiped: ${wipedProfiles}/${gatewayProfiles.length}`);
  if (skippedProfiles.length > 0) {
    console.log(`    Gateway profiles skipped (close any open session and re-run for these):`);
    for (const { id, reason } of skippedProfiles) console.log(`      - ${id}: ${reason}`);
  }
  console.log('');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
