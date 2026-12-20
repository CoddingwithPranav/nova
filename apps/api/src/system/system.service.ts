import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Subject, type Observable } from 'rxjs';
import si from 'systeminformation';
import type { DiskMetrics, SystemMetrics } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { readGpuMetrics } from './gpu.js';

const SAMPLE_INTERVAL_MS = 2000;
/** One row every 30s is enough for the charts; the 2s tick only feeds SSE. */
const PERSIST_EVERY_N_SAMPLES = 15;
const RETENTION_HOURS = 24;

@Injectable()
export class SystemService implements OnModuleDestroy {
  private readonly logger = new Logger(SystemService.name);
  private readonly stream = new Subject<SystemMetrics>();
  private latest: SystemMetrics | null = null;
  private sampleCount = 0;

  constructor(private readonly prisma: PrismaService) {}

  /** Cached so many dashboard clients cost one sample, not one sample each. */
  async current(): Promise<SystemMetrics> {
    return this.latest ?? (await this.sample());
  }

  asObservable(): Observable<SystemMetrics> {
    return this.stream.asObservable();
  }

  async history(hours = 6) {
    const since = new Date(Date.now() - hours * 3_600_000);
    return this.prisma.client.systemSample.findMany({
      where: { createdAt: { gte: since } },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Interval(SAMPLE_INTERVAL_MS)
  async tick(): Promise<void> {
    try {
      const metrics = await this.sample();
      this.stream.next(metrics);

      this.sampleCount += 1;
      if (this.sampleCount % PERSIST_EVERY_N_SAMPLES === 0) {
        await this.persist(metrics);
      }
    } catch (error) {
      this.logger.warn(`System sample failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async sample(): Promise<SystemMetrics> {
    const [load, mem, temp, disks, gpus, time] = await Promise.all([
      si.currentLoad(),
      si.mem(),
      si.cpuTemperature().catch(() => ({ main: null })),
      si.fsSize().catch(() => []),
      readGpuMetrics(),
      si.time(),
    ]);

    const metrics: SystemMetrics = {
      timestamp: new Date().toISOString(),
      cpu: {
        usagePercent: round(load.currentLoad),
        cores: load.cpus?.length ?? 1,
        temperatureC: typeof temp.main === 'number' && temp.main > 0 ? round(temp.main) : null,
      },
      memory: {
        usedBytes: mem.active,
        totalBytes: mem.total,
        usedPercent: round((mem.active / Math.max(mem.total, 1)) * 100),
      },
      gpus,
      disks: selectRealDisks(disks),
      uptimeSeconds: Math.round(time.uptime ?? 0),
    };

    this.latest = metrics;
    return metrics;
  }

  private async persist(metrics: SystemMetrics): Promise<void> {
    const gpu = metrics.gpus[0];
    await this.prisma.client.systemSample.create({
      data: {
        cpuPercent: metrics.cpu.usagePercent,
        memoryPercent: metrics.memory.usedPercent,
        gpuPercent: gpu?.utilizationPercent ?? null,
        gpuMemoryMb: gpu?.memoryUsedMb ?? null,
        diskPercent: metrics.disks[0]?.usedPercent ?? null,
      },
    });

    await this.prisma.client.systemSample.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - RETENTION_HOURS * 3_600_000) } },
    });
  }

  onModuleDestroy(): void {
    this.stream.complete();
  }
}

function round(value: number): number {
  return Math.round((Number.isFinite(value) ? value : 0) * 10) / 10;
}

const PSEUDO_MOUNT_PREFIXES = ['/sys', '/proc', '/dev', '/run', '/snap', '/var/lib/docker'];

/**
 * fsSize() reports every mount, including pseudo-filesystems and the many
 * bind mounts that share one physical device. Only distinct real devices are
 * useful on a dashboard, so entries are deduplicated by backing device and
 * the shortest mount path is kept as its label.
 */
function selectRealDisks(disks: si.Systeminformation.FsSizeData[]): DiskMetrics[] {
  const byDevice = new Map<string, si.Systeminformation.FsSizeData>();

  for (const disk of disks) {
    if (disk.size <= 0) continue;
    if (PSEUDO_MOUNT_PREFIXES.some((prefix) => disk.mount.startsWith(prefix))) continue;

    const device = disk.fs || disk.mount;
    const existing = byDevice.get(device);
    if (!existing || disk.mount.length < existing.mount.length) {
      byDevice.set(device, disk);
    }
  }

  return [...byDevice.values()]
    .sort((a, b) => b.size - a.size)
    .slice(0, 4)
    .map((disk) => ({
      mount: disk.mount,
      usedBytes: disk.used,
      totalBytes: disk.size,
      usedPercent: round(disk.use),
    }));
}
