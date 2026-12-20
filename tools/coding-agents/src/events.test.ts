import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { claudeSpec, codexSpec } from './index.js';
import { classifyFailure, claudeEvent, codexEvent, previewPlan, retryAfter, typeOf } from './events.js';

/** Captured from the real CLIs (Claude Code 2.1.280, codex-cli 0.155.1), trimmed of hook chatter. */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean);

describe('Claude Code stream-json (captured)', () => {
  const events = fixture('claude-stream.jsonl').map(claudeEvent).filter((event) => event !== null);

  it('reads the preset session id from the first event', () => {
    expect(events[0]!.sessionId).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('reads the answer, the cost and the turns from the result, and calls it a success', () => {
    const result = events.find((event) => event.result !== undefined)!;
    expect(result).toMatchObject({ result: 'ok', isError: false, turns: 1 });
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it('names a tool call for the progress bar', () => {
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm install' } }] } });
    expect(claudeEvent(line)?.note).toBe('Bash npm install');
  });

  it('treats a non-success result as an error even when is_error is absent', () => {
    expect(claudeEvent('{"type":"result","subtype":"error_max_turns"}')).toMatchObject({ isError: true, error: 'error_max_turns' });
  });
});

describe('codex exec --json (captured)', () => {
  const events = fixture('codex-usage-limit.jsonl').map(codexEvent).filter((event) => event !== null);

  it('reads the thread id as the session', () => {
    expect(events[0]!.sessionId).toBe('01a0dea0-fe45-70b3-b036-60370bc73463');
  });

  it('reads a usage limit as an error, and classifies it with the clock time it names', () => {
    const error = events.find((event) => event.error)!.error!;
    const failure = classifyFailure(error, Date.UTC(2026, 8, 26, 21, 0));
    expect(failure.kind).toBe('usage-limit');
    // 10:40 PM in the sandbox's UTC, from 21:00 UTC: 100 minutes.
    expect(failure.kind === 'usage-limit' && failure.retryAfterMs).toBe(100 * 60_000);
  });

  it('reads the agent message and command items', () => {
    expect(codexEvent('{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Built it."}}')).toMatchObject({ result: 'Built it.' });
    expect(codexEvent('{"type":"item.started","item":{"type":"command_execution","command":"npm test"}}')?.note).toBe('$ npm test');
  });
});

describe('classifyFailure', () => {
  it('knows a signed-out account', () => {
    expect(classifyFailure('Invalid API key · Please run /login').kind).toBe('signed-out');
    expect(classifyFailure('OAuth token has expired. Please obtain a new token').kind).toBe('signed-out');
  });

  it('leaves anything else alone', () => {
    expect(classifyFailure('npm ERR! code ENOENT').kind).toBe('other');
  });
});

describe('retryAfter', () => {
  const now = Date.UTC(2026, 8, 26, 12, 0);
  it('reads Claude’s epoch, Codex’s duration, and the next day when the clock time has passed', () => {
    expect(retryAfter(`Claude AI usage limit reached|${Math.floor(now / 1000) + 3600}`, now)).toBe(3600_000);
    expect(retryAfter('try again in 2 hours 13 minutes', now)).toBe(133 * 60_000);
    expect(retryAfter('try again at 9:00 AM', now)).toBe(21 * 3600_000);
    expect(retryAfter('something else', now)).toBe(30 * 60_000);
  });
});

describe('previewPlan', () => {
  it('serves a static folder, a declared server, or out/ by default', () => {
    expect(previewPlan('{"static": "/workspace/dist"}', false)).toMatchObject({ port: 8080, cwd: 'dist' });
    expect(previewPlan('{"command": "npm run dev", "port": 5173, "cwd": "app"}', false)).toEqual({ port: 5173, command: 'npm run dev', cwd: 'app' });
    expect(previewPlan(null, true)).toMatchObject({ cwd: 'out' });
    expect(previewPlan('{"command": "x", "port": 80}', false)).toBeNull();
    expect(previewPlan('not json', false)).toBeNull();
  });
});

describe('command lines', () => {
  it('presets Claude’s session and resumes by id', () => {
    const fresh = claudeSpec.command({ prompt: 'p', resume: null, sessionId: 's-1' });
    expect(fresh.slice(0, 3)).toEqual(['claude', '-p', 'p']);
    expect(fresh).toContain('--dangerously-skip-permissions');
    expect(fresh.slice(-2)).toEqual(['--session-id', 's-1']);
    expect(claudeSpec.command({ prompt: 'p', resume: 's-0', sessionId: 's-0' }).slice(-2)).toEqual(['--resume', 's-0']);
  });

  it('runs Codex with the brief leading the task, and resumes with exec resume', () => {
    const fresh = codexSpec.command({ prompt: 'build it', model: 'gpt-5', resume: null, sessionId: 'x' });
    expect(fresh.slice(0, 3)).toEqual(['codex', 'exec', '--json']);
    expect(fresh).toEqual(expect.arrayContaining(['-m', 'gpt-5', '-C', '/workspace', '--skip-git-repo-check']));
    expect(fresh.at(-1)).toMatch(/There is no person watching[\s\S]*The task:\nbuild it$/);
    expect(codexSpec.command({ prompt: 'more', resume: 't-1', sessionId: 'x' }).slice(0, 4)).toEqual(['codex', 'exec', 'resume', 't-1']);
  });
});

describe('typeOf', () => {
  it('names deliverables by extension', () => {
    expect(typeOf('out/index.html')).toEqual({ mimeType: 'text/html; charset=utf-8', kind: 'TEXT' });
    expect(typeOf('out/cover.PNG')).toEqual({ mimeType: 'image/png', kind: 'IMAGE' });
    expect(typeOf('out/book.pdf').kind).toBe('OTHER');
  });
});
