import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { McpCachedTool } from '@homelab/shared';
import { cleanSchema } from './schema.js';
import { defaultPolicy, effectivePolicy, mergePolicy } from './policy.js';
import { exposedName, MAX_TOOL_NAME, routeTable, slug } from './names.js';
import { MAX_RESULT_CHARS, resultForModel } from './result.js';
import { httpStatusOf, isUnauthorized } from './connect.js';
import { LabOAuthProvider, type OAuthState } from './oauth.js';

/** Captured from the live servers on 2026-09-26 — `tools/list`, verbatim. */
function fixture(name: string): McpCachedTool[] {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}-tools.json`, import.meta.url), 'utf8')) as McpCachedTool[];
}

describe('exposedName', () => {
  it('folds a server and tool into one function-safe name', () => {
    expect(exposedName('DeepWiki', 'ask_wiki_question')).toBe('mcp_deepwiki_ask_wiki_question');
    expect(exposedName('Context 7', 'resolve-library-id')).toBe('mcp_context_7_resolve_library_id');
    expect(exposedName('gh', 'repos/create.issue')).toBe('mcp_gh_repos_create_issue');
  });

  it('keeps every name inside the limit, and two long names apart', () => {
    const a = exposedName('server', `${'x'.repeat(80)}_alpha`);
    const b = exposedName('server', `${'x'.repeat(80)}_beta`);
    expect(a.length).toBeLessThanOrEqual(MAX_TOOL_NAME);
    expect(b.length).toBeLessThanOrEqual(MAX_TOOL_NAME);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[a-z0-9_]+$/);
  });

  it('never produces an empty segment', () => {
    expect(slug('!!!')).toBe('x');
  });

  it('names every captured tool validly', () => {
    for (const server of ['deepwiki', 'context7', 'huggingface']) {
      for (const tool of fixture(server)) {
        expect(exposedName(server, tool.name)).toMatch(/^mcp_[a-z0-9_]{1,60}$/);
      }
    }
  });
});

describe('routeTable', () => {
  const route = (exposedAs: string, tool: string) => ({
    exposedAs,
    serverId: 's1',
    serverName: 'S',
    tool,
    title: tool,
  });

  it('drops both sides of a collision, and anything shadowing a meta-tool', () => {
    const { routes, collisions } = routeTable(
      [route('mcp_s_a', 'a'), route('mcp_s_b', 'b.'), route('mcp_s_b', 'b-'), route('run_tool', 'x')],
      new Set(['run_tool']),
    );
    expect([...routes.keys()]).toEqual(['mcp_s_a']);
    expect(collisions.sort()).toEqual(['mcp_s_b', 'run_tool']);
  });
});

describe('policy', () => {
  it('lets a read-only tool run and makes everything else ask', () => {
    expect(defaultPolicy({ annotations: { readOnlyHint: true } })).toBe('auto');
    expect(defaultPolicy({ annotations: { readOnlyHint: false } })).toBe('ask');
    expect(defaultPolicy({})).toBe('ask');
  });

  it('asks when a server contradicts itself', () => {
    expect(defaultPolicy({ annotations: { readOnlyHint: true, destructiveHint: true } })).toBe('ask');
  });

  it('reads the captured annotations the way a server meant them', () => {
    // Hugging Face marks every tool read-only; DeepWiki marks nothing.
    expect(fixture('huggingface').map(defaultPolicy)).toEqual(['auto', 'auto', 'auto', 'auto']);
    expect(fixture('deepwiki').map(defaultPolicy)).toEqual(['ask', 'ask', 'ask']);
  });

  it('prefers the operator over the annotations', () => {
    expect(effectivePolicy({ name: 't', annotations: { readOnlyHint: true } }, { t: 'off' })).toBe('off');
  });

  it("applies '*' then the named exceptions", () => {
    const merged = mergePolicy({ a: 'auto' }, { '*': 'off', b: 'ask' }, [{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    expect(merged).toEqual({ a: 'off', b: 'ask', c: 'off' });
  });
});

describe('cleanSchema', () => {
  it('inlines local references and drops the metadata keys', () => {
    const cleaned = cleanSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      $defs: { Repo: { type: 'object', properties: { owner: { type: 'string' } } } },
      properties: { repo: { $ref: '#/$defs/Repo', description: 'Which repository' } },
    });
    expect(cleaned).toEqual({
      type: 'object',
      properties: {
        repo: { type: 'object', properties: { owner: { type: 'string' } }, description: 'Which repository' },
      },
    });
  });

  it('turns the nullable spellings into the plain type', () => {
    const cleaned = cleanSchema({
      type: 'object',
      properties: {
        a: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'A' },
        b: { type: ['integer', 'null'] },
      },
    });
    expect(cleaned['properties']).toEqual({ a: { type: 'string', description: 'A' }, b: { type: 'integer' } });
  });

  it('stops on a recursive schema instead of looping', () => {
    const cleaned = cleanSchema({
      type: 'object',
      definitions: { Node: { type: 'object', properties: { next: { $ref: '#/definitions/Node' } } } },
      properties: { root: { $ref: '#/definitions/Node' } },
    });
    expect(JSON.stringify(cleaned).length).toBeLessThan(5_000);
  });

  it('gives a tool with no parameters an empty object', () => {
    expect(cleanSchema(undefined)).toEqual({ type: 'object', properties: {} });
    expect(cleanSchema({ properties: {} })).toEqual({ type: 'object', properties: {} });
  });

  it('keeps a real union, which is a shape and not an optional', () => {
    const [ask] = fixture('deepwiki');
    const cleaned = cleanSchema(ask!.inputSchema);
    expect((cleaned['properties'] as Record<string, { anyOf?: unknown[] }>)['repoName']?.anyOf).toHaveLength(2);
    expect(cleaned['required']).toEqual(['repoName', 'question']);
  });
});

describe('resultForModel', () => {
  it('marks the result untrusted and keeps its text', () => {
    expect(resultForModel('DeepWiki', { content: [{ type: 'text', text: 'hello' }] })).toEqual({
      source: 'mcp:DeepWiki',
      untrusted: true,
      content: 'hello',
    });
  });

  it('names what it did not inline', () => {
    const out = resultForModel('S', {
      content: [
        { type: 'text', text: 'see picture' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
    });
    expect(out.omitted).toEqual(['image (image/png)']);
    expect(JSON.stringify(out)).not.toContain('AAAA');
  });

  it('bounds a long answer', () => {
    const out = resultForModel('S', { content: [{ type: 'text', text: 'x'.repeat(MAX_RESULT_CHARS * 2) }] });
    expect(out.truncated).toBe(true);
    expect(out.content!.length).toBeLessThan(MAX_RESULT_CHARS + 10);
  });

  it('reports a tool error as an error', () => {
    expect(resultForModel('S', { isError: true, content: [{ type: 'text', text: 'nope' }] }).error).toBe('nope');
  });
});

describe('isUnauthorized', () => {
  it('reads the SDK error a 401 arrives as with no auth provider', () => {
    // The shape captured from mcp.linear.app on 2026-09-26.
    const error = Object.assign(new Error('Error POSTing to endpoint: '), {
      code: 'CLIENT_HTTP_NOT_IMPLEMENTED',
      data: { status: 401, statusText: 'Unauthorized', text: '' },
    });
    expect(httpStatusOf(error)).toBe(401);
    expect(isUnauthorized(error)).toBe(true);
    expect(isUnauthorized(Object.assign(new Error('x'), { data: { status: 404 } }))).toBe(false);
  });
});

describe('LabOAuthProvider', () => {
  function memory() {
    let state: OAuthState = {};
    return {
      store: {
        read: async () => state,
        write: async (patch: Partial<OAuthState>) => {
          state = { ...state, ...patch };
        },
      },
      state: () => state,
    };
  }

  it('keeps a client registration per issuer', async () => {
    const box = memory();
    const provider = new LabOAuthProvider({ store: box.store, redirectUrl: 'https://lab/api/mcp/oauth/callback' });
    await provider.saveClientInformation({ client_id: 'one' }, { issuer: 'https://a' });
    await provider.saveClientInformation({ client_id: 'two' }, { issuer: 'https://b' });
    expect(await provider.clientInformation({ issuer: 'https://a' })).toEqual({ client_id: 'one' });
    expect(await provider.clientInformation({ issuer: 'https://c' })).toBeUndefined();
  });

  it('captures the authorize URL rather than redirecting', () => {
    const provider = new LabOAuthProvider({ store: memory().store, redirectUrl: 'https://lab/cb', state: 's1' });
    provider.redirectToAuthorization(new URL('https://auth.example/authorize?x=1'));
    expect(provider.authorizeUrl?.toString()).toBe('https://auth.example/authorize?x=1');
    expect(provider.state()).toBe('s1');
    expect(provider.clientMetadata.redirect_uris).toEqual(['https://lab/cb']);
  });

  it('says what to do when the verifier is gone', async () => {
    const provider = new LabOAuthProvider({ store: memory().store, redirectUrl: 'https://lab/cb' });
    await expect(provider.codeVerifier()).rejects.toThrow(/Authorize again/);
  });
});
