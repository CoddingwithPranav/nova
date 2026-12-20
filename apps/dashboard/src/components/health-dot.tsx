import clsx from 'clsx';

const HEALTH_COLOR: Record<string, string> = {
  HEALTHY: 'bg-state-completed',
  DEGRADED: 'bg-state-cancelled',
  UNAVAILABLE: 'bg-state-failed',
  UNKNOWN: 'bg-state-queued',
};

/** A tool's health as a dot and its word. */
export function HealthDot({ status, enabled }: { status: string; enabled: boolean }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5" title={enabled ? status : 'Disabled'}>
      <span className={clsx('size-1.5 rounded-full', enabled ? HEALTH_COLOR[status] : 'bg-line-bright')} />
      <span className="eyebrow">{enabled ? status : 'OFF'}</span>
    </span>
  );
}
