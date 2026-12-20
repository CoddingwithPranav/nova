import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { gatewayDocument, gatewayPaths } from './contract.js';
import { classifyFailure, parseFailure } from './errors.js';
import { assetsOf, pickAsset, type GatewayVideoJob } from './jobs.js';
import type { WrapperPrefix } from './gateway.js';

/**
 * The recorded gateway answers, replayed against the document and the
 * classifier.
 *
 * `pnpm gateway:record` wrote these from a live gateway (see `_meta.json`
 * for when, and which gateway commit). Two things are asserted about every
 * one of them, and both catch a drift the unit tests cannot:
 *
 * - A **2xx** body carries every property its route's response schema
 *   declares — so a field a node reads (`assets`, `conversation_id`,
 *   `report`) that the gateway quietly stopped sending fails here, not in a
 *   run that reports success with an empty output.
 * - An **error** body classifies the way the guide's table says it should:
 *   `signed_out` and a bad key are permanent, `busy` is transient, a lost job
 *   is a 404 — and a Gemini "try again" on a media route is transient.
 *
 * The fixtures are sanitised on the way in and checked again here: no key,
 * no e-mail, no home directory.
 */

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

interface Fixture {
  file: string;
  wrapper: string;
  name: string;
  request: { method: string; path: string; body: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown } | null;
  error?: string;
}

function loadFixtures(): Fixture[] {
  const out: Fixture[] = [];
  for (const wrapper of readdirSync(FIXTURES, { withFileTypes: true })) {
    if (!wrapper.isDirectory()) continue;
    for (const file of readdirSync(join(FIXTURES, wrapper.name))) {
      if (!file.endsWith('.json')) continue;
      const data = JSON.parse(readFileSync(join(FIXTURES, wrapper.name, file), 'utf8')) as Omit<
        Fixture,
        'file' | 'wrapper' | 'name'
      >;
      out.push({ ...data, file: `${wrapper.name}/${file}`, wrapper: wrapper.name, name: file.replace(/\.json$/, '') });
    }
  }
  return out;
}

const fixtures = loadFixtures();
const meta = JSON.parse(readFileSync(join(FIXTURES, '_meta.json'), 'utf8')) as {
  recordedAt: string;
  gatewayCommit: string;
  routes: unknown[];
};

/** `/flow/v1/video/abc` → the document's `/flow/v1/video/{job_id}`. */
function templatePath(path: string): string | null {
  const bare = path.split('?')[0] ?? path;
  if (gatewayPaths().includes(bare)) return bare;
  const segments = bare.split('/');
  return (
    gatewayPaths().find((candidate) => {
      const parts = candidate.split('/');
      if (parts.length !== segments.length) return false;
      return parts.every((part, index) => part.startsWith('{') || part === segments[index]);
    }) ?? null
  );
}

function schemaFor(path: string, method: string, status: number) {
  const item = gatewayDocument().paths[path];
  const operation = item?.[method.toLowerCase() as 'get' | 'post' | 'delete'];
  const response = operation?.responses[String(status)];
  const schema = response?.content?.['application/json']?.schema;
  if (!schema) return null;
  return dereference(schema);
}

type Schema = { $ref?: string; properties?: Record<string, Schema>; required?: string[]; anyOf?: Schema[]; type?: string };

function dereference(schema: Schema): Schema {
  if (!schema.$ref) return schema;
  const name = schema.$ref.split('/').pop() ?? '';
  const target = (gatewayDocument().components.schemas as Record<string, Schema>)[name];
  if (!target) throw new Error(`no schema ${name}`);
  return dereference(target);
}

describe('the recorded fixtures', () => {
  it('exist, and say when and against which gateway they were recorded', () => {
    // Down from 60+ when the chat routes and Google AI Mode left (2026-09-19);
    // the number is a floor against an empty directory, not a target.
    expect(fixtures.length).toBeGreaterThan(45);
    expect(meta.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(meta.gatewayCommit).toMatch(/^[0-9a-f]{7,}$/);
  });

  it('carry no secret, e-mail or home directory', () => {
    for (const fixture of fixtures) {
      const text = JSON.stringify(fixture);
      expect(text, fixture.file).not.toMatch(/\/home\/(?!<user>)/);
      expect(text.replace(/<email>/g, ''), fixture.file).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
      // The gateway's own help text names the header; a *value* would be hex.
      expect(text, fixture.file).not.toMatch(/x-api-key["']?\s*[:=]\s*["']?[0-9a-f]{16,}/i);
    }
  });

  it.each(fixtures.filter((f) => f.response && f.response.status < 300 && templatePath(f.request.path)).map((f) => [f.file, f] as const))(
    '%s has every property its response schema declares',
    (_file, fixture) => {
      const path = templatePath(fixture.request.path)!;
      const schema = schemaFor(path, fixture.request.method, fixture.response!.status);
      if (!schema) return; // a file route, or a status the document does not describe
      const body = fixture.response!.body as Record<string, unknown>;
      // A 2xx list (`/v1/models` on Gemini) is an array; nothing to check by key.
      if (Array.isArray(body)) return;
      for (const property of schema.required ?? []) {
        expect(body, `${fixture.file} is missing "${property}"`).toHaveProperty(property);
      }
      // And nothing the nodes read is absent even when optional in the document.
      for (const property of Object.keys(schema.properties ?? {})) {
        if (['id', 'status', 'assets', 'result', 'choices', 'conversation_id', 'account', 'report', 'data'].includes(property)) {
          expect(body, `${fixture.file} lacks "${property}"`).toHaveProperty(property);
        }
      }
    },
  );

  it('recorded a completed job on every video provider, with a clip the node would pick', () => {
    for (const wrapper of ['flow', 'qwen', 'gemini'] as const) {
      const fixture = fixtures.find((f) => f.wrapper === wrapper && f.name === 'video.poll-last');
      expect(fixture, wrapper).toBeDefined();
      const job = fixture!.response!.body as GatewayVideoJob;
      expect(job.status, wrapper).toBe('completed');
      const asset = pickAsset(assetsOf(job), 'video');
      expect(asset?.url, wrapper).toMatch(/^\/files\/.+\.mp4$/);
      // Gemini also returns the poster frame; the picked one must not be it.
      expect(asset?.kind ?? 'video').not.toMatch(/thumbnail/);
    }
  });

  it('recorded a stored conversation remembering its first turn, on every chat provider that has one', () => {
    for (const wrapper of ['gemini', 'chatgpt']) {
      const turn = fixtures.find((f) => f.wrapper === wrapper && f.name === 'conversation.turn-2');
      expect(turn, wrapper).toBeDefined();
      const body = turn!.response!.body as { conversation_id?: string; choices: { message: { content: string } }[] };
      expect(body.conversation_id, wrapper).toMatch(/^conv_/);
      expect(body.choices[0]?.message.content.toLowerCase(), wrapper).toMatch(/asha|teal/);
    }
  });

  it('recorded a deep research report, in `report`, with sources', () => {
    const fixture = fixtures.find((f) => f.wrapper === 'gemini' && f.name === 'research.poll-last');
    const job = fixture!.response!.body as { status: string; report?: string; sources?: unknown[]; title?: string };
    expect(job.status).toBe('completed');
    expect(job.report?.length).toBeGreaterThan(500);
    expect(job.title).toBeTruthy();
    expect(job.sources?.length).toBeGreaterThan(0);
  });

  it("reports Flow's composer options in the shape the dropdowns read", () => {
    const fixture = fixtures.find((f) => f.wrapper === 'flow' && f.name === 'options');
    const body = fixture!.response!.body as { video: Record<string, { options: string[]; selected: string | null }>; image: Record<string, { options: string[] }> };
    expect(Object.keys(body.video)).toEqual(expect.arrayContaining(['duration', 'resolution', 'aspect_ratio', 'output_count']));
    expect(body.video['aspect_ratio']!.options).toEqual(['16:9', '9:16']);
    expect(body.image['aspect_ratio']!.options.length).toBeGreaterThanOrEqual(4);
  });
});

describe('every recorded error classifies the way the guide says', () => {
  const expected: Record<string, 'permanent' | 'transient'> = {
    'gateway/bad-key': 'permanent',
    'gateway/no-key': 'permanent',
    'gateway/bad-key.openai-shape': 'permanent',
    'gateway/unknown-service': 'permanent',
    'gemini/generate.bad-model': 'permanent',
    'gemini/chat.bad-model': 'permanent',
    'gemini/chat.image-part': 'permanent',
    'gemini/conversation.gone': 'permanent',
    'gemini/video.unknown-job': 'permanent',
    'flow/video.unknown-job': 'permanent',
    'flow/video.bad-params': 'permanent',
    'qwen/accounts': 'permanent',
    // Gemini's own "try again" on a quota-bound route: transient, and the
    // node walks the other accounts before reporting it.
    'gemini/music': 'transient',
  };

  it.each(Object.entries(expected))('%s → %s', (file, kind) => {
    const fixture = fixtures.find((f) => f.file === `${file}.json`);
    expect(fixture, file).toBeDefined();
    expect(fixture!.response!.status, file).toBeGreaterThanOrEqual(400);
    const failure = parseFailure(fixture!.response!.status, fixture!.response!.headers, JSON.stringify(fixture!.response!.body));
    const [wrapper] = fixture!.request.path.replace(/^\//, '').split('/');
    const error = classifyFailure(failure, {
      wrapper: (['gemini', 'flow', 'qwen', 'chatgpt', 'google-ai-mode'].includes(wrapper!) ? wrapper : 'gemini') as WrapperPrefix,
      path: fixture!.request.path.replace(`/${wrapper}`, ''),
      baseUrl: 'http://gw:8000',
    });
    expect(error, `${file}: ${error.message}`).toBeInstanceOf(kind === 'permanent' ? ToolPermanentError : ToolTransientError);
  });

  it('reads the code the OpenAI-shaped routes send, and the plain detail the others send', () => {
    const openai = fixtures.find((f) => f.file === 'gateway/bad-key.openai-shape.json')!;
    expect(parseFailure(401, {}, JSON.stringify(openai.response!.body)).code).toBe('invalid_api_key');
    const plain = fixtures.find((f) => f.file === 'gateway/bad-key.json')!;
    expect(parseFailure(401, {}, JSON.stringify(plain.response!.body)).code).toBe('invalid_api_key');
    const gone = fixtures.find((f) => f.file === 'gemini/conversation.gone.json')!;
    expect(parseFailure(404, {}, JSON.stringify(gone.response!.body)).code).toBe('conversation_not_found');
  });
});
