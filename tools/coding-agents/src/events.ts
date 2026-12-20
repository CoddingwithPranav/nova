/**
 * Reading what the agent CLIs print (docs/coding-agents.md).
 *
 * Both write one JSON object per line when asked. Pure, and lenient: a line
 * that is not JSON is the CLI's own chatter (a warning, a banner) and is kept
 * as a log line, never an error — the exit code and the final event decide
 * how the run went.
 */

export interface AgentProgress {
  /** Set as soon as the CLI names its session, so a retry can resume it. */
  sessionId?: string;
  /** A short line for the progress bar and the job log. */
  note?: string;
  /** The final answer, when this event carries it. */
  result?: string;
  isError?: boolean;
  costUsd?: number;
  turns?: number;
  /** An error the CLI reported as an event. */
  error?: string;
}

function parse(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const short = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Claude Code's `--output-format stream-json`: `system/init` names the
 * session, `assistant` messages carry text and tool calls, and `result` ends
 * the run with the answer, `is_error`, the cost and the turn count.
 */
export function claudeEvent(line: string): AgentProgress | null {
  const event = parse(line);
  if (!event) return null;
  const out: AgentProgress = {};
  if (typeof event['session_id'] === 'string') out.sessionId = event['session_id'];
  const type = event['type'];
  if (type === 'assistant') {
    const message = event['message'] as { content?: unknown } | undefined;
    const content = Array.isArray(message?.content) ? (message.content as Record<string, unknown>[]) : [];
    for (const part of content) {
      if (part['type'] === 'tool_use') {
        const input = (part['input'] ?? {}) as Record<string, unknown>;
        const target = input['command'] ?? input['file_path'] ?? input['path'] ?? input['pattern'] ?? input['url'] ?? '';
        out.note = short(`${String(part['name'] ?? 'tool')} ${String(target)}`);
      } else if (part['type'] === 'text' && typeof part['text'] === 'string' && part['text'].trim()) {
        out.note = short(part['text']);
      }
    }
  } else if (type === 'result') {
    if (typeof event['result'] === 'string') out.result = event['result'];
    out.isError = event['is_error'] === true || (typeof event['subtype'] === 'string' && event['subtype'] !== 'success');
    if (typeof event['total_cost_usd'] === 'number') out.costUsd = event['total_cost_usd'];
    if (typeof event['num_turns'] === 'number') out.turns = event['num_turns'];
    if (out.isError && !out.result) out.error = String(event['subtype'] ?? 'error');
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * `codex exec --json`: `thread.started` names the session (`thread_id`),
 * `item.completed` carries the agent's messages, its commands and file
 * changes, `turn.completed` the usage, and `error` / `turn.failed` a failure.
 */
export function codexEvent(line: string): AgentProgress | null {
  const event = parse(line);
  if (!event) return null;
  const out: AgentProgress = {};
  const type = String(event['type'] ?? '');
  if (type === 'thread.started' && typeof event['thread_id'] === 'string') out.sessionId = event['thread_id'];
  if (type === 'item.completed' || type === 'item.started') {
    const item = (event['item'] ?? {}) as Record<string, unknown>;
    const kind = String(item['type'] ?? item['item_type'] ?? '');
    if (kind === 'agent_message' && typeof item['text'] === 'string') {
      out.note = short(item['text']);
      if (type === 'item.completed') out.result = item['text'];
    } else if (kind === 'command_execution' && typeof item['command'] === 'string') {
      out.note = short(`$ ${item['command']}`);
    } else if (kind === 'file_change') {
      const changes = Array.isArray(item['changes']) ? (item['changes'] as Record<string, unknown>[]) : [];
      out.note = short(`edited ${changes.map((change) => String(change['path'] ?? '')).join(', ') || 'files'}`);
    } else if (kind === 'reasoning' && typeof item['text'] === 'string') {
      out.note = short(item['text']);
    }
  }
  if (type === 'error' || type === 'turn.failed') {
    const error = (event['error'] ?? {}) as Record<string, unknown>;
    out.error = String(event['message'] ?? error['message'] ?? 'Codex reported an error');
    out.isError = true;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export type AgentFailure =
  | { kind: 'signed-out'; message: string }
  | { kind: 'usage-limit'; message: string; retryAfterMs: number }
  | { kind: 'other'; message: string };

/**
 * What a failed run's output says went wrong. A signed-out account needs a
 * person; a spent usage window needs only time, and says how much when it can.
 */
export function classifyFailure(text: string, now = Date.now()): AgentFailure {
  const flat = text.replace(/\s+/g, ' ');
  if (/usage limit|rate limit|limit reached|hit your usage|too many requests|429/i.test(flat)) {
    return { kind: 'usage-limit', message: short(flat.match(/[^.|]*(?:usage limit|limit reached|hit your usage|rate limit)[^.|]*/i)?.[0] ?? flat, 300), retryAfterMs: retryAfter(flat, now) };
  }
  if (/invalid api key|oauth token has expired|token (?:has )?expired|please run \/login|not logged in|authentication[_ ]error|unauthori[sz]ed|\b401\b|refresh token|sign in again|log ?in again/i.test(flat)) {
    return { kind: 'signed-out', message: short(flat, 300) };
  }
  return { kind: 'other', message: short(flat, 500) };
}

/**
 * When a spent window reopens, if the CLI said: Claude prints a Unix time
 * after a `|`; Codex says "try again at 10:40 PM" (captured,
 * `fixtures/codex-usage-limit.jsonl`) — a clock time in the sandbox's zone,
 * which is UTC — or "try again in 2 hours 13 minutes". Otherwise half an hour.
 */
export function retryAfter(text: string, now = Date.now()): number {
  const epoch = /limit reached\|(\d{10})/i.exec(text)?.[1];
  if (epoch) return Math.max(60_000, Number(epoch) * 1000 - now);
  const clock = /try again at (\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(text);
  if (clock) {
    let hour = Number(clock[1]) % 12;
    if (!clock[3]) hour = Number(clock[1]);
    else if (clock[3].toUpperCase() === 'PM') hour += 12;
    const at = new Date(now);
    at.setUTCHours(hour, Number(clock[2]), 0, 0);
    if (at.getTime() <= now) at.setUTCDate(at.getUTCDate() + 1);
    return Math.max(60_000, at.getTime() - now);
  }
  const hours = /(\d+)\s*(?:hours?|h)\b/i.exec(text)?.[1];
  const minutes = /(\d+)\s*(?:minutes?|mins?|m)\b/i.exec(text)?.[1];
  if (/try again in|resets in/i.test(text) && (hours || minutes)) {
    return Math.max(60_000, (Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60_000);
  }
  return 30 * 60_000;
}

/** What the agent said to serve, from `.lab/preview.json`. */
export interface PreviewPlan {
  port: number;
  command?: string;
  cwd?: string;
}

export function previewPlan(json: string | null, hasOutIndex: boolean): PreviewPlan | null {
  if (json) {
    try {
      const plan = JSON.parse(json) as Record<string, unknown>;
      const port = Number(plan['port'] ?? 8080);
      const cwd = typeof plan['cwd'] === 'string' ? plan['cwd'].replace(/^\/?workspace\/?/, '').replace(/^\/+/, '') : undefined;
      if (typeof plan['static'] === 'string') {
        const dir = plan['static'].replace(/^\/?workspace\/?/, '').replace(/^\/+/, '');
        return { port: 8080, command: 'python3 -m http.server 8080 --bind 0.0.0.0', ...(dir ? { cwd: dir } : {}) };
      }
      if (typeof plan['command'] === 'string' && plan['command'].trim() && Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return { port, command: plan['command'].trim(), ...(cwd ? { cwd } : {}) };
      }
    } catch {
      // A malformed plan falls through to the out/ default below.
    }
  }
  return hasOutIndex ? { port: 8080, command: 'python3 -m http.server 8080 --bind 0.0.0.0', cwd: 'out' } : null;
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function typeOf(path: string): { mimeType: string; kind: 'IMAGE' | 'VIDEO' | 'AUDIO' | 'TEXT' | 'JSON' | 'OTHER' } {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  const mimeType = TYPES[extension] ?? 'application/octet-stream';
  const kind = mimeType.startsWith('image/') ? 'IMAGE' : mimeType.startsWith('video/') ? 'VIDEO' : mimeType.startsWith('audio/') ? 'AUDIO' : mimeType === 'application/json' ? 'JSON' : mimeType.startsWith('text/') ? 'TEXT' : 'OTHER';
  return { mimeType, kind };
}
