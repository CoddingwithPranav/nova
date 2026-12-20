/**
 * Restart a service that has stopped working, and would not come back alone.
 *
 * Docker restarts a container that *exits*. It does nothing for one that is
 * up and useless: unhealthy for an hour, or wedged at its memory ceiling with
 * the kernel killing its children every few minutes. That is how the gateway
 * spent a day and a half on 2026-09-27 — nine browsers in a 4 GiB cgroup, the
 * host deep in swap at load 293, and nothing in the lab entitled to act.
 *
 * Only containers labelled `homelab.autoheal=true` are considered, and a
 * restart is the one thing done to them. A container is restarted when, on
 * consecutive checks a minute apart, it is:
 *   - reported `unhealthy` by its own healthcheck — UNHEALTHY_TICKS in a row
 *     (Docker has already required several failed probes before saying so);
 *   - using ≥ MEMORY_RATIO of its limit, not counting reclaimable page cache —
 *     MEMORY_TICKS in a row.
 * Never twice within COOLDOWN_MS, and at most MAX_RESTARTS in WINDOW_MS: a
 * service that a restart does not fix is left for a person, and said so in the
 * log, rather than restarted for ever.
 *
 * `decide` is pure so the rules can be tested without Docker.
 */

export const LABEL = 'homelab.autoheal';
export const UNHEALTHY_TICKS = 3;
// Fifteen minutes, not five: at its ceiling the gateway closes idle browsers
// and the kernel kills a browser first (its oom_score_adj is 1000), so it
// recovers by itself; a restart after five minutes lost every render inside,
// every ten to fifteen minutes (nova, 2026-10-03). The 2026-09-27 wedge it
// guards against lasted a day.
export const MEMORY_TICKS = 15;
/**
 * At its memory ceiling *and* failing its probe, a container is wedged, not
 * busy: the gateway sat there for fifteen minutes not answering /health at all
 * (nova, 2026-10-03, 13:36-13:54) — its probes ignored because its own
 * thrashing had raised the host's load, its memory waiting out MEMORY_TICKS.
 * Both together restart it after three checks, whatever the load.
 */
export const WEDGED_TICKS = 3;
export const MEMORY_RATIO = 0.95;
export const COOLDOWN_MS = 15 * 60_000;
export const WINDOW_MS = 6 * 60 * 60_000;
export const MAX_RESTARTS = 4;
/**
 * The host load per CPU above which `unhealthy` is not counted. A starved box
 * fails every container's probe at once, and a restart then throws away the
 * work in flight and adds a cold start to the pile — nova, 2026-10-03: a
 * deploy's image build put a 2-core host at load 65, the gateway's probe timed
 * out, it was restarted, and every Flow render in it was lost. The memory rule
 * still applies: a container wedged at its ceiling is wedged whatever the load.
 */
export const OVERLOAD_PER_CPU = 6;
/**
 * The CPU, in cores averaged since the last check, above which an `unhealthy`
 * container is working rather than hung. Kokoro answers no probe while it
 * reads a chapter — five to fifteen minutes on two cores — and was restarted
 * mid-chapter twice in one night, failing the audiobook (nova, 2026-10-07).
 * A hung process burns next to nothing; one starved by `cpu_shares` on a
 * loaded host still gets a few tenths of a core, hence a low bar.
 */
export const BUSY_CORES = 0.2;

/** Whether the host is too starved for a failed probe to mean anything — from `os.loadavg()[0]` and the CPU count. */
export function overloaded(host) {
  return Boolean(host && host.cpus > 0 && host.load1 / host.cpus >= OVERLOAD_PER_CPU);
}

/** Memory in use as a fraction of the limit, page cache excluded — as `docker stats`. */
export function memoryRatio(stats) {
  const mem = stats?.memory_stats;
  const limit = mem?.limit;
  if (typeof mem?.usage !== 'number' || typeof limit !== 'number' || limit <= 0) return null;
  const cache = mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? 0;
  return Math.max(0, mem.usage - cache) / limit;
}

/** Cumulative CPU time the container has used, in nanoseconds, or null. */
export function cpuNanos(stats) {
  const total = stats?.cpu_stats?.cpu_usage?.total_usage;
  return typeof total === 'number' ? total : null;
}

/** One observation of one container: `{ id, name, unhealthy, memory, cpuNs }`. */
export function observe(container, stats) {
  return {
    id: container.Id,
    name: (container.Names?.[0] ?? container.Id).replace(/^\//, ''),
    unhealthy: /\(unhealthy\)/.test(container.Status ?? ''),
    memory: memoryRatio(stats),
    cpuNs: cpuNanos(stats),
  };
}

/**
 * Fold one round of observations into `state` (mutated) and return the
 * restarts to make, each `{ id, name, reason }`, plus the ones withheld.
 */
export function decide(observations, state, now, host = null) {
  const starved = overloaded(host);
  const restart = [];
  const withheld = [];
  const seen = new Set();
  for (const o of observations) {
    seen.add(o.id);
    const s = (state[o.id] ??= { unhealthy: 0, memory: 0, wedged: 0, restarts: [] });
    // Cores used since the last check; null until there are two samples.
    const cores =
      typeof o.cpuNs === 'number' && s.cpu && now > s.cpu.at ? (o.cpuNs - s.cpu.ns) / ((now - s.cpu.at) * 1e6) : null;
    if (typeof o.cpuNs === 'number') s.cpu = { ns: o.cpuNs, at: now };
    const busy = cores !== null && cores >= BUSY_CORES;
    // Held, not reset, while the host is starved or the container is busy: a
    // probe that fails then says nothing, and one that passes afterwards is
    // what clears it.
    if (!starved && !busy) s.unhealthy = o.unhealthy ? s.unhealthy + 1 : 0;
    s.memory = o.memory !== null && o.memory >= MEMORY_RATIO ? s.memory + 1 : 0;
    s.wedged = o.unhealthy && o.memory !== null && o.memory >= MEMORY_RATIO ? (s.wedged ?? 0) + 1 : 0;
    let reason = null;
    if (s.wedged >= WEDGED_TICKS) reason = `wedged: unhealthy at ${Math.round((o.memory ?? 0) * 100)}% of its memory limit for ${s.wedged} checks`;
    else if (s.unhealthy >= UNHEALTHY_TICKS) reason = `unhealthy for ${s.unhealthy} checks`;
    else if (s.memory >= MEMORY_TICKS) reason = `at ${Math.round((o.memory ?? 0) * 100)}% of its memory limit for ${s.memory} checks`;
    if (!reason) continue;
    s.restarts = s.restarts.filter((at) => now - at < WINDOW_MS);
    const last = s.restarts.at(-1);
    if (last !== undefined && now - last < COOLDOWN_MS) continue; // give the last restart time to work
    if (s.restarts.length >= MAX_RESTARTS) {
      withheld.push({ id: o.id, name: o.name, reason });
      continue;
    }
    s.restarts.push(now);
    s.unhealthy = 0;
    s.memory = 0;
    s.wedged = 0;
    restart.push({ id: o.id, name: o.name, reason });
  }
  // A container that went away (recreated by a deploy) starts from nothing.
  for (const id of Object.keys(state)) if (!seen.has(id)) delete state[id];
  return { restart, withheld };
}
