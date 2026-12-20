'use client';

import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Hand, Rocket } from 'lucide-react';
import { deployElapsed, deployToShow, type DeployStatus, type SystemMetrics } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { useLive } from './live-provider';
import { useGestures } from './gestures/gesture-provider';
import { Sparkline } from './sparkline';


export function VitalsRail() {
  const gestures = useGestures();
  // The gauges and Stop all are a card behind a button on the Overview
  // (`VitalsPanel`, opened from the top bar) — the operator wanted them out of
  // the page's space. What stays here, on every page, is a lit camera: one
  // that can be watching from any page must never be out of sight.
  return gestures.enabled ? (
    <div className="mx-3 mt-2 flex">
      <span className="glass flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold text-signal">
        <Hand className="size-3.5" /> Camera on
      </span>
    </div>
  ) : null;
}

/**
 * The machine, as a card: CPU, memory, the GPU (or a deploy in progress)
 * and disk. Shown from the Overview's top bar, like the apps menu. Stop all
 * lives on the Automations page, with the automations it stops.
 */
export function VitalsPanel() {
  const { metrics, trace } = useLive();
  const deploy = useDeploy();
  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <span className="font-display text-[17px] font-semibold text-text">Machine</span>
        <span className="text-[11px] text-text-faint">Live</span>
      </div>
      <Gauges metrics={metrics} trace={trace} deploy={deploy} />
    </div>
  );
}

function Gauges({ metrics, trace, deploy }: { metrics: ReturnType<typeof useLive>['metrics']; trace: ReturnType<typeof useLive>['trace']; deploy: ReturnType<typeof useDeploy> }) {
  return (
    <div className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line-bright/50 bg-line-bright/40 [&>*]:min-w-0">
      <Meter
        label="CPU"
        readout={metrics ? `${metrics.cpu.usagePercent.toFixed(0)}%` : '—'}
        sub={metrics ? `${metrics.cpu.cores} cores` : ''}
        percent={metrics?.cpu.usagePercent ?? 0}
        series={trace.cpu}
        color="var(--color-trace-cpu)"
      />
      <Meter
        label="Memory"
        readout={metrics ? `${metrics.memory.usedPercent.toFixed(0)}%` : '—'}
        sub={
          metrics
            ? `${formatBytes(metrics.memory.usedBytes)} / ${formatBytes(metrics.memory.totalBytes)}`
            : ''
        }
        percent={metrics?.memory.usedPercent ?? 0}
        series={trace.memory}
        color="var(--color-trace-memory)"
      />
      {deploy ? <DeployCell status={deploy} /> : <GpuMeter metrics={metrics} series={trace.gpu} />}
      <Meter
        label="Disk"
        readout={metrics?.disks[0] ? `${metrics.disks[0].usedPercent.toFixed(0)}%` : '—'}
        sub={
          metrics?.disks[0]
            ? `${formatBytes(metrics.disks[0].totalBytes - metrics.disks[0].usedBytes)} free`
            : ''
        }
        percent={metrics?.disks[0]?.usedPercent ?? 0}
        color="var(--color-state-cancelled)"
      />

    </div>
  );
}




/**
 * The deploy in progress, or one that ended in the last two minutes — shown
 * where the GPU meter sits (operator, 2026-10-03), because a deploy stops the
 * gateway and restarts the API, and without it those read as the lab breaking.
 * `deploy.sh` writes the row; a request that fails while the API itself
 * restarts keeps the last answer on screen.
 */
function useDeploy(): DeployStatus | null {
  const query = useQuery({ queryKey: ['system', 'deploy'], queryFn: () => api.system.deploy(), refetchInterval: 10_000, retry: false });
  const [now, setNow] = useState(() => Date.now());
  const shown = deployToShow(query.data?.status ?? null, now);
  // A second's tick only while something is shown: the elapsed time moves.
  useEffect(() => {
    if (!query.data?.status) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [query.data?.status]);
  return shown;
}

function deployHeadline(status: DeployStatus): string {
  if (status.state === 'succeeded') return 'Deployed';
  if (status.state === 'failed') return 'Deploy failed';
  return `Deploying · ${status.step}`;
}

function deployTone(status: DeployStatus): string {
  return status.state === 'failed' ? 'text-state-failed' : status.state === 'succeeded' ? 'text-state-completed' : 'text-state-running';
}

function DeployCell({ status }: { status: DeployStatus }) {
  const now = Date.now();
  const what = status.services.length ? status.services.join(', ') : 'everything';
  const commits = status.from && status.to && status.from !== status.to ? `${status.from} → ${status.to}` : status.to ?? '';
  return (
    <div className="flex min-w-[170px] flex-1 flex-col justify-between bg-panel px-4 py-2.5" title={`Deploying ${what}${commits ? ` (${commits})` : ''}`}>
      <span className="flex items-center gap-1.5">
        <span className="eyebrow">Deploy</span>
        {status.state === 'running' ? <span className="inline-block size-1.5 rounded-full bg-state-running pulse" aria-hidden /> : null}
      </span>
      <div className={clsx('tabular mt-1 flex items-center gap-1.5 truncate text-sm', deployTone(status))}>
        <Rocket className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{status.state === 'running' ? status.step : deployHeadline(status)}</span>
      </div>
      <div className="mt-0.5 truncate text-[11px] text-text-faint">
        {what} · {deployElapsed(status, now)}
        {commits ? ` · ${commits}` : ''}
      </div>
    </div>
  );
}

function GpuMeter({ metrics, series }: { metrics: SystemMetrics | null; series: number[] }) {
  const gpu = metrics?.gpus[0];

  // No NVIDIA GPU on this machine: say so plainly rather than showing a zero
  // that reads as an idle card.
  if (metrics && !gpu) {
    return (
      <div className="flex min-w-[170px] flex-1 flex-col justify-between bg-panel px-4 py-2.5">
        <span className="eyebrow">GPU</span>
        <div className="tabular mt-1 text-sm text-text-faint">Not detected</div>
        <div className="mt-0.5 text-[11px] text-text-faint">nvidia-smi unavailable</div>
      </div>
    );
  }

  return (
    <Meter
      label="GPU"
      readout={gpu ? `${gpu.utilizationPercent.toFixed(0)}%` : '—'}
      sub={
        gpu
          ? `${(gpu.memoryUsedMb / 1024).toFixed(1)} / ${(gpu.memoryTotalMb / 1024).toFixed(1)} GB${gpu.temperatureC ? ` · ${gpu.temperatureC}°C` : ''}`
          : ''
      }
      percent={gpu?.utilizationPercent ?? 0}
      series={series}
      color="var(--color-trace-gpu)"
      wide
    />
  );
}

function Meter({
  label,
  readout,
  sub,
  percent,
  series,
  color,
  wide,
}: {
  label: string;
  readout: string;
  sub: string;
  percent: number;
  series?: number[];
  color: string;
  wide?: boolean;
}) {
  return (
    <div
      className={clsx(
        'flex flex-1 flex-col justify-between bg-panel px-4 py-2.5',
        wide ? 'min-w-[210px]' : 'min-w-[170px]',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <span className="eyebrow">{label}</span>
        {series ? <Sparkline values={series} color={color} width={72} height={18} /> : null}
      </div>

      <div className="tabular mt-1 flex items-baseline gap-2 text-sm text-text">{readout}</div>

      <div className="mt-1.5 h-[3px] w-full overflow-hidden bg-line">
        <div
          className="h-full transition-[width] duration-700 ease-out"
          style={{ width: `${Math.min(100, Math.max(0, percent))}%`, backgroundColor: color }}
        />
      </div>

      <div className="tabular mt-1 truncate text-[11px] text-text-faint">{sub}</div>
    </div>
  );
}
