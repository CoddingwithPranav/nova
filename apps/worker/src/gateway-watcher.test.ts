import { describe, expect, it, vi } from 'vitest';
import type { GatewayHealth } from '@homelab/gateway-providers';
import { createGatewayWatcher, wrapperOf } from './gateway-watcher.js';

const NOW = new Date('2026-09-14T12:00:00Z');
const LATER = new Date('2026-09-14T12:10:00Z');

interface Parked {
  id: string;
  toolId: string;
  input: Record<string, unknown>;
  errorCode: string;
  outageSince: Date;
  scheduledFor: Date | null;
}

function fakePrisma(parked: Parked[]) {
  const updates: unknown[] = [];
  return {
    updates,
    client: {
      job: {
        findMany: vi.fn(async () => parked),
        updateMany: vi.fn(async (args: { where: { id: { in: string[] } } }) => {
          updates.push(args);
          return { count: args.where.id.in.length };
        }),
      },
      jobEvent: { createMany: vi.fn(async () => ({ count: 0 })) },
    },
  };
}

const vault = {
  list: vi.fn(async () => [{ id: 'gw1', name: 'Desktop gateway' }]),
  resolve: vi.fn(async () => ({ baseUrl: 'https://gw.example', apiKey: 'k' })),
};

function health(overrides: { flowSignedOut?: boolean } = {}): GatewayHealth {
  const provider = (name: string, signedOut = false) => ({
    wrapper: name,
    name,
    ready: !signedOut,
    signedOut,
    detail: signedOut ? 'every account signed out' : null,
    accounts: [],
    usable: signedOut ? 0 : 2,
    known: true,
  });
  return {
    up: true,
    status: 'ok',
    providers: {
      gemini: provider('Gemini'),
      flow: provider('Flow', overrides.flowSignedOut),
      qwen: provider('Qwen'),
      chatgpt: provider('ChatGPT'),
    },
    flowCredits: null,
    flowCreditsComplete: true,
    services: [],
    checkedAt: NOW.toISOString(),
  } as unknown as GatewayHealth;
}

const flowJob = (id: string, errorCode = 'UPSTREAM_DOWN'): Parked => ({
  id,
  toolId: 'apiwrapper.flow.image-to-video',
  input: { credentialId: 'gw1', prompt: 'p' },
  errorCode,
  outageSince: new Date('2026-09-14T11:40:00Z'),
  scheduledFor: LATER,
});

describe('gateway watcher', () => {
  it('reads nothing while nothing is parked', async () => {
    const prisma = fakePrisma([]);
    const readHealth = vi.fn(async () => health());
    const watcher = createGatewayWatcher({ prisma: prisma.client as never, vault: vault as never, http: {} as never, readHealth });
    expect(await watcher.tick(NOW)).toBe(0);
    expect(readHealth).not.toHaveBeenCalled();
  });

  it('releases parked jobs the moment the gateway answers, and says so once', async () => {
    const prisma = fakePrisma([flowJob('a'), flowJob('b')]);
    const notifier = { outageEnded: vi.fn(async () => undefined), providerSignedOut: vi.fn(async () => undefined) };
    const watcher = createGatewayWatcher({
      prisma: prisma.client as never,
      vault: vault as never,
      http: {} as never,
      notifier: notifier as never,
      readHealth: async () => health(),
    });
    expect(await watcher.tick(NOW)).toBe(2);
    expect(prisma.updates[0]).toMatchObject({
      where: { id: { in: ['a', 'b'] }, status: 'QUEUED' },
      data: { scheduledFor: NOW },
    });
    expect(notifier.outageEnded).toHaveBeenCalledWith(
      expect.objectContaining({ resumed: 2, since: new Date('2026-09-14T11:40:00Z'), gateways: ['Desktop gateway'] }),
    );
  });

  it('leaves them parked while the gateway is still down', async () => {
    const prisma = fakePrisma([flowJob('a')]);
    const watcher = createGatewayWatcher({
      prisma: prisma.client as never,
      vault: vault as never,
      http: {} as never,
      readHealth: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    expect(await watcher.tick(NOW)).toBe(0);
    expect(prisma.updates).toHaveLength(0);
  });

  it('keeps a Flow job parked while Flow itself is signed out, and raises that', async () => {
    const prisma = fakePrisma([flowJob('a', 'SIGNED_OUT')]);
    const notifier = { outageEnded: vi.fn(async () => undefined), providerSignedOut: vi.fn(async () => undefined) };
    const watcher = createGatewayWatcher({
      prisma: prisma.client as never,
      vault: vault as never,
      http: {} as never,
      notifier: notifier as never,
      readHealth: async () => health({ flowSignedOut: true }),
    });
    expect(await watcher.tick(NOW)).toBe(0);
    expect(notifier.providerSignedOut).toHaveBeenCalledWith('Flow', 'every account signed out');
  });

  it('does not re-release a job already due', async () => {
    const prisma = fakePrisma([{ ...flowJob('a'), scheduledFor: NOW }]);
    const watcher = createGatewayWatcher({ prisma: prisma.client as never, vault: vault as never, http: {} as never, readHealth: async () => health() });
    expect(await watcher.tick(NOW)).toBe(0);
  });

  it('names the provider a gateway tool is waiting on', () => {
    expect(wrapperOf('apiwrapper.flow.image-to-video')).toBe('flow');
    expect(wrapperOf('apiwrapper.health')).toBeNull();
    expect(wrapperOf('idea.generate')).toBeNull();
  });
});
