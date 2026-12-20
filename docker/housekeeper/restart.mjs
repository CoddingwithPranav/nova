/**
 * The operator's Restart gateway button (Settings → Gateway, the phone's
 * Accounts). The heal loop restarts a gateway that has been unhealthy for
 * three minutes; this is the same act on a person's say-so, for the minutes
 * before that — "The gateway did not answer: fetch failed".
 *
 * One service, named here and never taken from the request: the route is not
 * a way to restart whatever a caller names. Pure so it can be tested without
 * Docker.
 */

export const SERVICE = 'gateway';
/** A second press inside this window is refused, not queued. */
export const OPERATOR_COOLDOWN_MS = 2 * 60_000;

const SERVICE_LABEL = 'com.docker.compose.service';
const PROJECT_LABEL = 'com.docker.compose.project';

/** The housekeeper's own compose project, from its own container's labels. */
export function projectOf(self) {
  return self?.Config?.Labels?.[PROJECT_LABEL] ?? null;
}

/**
 * The gateway container of this project, running or not — a gateway that
 * exited is exactly one the button should start again. Refuses to guess when
 * the project is unknown and more than one project has a gateway.
 */
export function pickGateway(containers, project) {
  const gateways = containers.filter((c) => c.Labels?.[SERVICE_LABEL] === SERVICE);
  if (project) return gateways.find((c) => c.Labels?.[PROJECT_LABEL] === project) ?? null;
  return gateways.length === 1 ? gateways[0] : null;
}

/** Milliseconds until another operator restart is allowed; 0 means now. */
export function waitBeforeRestart(lastAt, now) {
  if (!lastAt) return 0;
  return Math.max(0, lastAt + OPERATOR_COOLDOWN_MS - now);
}
