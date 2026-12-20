import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GpuMetrics } from '@homelab/shared';

const execFileAsync = promisify(execFile);

const QUERY = [
  'name',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'temperature.gpu',
].join(',');

let nvidiaSmiAvailable: boolean | null = null;

/**
 * Reads NVIDIA GPU stats by shelling out to nvidia-smi. There is no reliable
 * NVML binding for Node, so the CSV output is parsed instead.
 *
 * Returns an empty array when no NVIDIA GPU is present — the dashboard simply
 * omits the GPU panel rather than the API failing.
 */
export async function readGpuMetrics(): Promise<GpuMetrics[]> {
  if (nvidiaSmiAvailable === false) return [];

  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [`--query-gpu=${QUERY}`, '--format=csv,noheader,nounits'],
      { timeout: 4000 },
    );
    nvidiaSmiAvailable = true;
    return stdout
      .trim()
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map(parseGpuLine)
      .filter((gpu): gpu is GpuMetrics => gpu !== null);
  } catch {
    // Cache the negative result so a GPU-less machine is not probed every tick.
    nvidiaSmiAvailable = false;
    return [];
  }
}

function parseGpuLine(line: string): GpuMetrics | null {
  const [name, utilization, memoryUsed, memoryTotal, temperature] = line
    .split(',')
    .map((part) => part.trim());
  if (!name) return null;

  return {
    name,
    utilizationPercent: clampPercent(toNumber(utilization)),
    memoryUsedMb: Math.max(0, toNumber(memoryUsed)),
    memoryTotalMb: Math.max(0, toNumber(memoryTotal)),
    temperatureC: temperature && temperature !== '[N/A]' ? toNumber(temperature) : null,
  };
}

function toNumber(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}
