import { cpus, totalmem } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ResourceCapacity } from '@homelab/shared';

const execFileAsync = promisify(execFile);

/**
 * How much of the machine the lab is allowed to spend.
 *
 * This is a *budget*, not a reading. Admitting on live free VRAM races with
 * itself — a model that has been told to load but has not allocated yet still
 * reads as free — so the scheduler reserves against a fixed ceiling instead
 * (ADR 0006, docs/resource-scheduler.md).
 */

/**
 * Leave headroom rather than promising the whole machine: the OS, the
 * dashboard, the database and the display server all need memory, and a lab
 * that swaps is slower than a lab that queues.
 */
const MEMORY_HEADROOM_FRACTION = 0.8;
const VRAM_HEADROOM_FRACTION = 0.9;

export interface CapacityEnv {
  RESOURCE_CPU_CORES?: string;
  RESOURCE_MEMORY_MB?: string;
  RESOURCE_VRAM_MB?: string;
  RESOURCE_GPU_SLOTS?: string;
}

/**
 * Reads the configured budget. Any variable that is absent falls back to a
 * detected value, so a fresh checkout schedules sensibly before anyone has run
 * `tools:init`.
 */
export function loadCapacity(
  env: CapacityEnv = process.env,
  detected?: DetectedResources,
): ResourceCapacity {
  const configured = {
    cpuCores: positiveNumber(env.RESOURCE_CPU_CORES),
    memoryMb: positiveNumber(env.RESOURCE_MEMORY_MB),
    vramMb: positiveNumber(env.RESOURCE_VRAM_MB),
    gpuSlots: positiveNumber(env.RESOURCE_GPU_SLOTS),
  };

  const fallback = detected ?? detectSync();
  const anyConfigured = Object.values(configured).some((value) => value !== undefined);

  return {
    cpuCores: configured.cpuCores ?? fallback.cpuCores,
    memoryMb: configured.memoryMb ?? fallback.memoryMb,
    vramMb: configured.vramMb ?? fallback.vramMb,
    // One GPU job at a time by default: two models sharing a card usually
    // thrash even when the VRAM arithmetic says they fit.
    gpuSlots: configured.gpuSlots ?? (fallback.vramMb > 0 ? 1 : 0),
    source: anyConfigured ? 'configured' : fallback.vramMb > 0 ? 'detected' : 'default',
  };
}

export interface DetectedResources {
  cpuCores: number;
  memoryMb: number;
  vramMb: number;
  gpuNames: string[];
}

/** CPU and RAM only — no subprocess, safe to call at import time. */
export function detectSync(): DetectedResources {
  return {
    cpuCores: Math.max(1, cpus().length),
    memoryMb: Math.floor((totalmem() / 1024 / 1024) * MEMORY_HEADROOM_FRACTION),
    vramMb: 0,
    gpuNames: [],
  };
}

/**
 * Full detection, including GPUs. Shells out to nvidia-smi for the same reason
 * apps/api/src/system/gpu.ts does: there is no reliable NVML binding for Node.
 * A machine with no NVIDIA GPU reports zero VRAM rather than failing.
 */
export async function detectResources(): Promise<DetectedResources> {
  const base = detectSync();

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 4000 },
    );

    const rows = stdout
      .trim()
      .split('\n')
      .map((line) => line.split(',').map((part) => part.trim()))
      .filter((parts) => parts.length >= 2);

    const totalVram = rows.reduce((sum, parts) => sum + toNumber(parts[1]), 0);

    return {
      ...base,
      vramMb: Math.floor(totalVram * VRAM_HEADROOM_FRACTION),
      gpuNames: rows.map((parts) => parts[0] ?? 'GPU'),
    };
  } catch {
    return base;
  }
}

function positiveNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function toNumber(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}
