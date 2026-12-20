/**
 * Records what the gateway actually answers, route by route, as JSON.
 *
 *   pnpm --filter @homelab/gateway-providers gateway:record [--only flow,gemini] [--skip video,music]
 *
 * Reads `WRAPPER_BASE_URL` (default `http://127.0.0.1:8000`) and
 * `WRAPPER_API_KEY` (default: the key in `gateway/.env`). Needs
 * no Postgres, no Redis and no worker — which is its purpose: this proves the
 * *gateway's* contract, and the node tests replay these files so a shape
 * change is caught without spending quota twice.
 *
 * Every media route here spends real quota or credits. The script says what
 * it is about to do and records the outcome either way — a `401 signed_out`
 * from Qwen is as much a fixture as a Flow clip, because the nodes have to
 * classify both.
 *
 * Output: `fixtures/<wrapper>/<name>.json`, each `{ request, response,
 * durationMs, recordedAt }` with the key, e-mails, profile paths and anything
 * base64-shaped stripped; a downloaded asset under 2 MB lands beside it as
 * `<name>.<ext>` so a test can stream it. `fixtures/_meta.json` lists them.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, '..', 'fixtures');
const GATEWAY_REPO = join(here, '..', '..', '..', 'api-wrapper');

const BASE = (process.env['WRAPPER_BASE_URL'] ?? 'http://127.0.0.1:8000').replace(/\/+$/, '');
const KEY = process.env['WRAPPER_API_KEY'] ?? (await keyFromGatewayEnv());

const args = process.argv.slice(2);
const only = flag('--only')?.split(',').filter(Boolean) ?? null;
const skip = new Set(flag('--skip')?.split(',').filter(Boolean) ?? []);

function flag(name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

async function keyFromGatewayEnv(): Promise<string> {
  try {
    const env = await readFile(join(GATEWAY_REPO, '.env'), 'utf8');
    const line = env.split('\n').find((entry) => /^WRAPPER_API_KEY=/.test(entry));
    return line ? line.slice('WRAPPER_API_KEY='.length).trim().replace(/^"|"$/g, '') : '';
  } catch {
    return '';
  }
}

interface Recorded {
  name: string;
  wrapper: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  code: string | null;
  note?: string;
}

const recorded: Recorded[] = [];
const startedAll = Date.now();

interface CallOptions {
  method?: string;
  body?: unknown;
  key?: string | null;
  timeoutMs?: number;
  /** For a file route: save the bytes beside the fixture when small enough. */
  binary?: boolean;
}

async function call(
  wrapper: string,
  name: string,
  path: string,
  options: CallOptions = {},
): Promise<{ status: number; body: unknown; headers: Record<string, string>; bytes?: Buffer }> {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const key = options.key === undefined ? KEY : options.key;
  const url = `${BASE}${path}`;
  const started = Date.now();
  process.stdout.write(`  ${method} ${path} … `);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000);
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: options.binary ? '*/*' : 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(key ? { 'x-api-key': key } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    });
  } catch (cause) {
    clearTimeout(timer);
    const durationMs = Date.now() - started;
    console.log(`no answer after ${durationMs} ms: ${(cause as Error).message}`);
    await save(wrapper, name, {
      request: { method, path, body: options.body ?? null },
      response: null,
      error: (cause as Error).message,
      durationMs,
    });
    recorded.push({ name, wrapper, method, path, status: 0, durationMs, code: null, note: (cause as Error).message });
    return { status: 0, body: null, headers: {} };
  }
  clearTimeout(timer);

  const headers: Record<string, string> = {};
  response.headers.forEach((value, header) => {
    if (['content-type', 'retry-after', 'x-conversation-id', 'content-length'].includes(header)) {
      headers[header] = value;
    }
  });
  const durationMs = Date.now() - started;

  let body: unknown;
  let bytes: Buffer | undefined;
  const contentType = headers['content-type'] ?? '';
  if (contentType.startsWith('application/json')) {
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = { nonJson: text.slice(0, 2000) };
    }
  } else if (options.binary) {
    bytes = Buffer.from(await response.arrayBuffer());
    body = { bytes: bytes.length, contentType };
  } else {
    body = { nonJson: (await response.text()).slice(0, 2000) };
  }

  const code =
    body && typeof body === 'object'
      ? ((body as { code?: string }).code ??
        (body as { error?: { code?: string } }).error?.code ??
        null)
      : null;
  console.log(`${response.status}${code ? ` ${code}` : ''} in ${durationMs} ms`);

  await save(wrapper, name, {
    request: { method, path, body: options.body ?? null },
    response: { status: response.status, headers, body: sanitise(body) },
    durationMs,
  });
  recorded.push({ name, wrapper, method, path, status: response.status, durationMs, code });
  return { status: response.status, body, headers, ...(bytes ? { bytes } : {}) };
}

async function save(wrapper: string, name: string, data: Record<string, unknown>): Promise<void> {
  const dir = join(FIXTURES, wrapper);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${name}.json`),
    JSON.stringify({ ...data, recordedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  );
}

/** The key, e-mails, home-directory paths and base64 never reach a committed file. */
function sanitise(value: unknown): unknown {
  if (typeof value === 'string') {
    let text = value;
    if (KEY && text.includes(KEY)) text = text.split(KEY).join('<api-key>');
    text = text.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>');
    text = text.replace(/\/home\/[^/\s"']+/g, '/home/<user>');
    if (text.length > 4_000 && /^[A-Za-z0-9+/=\s]+$/.test(text.slice(0, 200))) {
      return `<${text.length} chars of base64 elided>`;
    }
    if (text.length > 20_000) return `${text.slice(0, 20_000)}… (${text.length} chars)`;
    return text;
  }
  if (Array.isArray(value)) return value.map(sanitise);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        /api[_-]?key|token|secret|cookie/i.test(key) && typeof entry === 'string' ? '<redacted>' : sanitise(entry),
      ]),
    );
  }
  return value;
}

/** Polls an async job until terminal, recording the first and last reads. */
async function pollJob(
  wrapper: string,
  name: string,
  path: string,
  id: string,
  maxMs: number,
): Promise<{ status: string; body: unknown }> {
  const deadline = Date.now() + maxMs;
  let last: { status: number; body: unknown } | null = null;
  let polls = 0;
  let first = true;
  while (Date.now() < deadline) {
    polls += 1;
    const read = await call(wrapper, first ? `${name}.poll-first` : `${name}.poll-last`, `${path}/${id}`);
    first = false;
    last = read;
    const status = (read.body as { status?: string } | null)?.status ?? '';
    if (read.status === 404) return { status: 'lost', body: read.body };
    if (['completed', 'failed', 'timed_out'].includes(status)) {
      console.log(`    → ${status} after ${polls} polls`);
      return { status, body: read.body };
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  return { status: 'deadline', body: last?.body ?? null };
}

/** Downloads a `/files/<name>` asset, saving it beside the fixture when small. */
async function fetchAsset(wrapper: string, name: string, url: string): Promise<void> {
  const path = url.startsWith('http') ? url : url.startsWith(`/${wrapper}/`) ? url : `/${wrapper}${url}`;
  if (path.startsWith('http')) {
    console.log(`  (asset is an absolute URL, not fetched: ${path})`);
    return;
  }
  const read = await call(wrapper, `${name}.file`, path, { binary: true, timeoutMs: 300_000 });
  // Only a clip or a track is kept as bytes — the ffmpeg tests want a real
  // MP4/MP3 to cut — and only a small one; an image's shape is enough.
  const keep = /\.(mp4|webm|mp3|wav|m4a)$/i.test(path) && read.bytes && read.bytes.length <= 1024 * 1024;
  if (keep && read.bytes && read.bytes.length > 0) {
    const ext = path.split('.').pop()?.split('?')[0] ?? 'bin';
    await writeFile(join(FIXTURES, wrapper, `${name}.${ext}`), read.bytes);
    console.log(`    saved ${read.bytes.length} bytes as ${name}.${ext}`);
  } else if (read.bytes) {
    console.log(`    ${read.bytes.length} bytes — not saved; shape recorded`);
  }
}

function wants(wrapper: string, kind: string): boolean {
  if (only && !only.includes(wrapper)) return false;
  return !skip.has(kind);
}

async function recordGatewayLevel(): Promise<void> {
  console.log('\n# gateway');
  await call('gateway', 'health', '/health', { key: null });
  await call('gateway', 'health.keyed', '/health');
  await call('gateway', 'root', '/', { key: null });
  await call('gateway', 'bad-key', '/gemini/v1/models', { key: 'not-the-key' });
  await call('gateway', 'no-key', '/gemini/v1/models', { key: null });
  await call('gateway', 'unknown-service', '/nothing/v1/models');
  await call('gateway', 'bad-key.openai-shape', '/chatgpt/v1/chat/completions', {
    key: 'not-the-key',
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
}

async function recordGemini(): Promise<void> {
  const w = 'gemini';
  if (!wants(w, 'read')) return;
  console.log('\n# gemini');
  await call(w, 'accounts', '/gemini/v1/accounts');
  await call(w, 'models', '/gemini/v1/models');
  await call(w, 'video.unknown-job', '/gemini/v1/video/no-such-job');

  if (wants(w, 'chat')) {
    await call(w, 'generate', '/gemini/v1/generate', {
      body: { prompt: 'Reply with the single word PONG and nothing else.', model: 'gemini-flash' },
      timeoutMs: 930_000,
    });
    await call(w, 'generate.bad-model', '/gemini/v1/generate', {
      body: { prompt: 'x', model: 'gemini-ultra' },
    });
    await call(w, 'chat', '/gemini/v1/chat/completions', {
      body: { model: 'gemini-flash', messages: [{ role: 'user', content: 'Reply with the single word PONG.' }] },
      timeoutMs: 930_000,
    });
    await call(w, 'chat.bad-model', '/gemini/v1/chat/completions', {
      body: { model: 'gemini-ultra', messages: [{ role: 'user', content: 'x' }] },
    });
    await call(w, 'chat.image-part', '/gemini/v1/chat/completions', {
      body: {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }],
      },
    });
    // Server-side history, end to end.
    const created = await call(w, 'conversation.create', '/gemini/v1/conversations', {
      body: { system: 'You are terse. Answer in five words or fewer.', title: 'Recorder test' },
    });
    const id = (created.body as { id?: string } | null)?.id;
    if (id) {
      await call(w, 'conversation.turn-1', '/gemini/v1/chat/completions', {
        body: { conversation_id: id, messages: [{ role: 'user', content: 'My name is Asha. Remember it.' }] },
        timeoutMs: 930_000,
      });
      await call(w, 'conversation.turn-2', '/gemini/v1/chat/completions', {
        body: { conversation_id: id, messages: [{ role: 'user', content: 'What is my name?' }] },
        timeoutMs: 930_000,
      });
      await call(w, 'conversation.get', `/gemini/v1/conversations/${id}`);
      await call(w, 'conversation.list', '/gemini/v1/conversations?limit=3');
      await call(w, 'conversation.delete', `/gemini/v1/conversations/${id}`, { method: 'DELETE' });
      await call(w, 'conversation.gone', '/gemini/v1/chat/completions', {
        body: { conversation_id: id, messages: [{ role: 'user', content: 'still there?' }] },
      });
    }
  }

  if (wants(w, 'image')) {
    const image = await call(w, 'image', '/gemini/v1/image', {
      body: { prompt: 'A single red paper boat on a still grey pond, top-down, soft light. One image.', model: 'gemini-pro' },
      timeoutMs: 660_000,
    });
    const asset = ((image.body as { assets?: { url: string; kind?: string }[] } | null)?.assets ?? []).find(
      (entry) => (entry.kind ?? 'image') === 'image',
    );
    if (asset) await fetchAsset(w, 'image', asset.url);
  }

  if (wants(w, 'music')) {
    const music = await call(w, 'music', '/gemini/v1/music', {
      body: {
        prompt: 'A slow lo-fi beat, warm tape saturation, soft piano, no vocals.',
        pro: false,
        download_type: 'audio',
      },
      timeoutMs: 950_000,
    });
    const asset = ((music.body as { assets?: { url: string; kind?: string }[] } | null)?.assets ?? []).find(
      (entry) => entry.kind === 'audio',
    );
    if (asset) await fetchAsset(w, 'music', asset.url);
  }

  if (wants(w, 'video')) {
    const submitted = await call(w, 'video', '/gemini/v1/video', {
      body: { prompt: 'A paper boat drifting down a rain gutter, close up.', model: 'gemini-3-video' },
    });
    const id = (submitted.body as { id?: string } | null)?.id;
    if (id) await pollJob(w, 'video', '/gemini/v1/video', id, 15 * 60_000);
  }

  if (wants(w, 'research')) {
    const submitted = await call(w, 'research', '/gemini/v1/research', {
      body: { prompt: 'What changed in the EU battery passport rules in 2026? Two paragraphs.', timeout: 300 },
    });
    const id = (submitted.body as { id?: string } | null)?.id;
    if (id) await pollJob(w, 'research', '/gemini/v1/research', id, 8 * 60_000);
  }
}

async function recordChatgpt(): Promise<void> {
  const w = 'chatgpt';
  if (!wants(w, 'read')) return;
  console.log('\n# chatgpt');
  await call(w, 'accounts', '/chatgpt/v1/accounts');
  await call(w, 'models', '/chatgpt/v1/models');
  if (wants(w, 'chat')) {
    await call(w, 'chat', '/chatgpt/v1/chat/completions', {
      body: { messages: [{ role: 'user', content: 'Reply with the single word PONG.' }] },
      timeoutMs: 330_000,
    });
    await call(w, 'chat.web-search', '/chatgpt/v1/chat/completions', {
      body: { messages: [{ role: 'user', content: 'What is the current version of Node.js LTS? One line with a source.' }], web_search: true },
      timeoutMs: 330_000,
    });
    await call(w, 'search', '/chatgpt/v1/search', {
      body: { query: 'latest stable Python release' },
      timeoutMs: 330_000,
    });
    const created = await call(w, 'conversation.create', '/chatgpt/v1/conversations', {
      body: { system: 'Answer in five words or fewer.' },
    });
    const id = (created.body as { id?: string } | null)?.id;
    if (id) {
      await call(w, 'conversation.turn-1', '/chatgpt/v1/chat/completions', {
        body: { conversation_id: id, messages: [{ role: 'user', content: 'My favourite colour is teal.' }] },
        timeoutMs: 330_000,
      });
      await call(w, 'conversation.turn-2', '/chatgpt/v1/chat/completions', {
        body: { conversation_id: id, messages: [{ role: 'user', content: 'What is my favourite colour?' }] },
        timeoutMs: 330_000,
      });
      await call(w, 'conversation.delete', `/chatgpt/v1/conversations/${id}`, { method: 'DELETE' });
    }
  }
  if (wants(w, 'image')) {
    const image = await call(w, 'image', '/chatgpt/v1/images/generations', {
      body: { prompt: 'A single red paper boat on a still grey pond, top-down, soft light.' },
      timeoutMs: 660_000,
    });
    const asset = (image.body as { data?: { url: string }[] } | null)?.data?.[0];
    if (asset) await fetchAsset(w, 'image', asset.url);
  }
}

async function recordQwen(): Promise<void> {
  const w = 'qwen';
  if (!wants(w, 'read')) return;
  console.log('\n# qwen (expected: signed out)');
  await call(w, 'models', '/qwen/v1/models');
  await call(w, 'accounts', '/qwen/v1/accounts');
  if (wants(w, 'chat')) {
    await call(w, 'chat', '/qwen/v1/chat/completions', {
      body: { messages: [{ role: 'user', content: 'Reply with the single word PONG.' }] },
      timeoutMs: 330_000,
    });
    await call(w, 'search', '/qwen/v1/search', { body: { query: 'latest stable Python release' }, timeoutMs: 330_000 });
  }
  if (wants(w, 'video')) {
    const submitted = await call(w, 'video', '/qwen/v1/video', { body: { prompt: 'A paper boat on a pond.' } });
    const id = (submitted.body as { id?: string } | null)?.id;
    if (id) await pollJob(w, 'video', '/qwen/v1/video', id, 15 * 60_000);
  }
  if (wants(w, 'image')) {
    await call(w, 'image', '/qwen/v1/images/generations', { body: { prompt: 'A red paper boat.' }, timeoutMs: 660_000 });
  }
}

async function recordFlow(): Promise<void> {
  const w = 'flow';
  if (!wants(w, 'read')) return;
  console.log('\n# flow');
  await call(w, 'accounts', '/flow/v1/accounts');
  await call(w, 'video.unknown-job', '/flow/v1/video/no-such-job');
  await call(w, 'video.bad-params', '/flow/v1/video', {
    body: { prompt: 'x', duration: 7, output_count: 1, mode: 'direct' },
  });
  if (wants(w, 'options')) {
    await call(w, 'options', '/flow/v1/options', { timeoutMs: 400_000 });
  }
  if (wants(w, 'image')) {
    const image = await call(w, 'image', '/flow/v1/images/generations', {
      body: {
        prompt: 'Generate a single still image, not a video: a red paper boat on a still grey pond, top-down, soft light.',
        aspect_ratio: '9:16',
        output_count: 1,
      },
      timeoutMs: 660_000,
    });
    const asset = (image.body as { data?: { url: string }[] } | null)?.data?.[0];
    if (asset) await fetchAsset(w, 'image', asset.url);
  }
  if (wants(w, 'video')) {
    const submitted = await call(w, 'video', '/flow/v1/video', {
      body: {
        prompt: 'A paper boat drifting down a rain gutter, close up, slow push in.',
        mode: 'direct',
        duration: 4,
        resolution: '360p',
        aspect_ratio: '16:9',
        output_count: 1,
      },
    });
    const id = (submitted.body as { id?: string } | null)?.id;
    if (id) {
      const finished = await pollJob(w, 'video', '/flow/v1/video', id, 15 * 60_000);
      const asset = (finished.body as { assets?: { url: string }[] } | null)?.assets?.[0];
      if (asset) await fetchAsset(w, 'video', asset.url);
    }
  }
}

console.log(`Recording against ${BASE} (${KEY ? 'keyed' : 'no key'}) → ${FIXTURES}`);
await mkdir(FIXTURES, { recursive: true });
await recordGatewayLevel();
// Providers are independent on the gateway (§A6), so they are recorded side
// by side — the gateway's own per-provider slots serialise what must be.
await Promise.all([recordGemini(), recordChatgpt(), recordQwen(), recordFlow()]);

let gatewayCommit = 'unknown';
try {
  gatewayCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: GATEWAY_REPO, encoding: 'utf8' }).trim();
} catch {
  /* not a checkout */
}
await writeFile(
  join(FIXTURES, '_meta.json'),
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      baseUrl: BASE,
      gatewayCommit,
      totalMs: Date.now() - startedAll,
      routes: recorded,
    },
    null,
    2,
  ) + '\n',
  'utf8',
);
console.log(`\nRecorded ${recorded.length} calls in ${Math.round((Date.now() - startedAll) / 1000)} s.`);
for (const entry of recorded) {
  console.log(`  ${String(entry.status).padStart(3)} ${entry.code ?? ''}`.padEnd(24) + `${entry.method} ${entry.path}  ${entry.durationMs} ms`);
}
