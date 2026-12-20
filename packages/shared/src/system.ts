import { z } from 'zod';

export const gpuMetricsSchema = z.object({
  name: z.string(),
  utilizationPercent: z.number().min(0).max(100),
  memoryUsedMb: z.number().nonnegative(),
  memoryTotalMb: z.number().nonnegative(),
  temperatureC: z.number().nullable(),
});
export type GpuMetrics = z.infer<typeof gpuMetricsSchema>;

export const diskMetricsSchema = z.object({
  mount: z.string(),
  usedBytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
});
export type DiskMetrics = z.infer<typeof diskMetricsSchema>;

export const systemMetricsSchema = z.object({
  timestamp: z.iso.datetime(),
  cpu: z.object({
    usagePercent: z.number().min(0).max(100),
    cores: z.number().int().positive(),
    temperatureC: z.number().nullable(),
  }),
  memory: z.object({
    usedBytes: z.number().nonnegative(),
    totalBytes: z.number().nonnegative(),
    usedPercent: z.number().min(0).max(100),
  }),
  /** Empty when nvidia-smi is unavailable — the API must not fail without a GPU. */
  gpus: z.array(gpuMetricsSchema),
  disks: z.array(diskMetricsSchema),
  uptimeSeconds: z.number().nonnegative(),
});
export type SystemMetrics = z.infer<typeof systemMetricsSchema>;

/**
 * What Docker is holding on the host, and what a reclaim would free.
 *
 * Read through the housekeeper (`docker/housekeeper/server.mjs`) rather than
 * the socket: the API never gets to speak to the daemon itself. `reclaimable`
 * is what the Reclaim button would actually free — build cache above the
 * reserved floor, plus images no container uses. Volumes are reported and
 * never touched: they are Postgres, MinIO and the gateway's browser profiles.
 */
export const dockerUsageSchema = z.object({
  images: z.object({ count: z.number().int().nonnegative(), bytes: z.number().nonnegative(), reclaimable: z.number().nonnegative() }),
  buildCache: z.object({ count: z.number().int().nonnegative(), bytes: z.number().nonnegative(), reclaimable: z.number().nonnegative() }),
  containers: z.object({ count: z.number().int().nonnegative() }),
  volumes: z.object({ count: z.number().int().nonnegative(), bytes: z.number().nonnegative() }),
  /** Build cache kept even by a full reclaim, so the next deploy still builds from a warm base. */
  reservedBytes: z.number().nonnegative(),
  readAt: z.iso.datetime(),
});
export type DockerUsage = z.infer<typeof dockerUsageSchema>;

export const dockerPruneResultSchema = z.object({
  freed: z.number().nonnegative(),
  buildCacheFreed: z.number().nonnegative(),
  imagesFreed: z.number().nonnegative(),
  imagesDeleted: z.number().int().nonnegative(),
  prunedAt: z.iso.datetime(),
});
export type DockerPruneResult = z.infer<typeof dockerPruneResultSchema>;
