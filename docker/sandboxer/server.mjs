/**
 * The sandboxer: the one service that starts containers (docs/coding-agents.md).
 *
 * A coding agent — Claude Code, Codex — writes and runs arbitrary code, so it
 * runs in a container of its own, and something has to hold the Docker socket
 * to make one. Not the API and not the worker: this does, and it offers a
 * narrow vocabulary — make a workspace, put files in, run a command, read files
 * out, serve a preview, throw it away. Every route takes the internal token,
 * including from the sandbox network, where the containers themselves can
 * reach it.
 *
 * What a sandbox is allowed:
 *   - the `homelab/sandbox` image only; no caller chooses an image
 *   - uid 1000, no capabilities, no-new-privileges, a pids limit, a memory and
 *     CPU cap
 *   - its own bridge network (`homelab-sandboxes`): the internet, never the
 *     compose network where Postgres and Redis live
 *   - one volume at /workspace, removed with it
 * Idle ones are stopped and expired ones removed by the reaper.
 *
 * No dependencies: Node's `http.request` speaks to the Unix socket, and the
 * little tar this needs is written here.
 */

import { createServer, request as httpRequest } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { dirname } from 'node:path';

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const PORT = Number(process.env.PORT ?? 9002);
const TOKEN = process.env.INTERNAL_API_TOKEN ?? '';
const API = process.env.DOCKER_API_VERSION ?? 'v1.44';
const IMAGE = process.env.SANDBOX_IMAGE ?? 'homelab/sandbox:latest';
const NETWORK = process.env.SANDBOX_NETWORK ?? 'homelab-sandboxes';
const STATE_FILE = process.env.SANDBOX_STATE ?? '/var/lib/sandboxer/state.json';
/** At most this many sandboxes exist at once; a small VM must not be filled by agents. */
const MAX_SANDBOXES = Number(process.env.SANDBOX_MAX ?? 3);
const IDLE_STOP_MS = Number(process.env.SANDBOX_IDLE_MINUTES ?? 30) * 60_000;
const LABEL = 'homelab.sandbox';
/**
 * The only way out of the sandbox network (`docker/sandbox-egress`). The
 * network is internal, so without it a sandbox reaches nothing but its
 * neighbours; with it, only public addresses on the web ports.
 */
const PROXY = process.env.SANDBOX_PROXY_URL ?? 'http://sandbox-egress:3128';

// ─── Docker ──────────────────────────────────────────────────────────────────

/** One Engine call. `body` is JSON or a Buffer; `raw` returns the response unread for streaming. */
function docker(method, path, { body, raw = false, contentType } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = httpRequest(
      {
        socketPath: SOCKET,
        path: `/${API}${path}`,
        method,
        headers: {
          host: 'docker',
          ...(payload ? { 'content-type': contentType ?? 'application/json', 'content-length': payload.length } : {}),
        },
      },
      (res) => {
        if (raw && (res.statusCode ?? 500) < 400) {
          resolve(res);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if ((res.statusCode ?? 500) >= 400) {
            const error = new Error(`docker ${method} ${path.split('?')[0]} → ${res.statusCode}: ${buffer.toString('utf8').slice(0, 300)}`);
            error.status = res.statusCode;
            reject(error);
            return;
          }
          if (raw) return resolve(buffer);
          const text = buffer.toString('utf8');
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch {
            resolve(text);
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Docker's multiplexed exec stream: 8-byte headers, 1 = stdout, 2 = stderr. */
function demux(stream, onChunk) {
  let pending = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4);
      if (pending.length < 8 + size) break;
      onChunk(pending[0] === 2 ? 'stderr' : 'stdout', pending.subarray(8, 8 + size));
      pending = pending.subarray(8 + size);
    }
  });
}

// ─── Tar (ustar: enough to put files in and take one out) ───────────────────

function tarHeader(name, size, mode, type = '0') {
  const header = Buffer.alloc(512, 0);
  const write = (value, offset, length) => header.write(value, offset, length, 'utf8');
  const octal = (value, length) => value.toString(8).padStart(length - 1, '0') + '\0';
  let path = name;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    const cut = path.lastIndexOf('/', 154);
    prefix = path.slice(0, cut);
    path = path.slice(cut + 1);
  }
  write(path, 0, 100);
  write(octal(mode, 8), 100, 8);
  write(octal(1000, 8), 108, 8);
  write(octal(1000, 8), 116, 8);
  write(octal(size, 12), 124, 12);
  write(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  write('        ', 148, 8);
  write(type, 156, 1);
  write('ustar\0', 257, 6);
  write('00', 263, 2);
  write('agent', 265, 32);
  write('agent', 297, 32);
  write(prefix, 345, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return header;
}

/**
 * Files, with an entry for every directory above them owned by the agent —
 * Docker creates a missing parent as root otherwise, and the agent could not
 * write beside its own files.
 */
export function tarOf(files) {
  const parts = [];
  const dirs = new Set();
  for (const file of files) {
    const segments = file.path.split('/').slice(0, -1);
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const dir = `${segments.slice(0, depth).join('/')}/`;
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      parts.push(tarHeader(dir, 0, 0o755, '5'));
    }
  }
  for (const file of files) {
    const data = file.data;
    parts.push(tarHeader(file.path, data.length, file.mode ?? 0o644), data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

/** The first regular file in a tar — what `GET /archive` of one path returns. */
export function firstFileInTar(tar) {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return null;
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    if (type === '0' || type === '\0') return tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

// ─── State ───────────────────────────────────────────────────────────────────

/** Per sandbox: when it expires, when it was last used, its preview port. Survives a restart. */
let state = {};
try {
  state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
} catch {
  state = {};
}
function save() {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (error) {
    console.warn(`could not save state: ${error.message}`);
  }
}

const nameOf = (id) => `homelab-sbx-${id}`;

/** Every client the image carries — npm, pip, git, curl, both CLIs — reads one of these. */
function proxyEnv() {
  const noProxy = 'localhost,127.0.0.1,::1';
  return [`HTTP_PROXY=${PROXY}`, `HTTPS_PROXY=${PROXY}`, `http_proxy=${PROXY}`, `https_proxy=${PROXY}`, `NO_PROXY=${noProxy}`, `no_proxy=${noProxy}`];
}
const validId = (id) => typeof id === 'string' && /^[a-z0-9]{8,32}$/.test(id);

async function inspect(id) {
  try {
    return await docker('GET', `/containers/${nameOf(id)}/json`);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

/**
 * The preview's capability: `/previews/<id>/<key>/` is the whole credential,
 * so a preview needs no lab cookie — and must not have one, since the page is
 * whatever the agent wrote (docs/coding-agents.md, "Previews"). Minted once
 * per sandbox and never shown to anything without the internal token.
 */
function previewKeyOf(id) {
  if (!state[id]) return null;
  if (!state[id].previewKey) {
    state[id].previewKey = randomBytes(16).toString('hex');
    save();
  }
  return state[id].previewKey;
}

function describe(id, container) {
  const entry = state[id] ?? {};
  const previewKey = previewKeyOf(id);
  return {
    previewKey,
    previewPath: previewKey ? `previews/${id}/${previewKey}/` : null,
    id,
    running: Boolean(container?.State?.Running),
    exists: Boolean(container),
    createdAt: entry.createdAt ?? null,
    lastUsedAt: entry.lastUsedAt ?? null,
    expiresAt: entry.expiresAt ?? null,
    label: entry.label ?? null,
    previewPort: entry.previewPort ?? null,
    memoryMb: entry.memoryMb ?? null,
  };
}

async function ensureNetwork() {
  try {
    await docker('GET', `/networks/${NETWORK}`);
  } catch (error) {
    if (error.status !== 404) throw error;
    // Internal: no route to the host or the internet. Egress is the proxy's.
    await docker('POST', '/networks/create', { body: { Name: NETWORK, Driver: 'bridge', Internal: true, Labels: { [LABEL]: 'network' } } });
  }
}

async function create({ memoryMb = 2048, cpus = 1, keepAliveMinutes = 240, label = null }) {
  const live = Object.keys(state).length;
  if (live >= MAX_SANDBOXES) {
    const error = new Error(`${live} sandboxes already exist (the limit is ${MAX_SANDBOXES}). Delete one on the Coding agents page, or wait for one to expire.`);
    error.status = 429;
    throw error;
  }
  await ensureNetwork();
  const id = randomBytes(6).toString('hex');
  await docker('POST', '/volumes/create', { body: { Name: nameOf(id), Labels: { [LABEL]: id } } });
  await docker('POST', `/containers/create?name=${nameOf(id)}`, {
    body: {
      Image: IMAGE,
      User: 'agent',
      WorkingDir: '/workspace',
      Labels: { [LABEL]: id },
      Hostname: 'sandbox',
      Env: proxyEnv(),
      HostConfig: {
        // An init reaps what an interrupted command leaves; `sleep` as PID 1 never would.
        Init: true,
        Memory: Math.min(8192, Math.max(512, memoryMb)) * 1024 * 1024,
        NanoCpus: Math.round(Math.min(4, Math.max(0.5, cpus)) * 1e9),
        PidsLimit: 512,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        NetworkMode: NETWORK,
        Mounts: [{ Type: 'volume', Source: nameOf(id), Target: '/workspace' }],
        RestartPolicy: { Name: 'no' },
      },
    },
  });
  await docker('POST', `/containers/${nameOf(id)}/start`);
  const now = Date.now();
  state[id] = { createdAt: new Date(now).toISOString(), lastUsedAt: new Date(now).toISOString(), expiresAt: new Date(now + keepAliveMinutes * 60_000).toISOString(), label, memoryMb, previewKey: randomBytes(16).toString('hex') };
  save();
  return describe(id, await inspect(id));
}

/** A stopped sandbox is started again on use; one that is gone answers 404. */
async function awake(id) {
  const container = await inspect(id);
  if (!container) {
    delete state[id];
    save();
    const error = new Error(`Sandbox ${id} no longer exists`);
    error.status = 404;
    throw error;
  }
  if (!container.State?.Running) await docker('POST', `/containers/${nameOf(id)}/start`);
  if (state[id]) {
    state[id].lastUsedAt = new Date().toISOString();
    save();
  }
  return container;
}

async function destroy(id, keepVolume = false) {
  await docker('DELETE', `/containers/${nameOf(id)}?force=true`).catch((error) => {
    if (error.status !== 404) throw error;
  });
  if (!keepVolume) {
    await docker('DELETE', `/volumes/${nameOf(id)}`).catch((error) => {
      if (error.status !== 404) throw error;
    });
  }
  delete state[id];
  save();
}

// ─── Exec ────────────────────────────────────────────────────────────────────

/**
 * Runs a command and streams its output as NDJSON to `res`, ending with its
 * exit code. Wrapped so it can be stopped: bash, named `lab-run-<runId>` in
 * its own argv, traps TERM and hands it to `timeout`, which stops the whole
 * command; `timeout` also bounds it however the caller behaves.
 */
/**
 * Commands running per sandbox. The idle clock starts when a command *ends*:
 * measured from its start, an agent run longer than SANDBOX_IDLE_MINUTES was
 * stopped by the reaper in the middle of its work.
 */
const running = new Map();

function touch(id) {
  if (!state[id]) return;
  state[id].lastUsedAt = new Date().toISOString();
  save();
}

async function exec(id, { cmd, env = {}, cwd = '/workspace', timeoutMs = 30 * 60_000, runId = 'x' }, res) {
  await awake(id);
  running.set(id, (running.get(id) ?? 0) + 1);
  try {
    await execRunning(id, { cmd, env, cwd, timeoutMs, runId }, res);
  } finally {
    const left = (running.get(id) ?? 1) - 1;
    if (left > 0) running.set(id, left);
    else running.delete(id);
    touch(id);
  }
}

async function execRunning(id, { cmd, env, cwd, timeoutMs, runId }, res) {
  const seconds = Math.max(5, Math.ceil(timeoutMs / 1000));
  const marker = `lab-run-${String(runId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40)}`;
  // `timeout` puts the command in a process group of its own, so the trap
  // forwards TERM to `timeout`, which relays it to that whole group; the
  // second `wait` collects the real status after the trap interrupts the first.
  const wrapped = ['bash', '-c', `trap 'kill -TERM $c 2>/dev/null' TERM; timeout -k 10 ${seconds} "$@" & c=$!; wait $c; s=$?; if [ $s -gt 128 ]; then wait $c; s=$?; fi; exit $s`, marker, ...cmd];
  const created = await docker('POST', `/containers/${nameOf(id)}/exec`, {
    body: {
      Cmd: wrapped,
      Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
      WorkingDir: cwd,
      User: 'agent',
      AttachStdout: true,
      AttachStderr: true,
    },
  });
  const stream = await docker('POST', `/exec/${created.Id}/start`, { body: { Detach: false, Tty: false }, raw: true });
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  const partial = { stdout: '', stderr: '' };
  demux(stream, (kind, chunk) => {
    partial[kind] += chunk.toString('utf8');
    const lines = partial[kind].split('\n');
    partial[kind] = lines.pop() ?? '';
    for (const line of lines) res.write(`${JSON.stringify({ stream: kind, line })}\n`);
  });
  await new Promise((resolve) => stream.on('end', resolve));
  for (const kind of ['stdout', 'stderr']) if (partial[kind]) res.write(`${JSON.stringify({ stream: kind, line: partial[kind] })}\n`);
  const done = await docker('GET', `/exec/${created.Id}/json`);
  res.end(`${JSON.stringify({ exit: done.ExitCode ?? -1 })}\n`);
}

/** Runs a short command and collects it — for the tree listing and interrupts. */
async function run(id, cmd, env = {}) {
  const created = await docker('POST', `/containers/${nameOf(id)}/exec`, {
    body: { Cmd: cmd, Env: Object.entries(env).map(([key, value]) => `${key}=${value}`), User: 'agent', AttachStdout: true, AttachStderr: true },
  });
  const stream = await docker('POST', `/exec/${created.Id}/start`, { body: { Detach: false, Tty: false }, raw: true });
  const out = { stdout: [], stderr: [] };
  demux(stream, (kind, chunk) => out[kind].push(chunk));
  await new Promise((resolve) => stream.on('end', resolve));
  const done = await docker('GET', `/exec/${created.Id}/json`);
  return { exit: done.ExitCode ?? -1, stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8') };
}

async function startDetached(id, script, marker) {
  const created = await docker('POST', `/containers/${nameOf(id)}/exec`, {
    body: { Cmd: ['bash', '-c', script, marker], User: 'agent', WorkingDir: '/workspace', AttachStdout: false, AttachStderr: false },
  });
  await docker('POST', `/exec/${created.Id}/start`, { body: { Detach: true, Tty: false } });
}

// ─── Files ───────────────────────────────────────────────────────────────────

/** Paths are relative to /workspace and may not climb out of it. */
function safePath(path) {
  const clean = String(path ?? '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.split('/').some((part) => part === '..')) {
    const error = new Error(`Not a workspace path: ${path}`);
    error.status = 400;
    throw error;
  }
  return clean;
}

async function writeFiles(id, files, root = '/workspace') {
  await awake(id);
  const tar = tarOf(files.map((file) => ({ path: safePath(file.path), data: Buffer.from(file.base64 ?? '', 'base64'), mode: file.mode })));
  await docker('PUT', `/containers/${nameOf(id)}/archive?path=${encodeURIComponent(root)}`, { body: tar, contentType: 'application/x-tar' });
}

async function readFile(id, path, root = '/workspace') {
  await awake(id);
  const full = `${root}/${safePath(path)}`;
  try {
    const tar = await docker('GET', `/containers/${nameOf(id)}/archive?path=${encodeURIComponent(full)}`, { raw: true });
    return firstFileInTar(Buffer.isBuffer(tar) ? tar : await collect(tar));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

// ─── Codex sign-in ───────────────────────────────────────────────────────────

/**
 * `codex login --device-auth` in a throwaway container: it prints a URL and a
 * code, waits for the person to approve it, and writes auth.json. Nothing is
 * typed into it, so it needs no TTY — the API reads its log for the code and,
 * once it exits 0, the file.
 */
const logins = new Map();

async function startCodexLogin() {
  await ensureNetwork();
  const id = randomBytes(6).toString('hex');
  const name = `homelab-login-${id}`;
  await docker('POST', `/containers/create?name=${name}`, {
    body: {
      Image: IMAGE,
      User: 'agent',
      // The exit status is written down and the container kept a while, so the
      // API can tell "approved" from "refused or expired" and read the file.
      Cmd: ['bash', '-c', 'mkdir -p "$HOME/.codex-login" && CODEX_HOME="$HOME/.codex-login" codex login --device-auth; echo $? > "$HOME/.codex-login/exit"; sleep 900'],
      Labels: { [LABEL]: `login-${id}` },
      Env: proxyEnv(),
      HostConfig: { Init: true, Memory: 512 * 1024 * 1024, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], NetworkMode: NETWORK, AutoRemove: false },
    },
  });
  await docker('POST', `/containers/${name}/start`);
  logins.set(id, { name, startedAt: Date.now() });
  return { id };
}

async function loginStatus(id) {
  const login = logins.get(id);
  if (!login) return null;
  const logs = await docker('GET', `/containers/${login.name}/logs?stdout=1&stderr=1&tail=200`, { raw: true });
  const text = demuxBuffer(Buffer.isBuffer(logs) ? logs : await collect(logs)).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const url = /https:\/\/\S+/.exec(text)?.[0] ?? null;
  const code = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/.exec(text)?.[1] ?? null;
  const fileOf = async (path) => {
    try {
      const tar = await docker('GET', `/containers/${login.name}/archive?path=${encodeURIComponent(path)}`, { raw: true });
      return firstFileInTar(Buffer.isBuffer(tar) ? tar : await collect(tar))?.toString('utf8') ?? null;
    } catch {
      return null;
    }
  };
  const exit = await fileOf('/home/agent/.codex-login/exit');
  const authJson = exit?.trim() === '0' ? await fileOf('/home/agent/.codex-login/auth.json') : null;
  const failed = exit !== null && exit.trim() !== '0';
  return { id, url, code, done: Boolean(authJson), failed, log: text.slice(-2000), authJson };
}

function demuxBuffer(buffer) {
  let text = '';
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset + 4);
    text += buffer.subarray(offset + 8, offset + 8 + size).toString('utf8');
    offset += 8 + size;
  }
  return text || buffer.toString('utf8');
}

async function endLogin(id) {
  const login = logins.get(id);
  if (!login) return;
  logins.delete(id);
  await docker('DELETE', `/containers/${login.name}?force=true`).catch(() => undefined);
}

// ─── Reaper ──────────────────────────────────────────────────────────────────

async function reap() {
  const now = Date.now();
  for (const [id, entry] of Object.entries(state)) {
    try {
      if (entry.expiresAt && Date.parse(entry.expiresAt) < now) {
        console.log(`sandbox ${id} expired; removing`);
        await destroy(id);
        continue;
      }
      if (running.has(id)) continue;
      if (entry.lastUsedAt && now - Date.parse(entry.lastUsedAt) > IDLE_STOP_MS) {
        const container = await inspect(id);
        if (container?.State?.Running) {
          console.log(`sandbox ${id} idle; stopping (its workspace is kept)`);
          await docker('POST', `/containers/${nameOf(id)}/stop?t=10`);
        }
      }
    } catch (error) {
      console.warn(`reaper: ${id}: ${error.message}`);
    }
  }
  for (const [id, login] of logins) if (now - login.startedAt > 15 * 60_000) await endLogin(id);
  await sweepOrphans(now).catch((error) => console.warn(`reaper: orphans: ${error.message}`));
}

/**
 * Containers this server made but no longer tracks: a sign-in container from
 * before a restart (`logins` lives in memory, and its `sleep 900` leaves a
 * stopped container behind), or a sandbox whose state entry was lost. Each
 * would hold its memory reservation — and a sandbox its volume — for ever.
 * A grace period keeps a container being created right now out of it.
 */
const ORPHAN_GRACE_MS = 10 * 60_000;

async function sweepOrphans(now) {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
  const containers = await docker('GET', `/containers/json?all=1&filters=${filters}`);
  for (const container of Array.isArray(containers) ? containers : []) {
    const owner = container.Labels?.[LABEL];
    if (!owner || owner === 'network') continue;
    if (now - container.Created * 1000 < ORPHAN_GRACE_MS) continue;
    if (owner.startsWith('login-')) {
      const id = owner.slice('login-'.length);
      if (logins.has(id)) continue;
      console.log(`reaper: removing the left-over sign-in container ${id}`);
      await docker('DELETE', `/containers/${container.Id}?force=true`).catch(() => undefined);
      continue;
    }
    if (state[owner]) continue;
    console.log(`reaper: removing sandbox ${owner}, which nothing tracks any more`);
    await destroy(owner).catch((error) => console.warn(`reaper: ${owner}: ${error.message}`));
  }
}
setInterval(() => void reap(), 60_000).unref();

// ─── HTTP ────────────────────────────────────────────────────────────────────

function authorised(req) {
  const header = String(req.headers.authorization ?? '');
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(TOKEN);
  return TOKEN.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('Body is not JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Where a sandbox's preview is served from, on the sandbox network. */
async function previewTarget(id) {
  const container = await awake(id);
  const port = state[id]?.previewPort;
  const address = container.NetworkSettings?.Networks?.[NETWORK]?.IPAddress;
  if (!port || !address) return null;
  return { host: address, port };
}

const server = createServer(async (req, res) => {
  if (!authorised(req)) return json(res, 401, { error: 'unauthorised' });
  const url = new URL(req.url ?? '/', 'http://sandboxer');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, image: IMAGE, sandboxes: Object.keys(state).length, max: MAX_SANDBOXES });

    if (parts[0] === 'logins' && parts[1] === 'codex' && req.method === 'POST' && parts.length === 2) return json(res, 200, await startCodexLogin());
    if (parts[0] === 'logins' && parts.length === 2) {
      if (req.method === 'GET') {
        const status = await loginStatus(parts[1]);
        return status ? json(res, 200, status) : json(res, 404, { error: 'no such sign-in' });
      }
      if (req.method === 'DELETE') {
        await endLogin(parts[1]);
        return json(res, 200, { ended: true });
      }
    }

    if (parts[0] !== 'sandboxes') return json(res, 404, { error: 'not found' });
    if (parts.length === 1 && req.method === 'POST') return json(res, 200, await create(await readBody(req)));
    if (parts.length === 1 && req.method === 'GET') {
      const list = [];
      for (const id of Object.keys(state)) list.push(describe(id, await inspect(id)));
      return json(res, 200, { sandboxes: list, max: MAX_SANDBOXES });
    }

    const id = parts[1];
    if (!validId(id)) return json(res, 400, { error: 'bad sandbox id' });
    const action = parts[2];

    if (!action && req.method === 'GET') {
      const container = await inspect(id);
      return container || state[id] ? json(res, 200, describe(id, container)) : json(res, 404, { error: 'no such sandbox' });
    }
    if (!action && req.method === 'DELETE') {
      await destroy(id, url.searchParams.get('keepVolume') === '1');
      return json(res, 200, { deleted: true });
    }
    if (action === 'touch' && req.method === 'POST') {
      const body = await readBody(req);
      await awake(id);
      const minutes = Math.min(7 * 24 * 60, Math.max(10, Number(body.keepAliveMinutes ?? 240)));
      state[id].expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
      save();
      return json(res, 200, describe(id, await inspect(id)));
    }
    if (action === 'files' && req.method === 'PUT') {
      const body = await readBody(req);
      await writeFiles(id, Array.isArray(body.files) ? body.files : [], body.root === 'home' ? '/home/agent' : '/workspace');
      return json(res, 200, { written: Array.isArray(body.files) ? body.files.length : 0 });
    }
    if (action === 'file' && req.method === 'GET') {
      const bytes = await readFile(id, url.searchParams.get('path'), url.searchParams.get('root') === 'home' ? '/home/agent' : '/workspace');
      if (!bytes) return json(res, 404, { error: 'no such file' });
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      return res.end(bytes);
    }
    if (action === 'tree' && req.method === 'GET') {
      await awake(id);
      const found = await run(id, [
        'bash',
        '-c',
        "find /workspace -type f -not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/.venv/*' -printf '%s\\t%T@\\t%P\\n' | head -n 2000",
      ]);
      const files = found.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [size, modified, path] = line.split('\t');
          return { path, size: Number(size), modifiedAt: new Date(Number(modified) * 1000).toISOString() };
        });
      return json(res, 200, { files });
    }
    if (action === 'archive' && req.method === 'GET') {
      await awake(id);
      const created = await docker('POST', `/containers/${nameOf(id)}/exec`, {
        body: {
          Cmd: ['tar', '-C', '/workspace', '--exclude=node_modules', '--exclude=.git', '--exclude=.venv', '-czf', '-', '.'],
          User: 'agent',
          AttachStdout: true,
          AttachStderr: true,
        },
      });
      const stream = await docker('POST', `/exec/${created.Id}/start`, { body: { Detach: false, Tty: false }, raw: true });
      res.writeHead(200, { 'content-type': 'application/gzip' });
      demux(stream, (kind, chunk) => {
        if (kind === 'stdout') res.write(chunk);
      });
      stream.on('end', () => res.end());
      return;
    }
    if (action === 'exec' && req.method === 'POST') {
      const body = await readBody(req);
      if (!Array.isArray(body.cmd) || body.cmd.length === 0) return json(res, 400, { error: 'cmd is required' });
      return await exec(id, body, res);
    }
    if (action === 'interrupt' && req.method === 'POST') {
      const body = await readBody(req);
      const marker = `lab-run-${String(body.runId ?? '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40)}`;
      await run(id, ['pkill', '-TERM', '-f', marker]).catch(() => undefined);
      return json(res, 200, { interrupted: true });
    }
    if (action === 'preview' && req.method === 'POST') {
      const body = await readBody(req);
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return json(res, 400, { error: 'port must be 1024–65535' });
      await awake(id);
      await run(id, ['pkill', '-TERM', '-f', 'lab-preview']).catch(() => undefined);
      const cwd = body.cwd ? `/workspace/${safePath(body.cwd)}` : '/workspace';
      const command = body.command
        ? String(body.command)
        : `python3 -m http.server ${port} --bind 0.0.0.0`;
      await startDetached(id, `cd ${JSON.stringify(cwd)} && exec ${command} > /home/agent/.lab/preview.log 2>&1`, 'lab-preview');
      state[id].previewPort = port;
      save();
      return json(res, 200, describe(id, await inspect(id)));
    }
    if (action === 'preview-log' && req.method === 'GET') {
      const log = await readFile(id, '.lab/preview.log', '/home/agent');
      return json(res, 200, { log: log ? log.toString('utf8').slice(-4000) : '' });
    }
    if (action === 'proxy') return await proxy(id, parts.slice(3).join('/'), url.search, req, res);
    return json(res, 404, { error: 'not found' });
  } catch (error) {
    console.warn(`${req.method} ${url.pathname}: ${error.message}`);
    if (!res.headersSent) json(res, error.status ?? 500, { error: error.message });
    else res.end();
  }
});

/** The preview, over plain HTTP; the API adds the login check and the /api/previews prefix. */
async function proxy(id, path, search, req, res) {
  const target = await previewTarget(id);
  if (!target) return json(res, 409, { error: 'This sandbox has no preview running.' });
  const upstream = httpRequest(
    { host: target.host, port: target.port, path: `/${path}${search}`, method: req.method, headers: { ...req.headers, host: `${target.host}:${target.port}`, authorization: '' } },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on('error', (error) => json(res, 502, { error: `The preview is not answering: ${error.message}` }));
  req.pipe(upstream);
}

/** WebSockets — a dev server's hot reload — are piped through as they are. */
server.on('upgrade', async (req, socket, head) => {
  if (!authorised(req)) return socket.destroy();
  const url = new URL(req.url ?? '/', 'http://sandboxer');
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'sandboxes' || !validId(parts[1]) || parts[2] !== 'proxy') return socket.destroy();
  try {
    const target = await previewTarget(parts[1]);
    if (!target) return socket.destroy();
    const upstream = netConnect(target.port, target.host, () => {
      const path = `/${parts.slice(3).join('/')}${url.search}`;
      const headers = Object.entries(req.headers)
        .filter(([key]) => key !== 'authorization' && key !== 'host')
        .map(([key, value]) => `${key}: ${value}`)
        .join('\r\n');
      upstream.write(`${req.method} ${path} HTTP/1.1\r\nhost: ${target.host}:${target.port}\r\n${headers}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  } catch {
    socket.destroy();
  }
});

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  if (!TOKEN) {
    console.error('INTERNAL_API_TOKEN is not set; refusing to start a service that holds the Docker socket without one.');
    process.exit(1);
  }
  server.listen(PORT, () => console.log(`sandboxer on :${PORT}, docker at ${SOCKET}, image ${IMAGE}, network ${NETWORK}`));
}
