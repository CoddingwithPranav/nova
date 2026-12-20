/**
 * The one container that may talk to Docker, and the four things it may do.
 *
 * A container holding `/var/run/docker.sock` can do anything to the host, so
 * the lab's API does not hold it: this does, and it answers exactly two
 * questions — how much disk Docker is using, and "reclaim what is safe". No
 * shell, no passthrough, no route that takes a Docker argument. The third is
 * its own and takes no request at all: once a minute it restarts a service
 * labelled `homelab.autoheal` that has stayed unhealthy, or pinned at its
 * memory ceiling (heal.mjs has the rules and their limits). The fourth is
 * that restart on the operator's say-so, for the gateway alone
 * (`POST /restart/gateway`, restart.mjs), minutes before the loop would act.
 *
 * What "safe" means, deliberately narrow:
 *   - build cache, down to RESERVED_SPACE (a rebuild after a prune is slow,
 *     not broken)
 *   - dangling images only — a *tagged* image is one of the lab's own services
 *     and pruning it forces a rebuild before the next start
 *   - never volumes: that is Postgres, MinIO and the gateway's browser profiles
 *   - never containers
 *
 * No dependencies: Node's own `http.request` speaks to a Unix socket, which is
 * all the Docker Engine API needs.
 */

import { createServer, request as httpRequest } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { cpus, loadavg } from 'node:os';
import { LABEL, decide, observe } from './heal.mjs';
import { SERVICE, pickGateway, projectOf, waitBeforeRestart } from './restart.mjs';

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const PORT = Number(process.env.PORT ?? 9000);
const TOKEN = process.env.INTERNAL_API_TOKEN ?? '';
/** Build cache kept even by a full reclaim, so the next deploy still has a warm base. */
const RESERVED_SPACE = Number(process.env.BUILD_CACHE_RESERVED_BYTES ?? 2 * 1024 * 1024 * 1024);
const API = process.env.DOCKER_API_VERSION ?? 'v1.44';
const REQUEST_TIMEOUT_MS = 60_000;
const HEAL_INTERVAL_MS = Number(process.env.HEAL_INTERVAL_MS ?? 60_000);

/** One Docker Engine call over the socket. */
function docker(method, path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath: SOCKET, path: `/${API}${path}`, method, headers: { host: 'docker', accept: 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`docker ${method} ${path} → ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (cause) {
            reject(new Error(`docker ${method} ${path} → unparseable answer: ${cause.message}`));
          }
        });
      },
    );
    req.on('error', reject);
    // A Docker daemon wedged by a host in swap answers nothing; a heal round
    // must give up and try again next minute rather than pile up behind it.
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`docker ${method} ${path} timed out`)));
    req.end();
  });
}

const bytes = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** `GET /system/df`, reduced to the four numbers the Storage panel shows. */
async function usage() {
  const df = await docker('GET', '/system/df');
  const images = df.Images ?? [];
  // An image with no container using it is reclaimable; Docker reports the
  // shared-layer arithmetic itself in LayersSize, so it is not summed here.
  const imagesTotal = bytes(df.LayersSize);
  const imagesReclaimable = images
    .filter((image) => (image.Containers ?? 0) <= 0)
    .reduce((sum, image) => sum + bytes(image.Size), 0);
  const cache = df.BuildCache ?? [];
  const cacheTotal = cache.reduce((sum, record) => sum + bytes(record.Size), 0);
  const cacheReclaimable = cache
    .filter((record) => !record.InUse && !record.Shared)
    .reduce((sum, record) => sum + bytes(record.Size), 0);
  const volumes = df.Volumes ?? [];
  return {
    images: { count: images.length, bytes: imagesTotal, reclaimable: imagesReclaimable },
    buildCache: { count: cache.length, bytes: cacheTotal, reclaimable: Math.max(0, cacheReclaimable - RESERVED_SPACE) },
    containers: { count: (df.Containers ?? []).length },
    volumes: {
      count: volumes.length,
      bytes: volumes.reduce((sum, volume) => sum + bytes(volume.UsageData?.Size), 0),
    },
    reservedBytes: RESERVED_SPACE,
    readAt: new Date().toISOString(),
  };
}

async function prune() {
  const build = await docker('POST', `/build/prune?reserved-space=${RESERVED_SPACE}`);
  const dangling = encodeURIComponent(JSON.stringify({ dangling: { true: true } }));
  const images = await docker('POST', `/images/prune?filters=${dangling}`);
  const freed = bytes(build.SpaceReclaimed) + bytes(images.SpaceReclaimed);
  return {
    freed,
    buildCacheFreed: bytes(build.SpaceReclaimed),
    imagesFreed: bytes(images.SpaceReclaimed),
    imagesDeleted: (images.ImagesDeleted ?? []).length,
    prunedAt: new Date().toISOString(),
  };
}

const healState = {};
/** The last few things the heal loop did, newest first — `GET /heal`. */
const healLog = [];
let healing = false;

async function healRound() {
  if (healing) return; // the last round is still waiting on Docker
  healing = true;
  try {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=true`], status: ['running'] }));
    const containers = await docker('GET', `/containers/json?filters=${filters}`);
    const observations = [];
    for (const container of containers) {
      const stats = await docker('GET', `/containers/${container.Id}/stats?stream=false&one-shot=true`).catch(() => null);
      observations.push(observe(container, stats));
    }
    // The container sees the host's load and CPUs (neither is namespaced).
    const host = { load1: loadavg()[0], cpus: cpus().length };
    const { restart, withheld } = decide(observations, healState, Date.now(), host);
    for (const { id, name, reason } of restart) {
      console.log(`heal: restarting ${name}, ${reason}`);
      let outcome = 'restarted';
      try {
        await docker('POST', `/containers/${id}/restart?t=30`);
      } catch (cause) {
        outcome = `restart failed: ${cause.message}`;
        console.log(`heal: ${name} ${outcome}`);
      }
      healLog.unshift({ at: new Date().toISOString(), name, reason, outcome });
    }
    for (const { name, reason } of withheld) {
      console.log(`heal: ${name} is ${reason}, but restarts have not fixed it; leaving it for a person`);
    }
    healLog.length = Math.min(healLog.length, 50);
  } catch (cause) {
    console.log(`heal: round failed: ${cause.message}`);
  } finally {
    healing = false;
  }
}

let lastOperatorRestart = null;

/** Restart this project's gateway container, running or stopped. */
async function restartGateway() {
  const wait = waitBeforeRestart(lastOperatorRestart, Date.now());
  if (wait > 0) return { status: 429, body: { message: `The gateway was restarted moments ago; try again in ${Math.ceil(wait / 1000)} s.` } };
  // Docker names a container's hostname after its short id, so this is how
  // the housekeeper finds its own labels — and so its own project.
  const self = await docker('GET', `/containers/${encodeURIComponent(process.env.HOSTNAME ?? '')}/json`).catch(() => null);
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.service=${SERVICE}`] }));
  const target = pickGateway(await docker('GET', `/containers/json?all=true&filters=${filters}`), projectOf(self));
  if (!target) return { status: 404, body: { message: 'No gateway container was found beside the housekeeper.' } };
  const name = (target.Names?.[0] ?? target.Id).replace(/^\//, '');
  lastOperatorRestart = Date.now();
  console.log(`restart: ${name}, asked for by the operator`);
  await docker('POST', `/containers/${target.Id}/restart?t=30`);
  healLog.unshift({ at: new Date().toISOString(), name, reason: 'operator', outcome: 'restarted' });
  healLog.length = Math.min(healLog.length, 50);
  return { status: 200, body: { restarted: name, at: new Date(lastOperatorRestart).toISOString() } };
}

function authorised(req) {
  if (!TOKEN) return true; // no token configured: the compose network is the only door
  const offered = (req.headers.authorization ?? '').replace(/^Bearer /i, '');
  const a = Buffer.from(offered);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
};

createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/health') return send(res, 200, { ok: true });
  if (!authorised(req)) return send(res, 401, { message: 'Unauthorized' });
  try {
    if (req.method === 'GET' && path === '/usage') return send(res, 200, await usage());
    if (req.method === 'POST' && path === '/prune') return send(res, 200, await prune());
    if (req.method === 'GET' && path === '/heal') return send(res, 200, { actions: healLog });
    if (req.method === 'POST' && path === '/restart/gateway') {
      const { status, body } = await restartGateway();
      return send(res, status, body);
    }
  } catch (cause) {
    return send(res, 502, { message: cause.message });
  }
  // Everything else, including anything that looks like a Docker path.
  return send(res, 404, { message: 'Not found' });
}).listen(PORT, () => console.log(`housekeeper on :${PORT}, docker at ${SOCKET}`));

if (HEAL_INTERVAL_MS > 0) setInterval(healRound, HEAL_INTERVAL_MS).unref?.();
