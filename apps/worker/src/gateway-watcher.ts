import type { PrismaClient } from '@homelab/db';
import type { CredentialVault } from '@homelab/credentials';
import { resolveToolManifest, type HttpClient } from '@homelab/tool-sdk';
import { toolRegistry } from '@homelab/tool-registry';
import { gatewayHealth, WRAPPERS, type GatewayHealth, type WrapperPrefix } from '@homelab/gateway-providers';
import { createLogger } from './logger.js';
import type { FailureNotifier } from './failure-notifier.js';

/**
 * Releasing work parked on an AI gateway outage, the moment the gateway is back.
 *
 * A job that fails because the gateway is unreachable, or every account on a
 * provider is signed out, is parked in QUEUED with `outageSince` set and a
 * backoff that grows to fifteen minutes (ADR 0028). Left to that backoff alone,
 * a gateway back after twenty minutes would sit idle for up to fifteen more.
 * So once a minute, under the scheduler's leader lock and only while something
 * is parked, this reads each gateway's `/health` and pulls every parked job
 * it can now serve back to `scheduledFor = now` — admission takes it from there
 * on the next tick, through the same budget as anything else.
 *
 * Only `/health` and the rosters `gatewayHealth` reads — never a per-provider
 * health route, which does real work in a browser (§A8). And nothing is read
 * at all while nothing is parked.
 */
export interface GatewayWatcher {
  /** One pass. Returns how many parked jobs were released. */
  tick(now?: Date): Promise<number>;
}

export interface GatewayWatcherDeps {
  prisma: PrismaClient;
  vault: CredentialVault | null;
  http: HttpClient;
  notifier?: FailureNotifier | undefined;
  /** Tests replace the health read. */
  readHealth?: (gateway: { baseUrl: string; apiKey: string }) => Promise<GatewayHealth>;
}

const ANY_GATEWAY = '*';

export function createGatewayWatcher(deps: GatewayWatcherDeps): GatewayWatcher {
  const logger = createLogger('gateway-watcher');
  const enabled = process.env['GATEWAY_WATCH_ENABLED'] !== 'false';

  const read =
    deps.readHealth ??
    ((gateway: { baseUrl: string; apiKey: string }) =>
      gatewayHealth({ http: deps.http, signal: AbortSignal.timeout(60_000), logger }, gateway));

  return {
    async tick(now = new Date()) {
      if (!enabled || !deps.vault) return 0;

      const parked = await deps.prisma.job.findMany({
        where: { status: 'QUEUED', outageSince: { not: null } },
        select: { id: true, toolId: true, input: true, errorCode: true, outageSince: true, scheduledFor: true },
      });
      if (parked.length === 0) return 0;

      const gateways = await deps.vault.list('api-wrapper');
      if (gateways.length === 0) return 0;
      const gatewayIds = new Set(gateways.map((gateway) => gateway.id));

      // Which gateway each parked job waits on: the one its input names, or —
      // for a pooled node that names none — whichever gateway answers. A job
      // that is not a gateway job at all is left to its own backoff.
      const waitingOn = new Map<string, string>();
      for (const job of parked) {
        const credentialId = credentialIdOf(job.input);
        if (credentialId && gatewayIds.has(credentialId)) waitingOn.set(job.id, credentialId);
        else if (isGatewayTool(job.toolId)) waitingOn.set(job.id, ANY_GATEWAY);
      }
      if (waitingOn.size === 0) return 0;

      const wanted = new Set(waitingOn.values());
      const toRead = gateways.filter((gateway) => wanted.has(ANY_GATEWAY) || wanted.has(gateway.id));
      const health = new Map<string, GatewayHealth | null>();
      for (const gateway of toRead) {
        try {
          const secrets = await deps.vault.resolve(gateway.id, 'api-wrapper');
          const baseUrl = (secrets['baseUrl'] ?? '').trim().replace(/\/+$/, '');
          if (!baseUrl) continue;
          health.set(gateway.id, await read({ baseUrl, apiKey: (secrets['apiKey'] ?? '').trim() }));
        } catch (error) {
          health.set(gateway.id, null);
          logger.info('Gateway still unavailable', {
            gateway: gateway.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const release: string[] = [];
      const signedOut = new Map<string, string | null>();
      for (const job of parked) {
        const target = waitingOn.get(job.id);
        if (!target) continue;
        const candidates = target === ANY_GATEWAY ? [...health.values()] : [health.get(target) ?? null];
        const wrapper = wrapperOf(job.toolId);
        const serves = candidates.some((state) => {
          if (!state?.up) return false;
          if (!wrapper) return true;
          const provider = state.providers[wrapper];
          if (provider.signedOut) signedOut.set(provider.name, provider.detail);
          // An unknown provider on an answering gateway is worth one more
          // try: the job's own attempt will say whether it is really down.
          return !provider.signedOut && (provider.ready || provider.usable > 0 || !provider.known);
        });
        if (serves && (job.scheduledFor === null || job.scheduledFor > now)) release.push(job.id);
      }

      for (const [provider, detail] of signedOut) {
        void deps.notifier?.providerSignedOut(provider, detail);
      }

      if (release.length === 0) return 0;
      const released = await deps.prisma.job.updateMany({
        where: { id: { in: release }, status: 'QUEUED' },
        data: { scheduledFor: now, blockedReason: 'The AI gateway is answering again — resuming' },
      });
      await deps.prisma.jobEvent.createMany({
        data: release.map((jobId) => ({ jobId, level: 'INFO', message: 'The AI gateway is answering again — resuming' })),
      });

      const since = parked
        .filter((job) => release.includes(job.id))
        .reduce<Date | null>((earliest, job) => (job.outageSince && (!earliest || job.outageSince < earliest) ? job.outageSince : earliest), null);
      const names = gateways.filter((gateway) => health.get(gateway.id)?.up).map((gateway) => gateway.name);
      logger.info('Released jobs parked on a gateway outage', { released: released.count, since });
      void deps.notifier?.outageEnded({ resumed: released.count, since, gateways: names });
      return released.count;
    },
  };
}

function credentialIdOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const value = (input as Record<string, unknown>)['credentialId'];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Whether a tool draws on the gateway's pool — the gateway's own nodes, and the idea node built on it. */
function isGatewayTool(toolId: string): boolean {
  const tool = toolRegistry.get(toolId);
  return tool ? resolveToolManifest(tool).resources.pool === 'api-wrapper' : false;
}

/** `apiwrapper.flow.image-to-video` → `flow`; null when the tool id names no provider. */
export function wrapperOf(toolId: string): WrapperPrefix | null {
  const [family, provider] = toolId.split('.');
  if (family !== 'apiwrapper' || !provider) return null;
  return (WRAPPERS as readonly string[]).includes(provider) ? (provider as WrapperPrefix) : null;
}
