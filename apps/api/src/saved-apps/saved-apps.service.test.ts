import { describe, expect, it, vi } from 'vitest';
import { FIX_TOOL, SavedAppsService } from './saved-apps.service.js';

type AppRow = {
  id: string;
  artifactId: string;
  name: string;
  createdAt: Date;
  lastOpenedAt: Date | null;
  openCount: number;
  fixJobId: string | null;
  fixError: string | null;
  previousArtifactId: string | null;
};

/** The service over an in-memory `saved_app`, `artifact` and `job`. */
function build(options: { artifacts?: Record<string, { status: string; mimeType: string; filename: string; metadata: Record<string, unknown> | null }>; jobs?: Record<string, { status: string; error: string | null; artifacts: { id: string; status: string; mimeType: string; metadata: Record<string, unknown> }[] }> } = {}) {
  const apps = new Map<string, AppRow>();
  const artifacts = options.artifacts ?? {};
  const jobs = options.jobs ?? {};
  const withBytes = (row: AppRow) => ({ ...row, artifact: { bytes: 1234n } });
  const matches = (row: AppRow, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
  const prisma = {
    client: {
      artifact: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (artifacts[where.id] ? { id: where.id, ...artifacts[where.id] } : null)),
      },
      job: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => jobs[where.id] ?? null),
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => jobs[id]).map((id) => ({ id, ...jobs[id]! }))),
      },
      savedApp: {
        findMany: vi.fn(async ({ where }: { where?: { fixJobId?: unknown } } = {}) =>
          [...apps.values()].filter((row) => (where?.fixJobId ? row.fixJobId !== null : true)).map(withBytes),
        ),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => apps.get(where.id) ?? null),
        upsert: vi.fn(async ({ where, create, update }: { where: { artifactId: string }; create: { artifactId: string; name: string }; update: { name?: string } }) => {
          const found = [...apps.values()].find((row) => row.artifactId === where.artifactId);
          if (found) {
            Object.assign(found, update);
            return withBytes(found);
          }
          const row: AppRow = { id: `app-${apps.size + 1}`, ...create, createdAt: new Date('2026-09-29T00:00:00Z'), lastOpenedAt: null, openCount: 0, fixJobId: null, fixError: null, previousArtifactId: null };
          apps.set(row.id, row);
          return withBytes(row);
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<AppRow> }) => {
          const row = apps.get(where.id)!;
          Object.assign(row, data);
          return withBytes(row);
        }),
        updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<AppRow> }) => {
          let count = 0;
          for (const row of apps.values()) {
            if (!matches(row, where)) continue;
            Object.assign(row, data);
            count += 1;
          }
          return { count };
        }),
      },
    },
  };
  const kept: string[] = [];
  const artifactsService = { keep: vi.fn(async (ids: string[]) => void kept.push(...ids)) };
  const created: unknown[] = [];
  const jobsService = { create: vi.fn(async (input: unknown) => (created.push(input), { id: 'job-fix' })) };
  const service = new SavedAppsService(prisma as never, artifactsService as never, jobsService as never);
  return { service, apps, kept, created, jobs };
}

const miniApp = { status: 'READY', mimeType: 'text/html; charset=utf-8', filename: 'budget.html', metadata: { role: 'mini-app', product: 'Budget planner' } };

describe('saving an app', () => {
  it('names it after the product, keeps its file, and saving again changes nothing', async () => {
    const { service, apps, kept } = build({ artifacts: { a1: miniApp } });
    const saved = await service.save('a1', undefined, 'me');
    expect(saved).toMatchObject({ artifactId: 'a1', name: 'Budget planner', bytes: 1234 });
    expect(kept).toEqual(['a1']);
    await service.save('a1', undefined, 'me');
    expect(apps.size).toBe(1);
  });

  it('refuses a file Build Mini App did not make', async () => {
    const { service } = build({ artifacts: { cover: { ...miniApp, metadata: { role: 'cover' } }, pdf: { ...miniApp, mimeType: 'application/pdf' } } });
    await expect(service.save('cover', undefined, 'me')).rejects.toThrow(/Build Mini App/);
    await expect(service.save('pdf', undefined, 'me')).rejects.toThrow(/Build Mini App/);
    await expect(service.save('nope', undefined, 'me')).rejects.toThrow(/No file/);
  });
});

describe('fixing a bug', () => {
  it('queues the fix tool on the app and switches to its result once it completes', async () => {
    const { service, created, jobs, kept } = build({ artifacts: { a1: miniApp } });
    const saved = await service.save('a1', undefined, 'me');
    const fixing = await service.fix(saved.id, 'Reset does nothing', 'user-1');
    expect(created).toEqual([{ toolId: FIX_TOOL, input: { app: 'a1', problem: 'Reset does nothing' }, priority: 3 }]);
    expect(fixing.fixJobId).toBe('job-fix');

    jobs['job-fix'] = { status: 'RUNNING', error: null, artifacts: [] };
    expect((await service.list())[0]).toMatchObject({ artifactId: 'a1', fixJobId: 'job-fix' });

    jobs['job-fix'] = { status: 'COMPLETED', error: null, artifacts: [{ id: 'a2', status: 'READY', mimeType: 'text/html', metadata: { role: 'mini-app' } }] };
    expect((await service.list())[0]).toMatchObject({ artifactId: 'a2', previousArtifactId: 'a1', fixJobId: null, fixError: null });
    expect(kept).toContain('a2');
  });

  it('leaves the reason on the app when the fix fails, and keeps the old version', async () => {
    const { service, jobs } = build({ artifacts: { a1: miniApp } });
    const saved = await service.save('a1', undefined, 'me');
    await service.fix(saved.id, 'broken', undefined);
    jobs['job-fix'] = { status: 'FAILED', error: 'The model did not answer with a working HTML app.', artifacts: [] };
    expect((await service.list())[0]).toMatchObject({ artifactId: 'a1', fixJobId: null, fixError: 'The model did not answer with a working HTML app.' });
  });

  it('refuses a second fix while one is being made', async () => {
    const { service, jobs } = build({ artifacts: { a1: miniApp } });
    const saved = await service.save('a1', undefined, 'me');
    await service.fix(saved.id, 'one', undefined);
    jobs['job-fix'] = { status: 'QUEUED', error: null, artifacts: [] };
    await expect(service.fix(saved.id, 'two', undefined)).rejects.toThrow(/already being made/);
  });

  it('undo puts the earlier version back, and undo again returns to the fix', async () => {
    const { service, apps } = build({ artifacts: { a1: miniApp, a2: miniApp } });
    const saved = await service.save('a1', undefined, 'me');
    Object.assign(apps.get(saved.id)!, { artifactId: 'a2', previousArtifactId: 'a1' });
    expect(await service.undo(saved.id)).toMatchObject({ artifactId: 'a1', previousArtifactId: 'a2' });
    expect(await service.undo(saved.id)).toMatchObject({ artifactId: 'a2', previousArtifactId: 'a1' });
  });
});
