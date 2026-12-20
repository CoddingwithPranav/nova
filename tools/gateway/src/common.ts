import { z } from 'zod';
import { credential, fileReference, ToolCancelledError, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { SAFETY_HINT, type ToolHealth } from '@homelab/shared';
import { artifactAsDataUri } from '@homelab/gateway-providers';

/**
 * Shared shape for the nodes that generate through the gateway.
 *
 * The gateway is a separate server (its own repository, its own machine) that
 * owns every provider detail. These nodes are the lab's side of that seam and
 * nothing more: schema, one HTTP call, a poll, and the download into MinIO.
 */

/** Every gateway node picks its gateway the same way. */
export const gatewayCredentialField = credential('api-wrapper', {
  label: 'AI gateway',
  optional: true,
});

/**
 * A composer setting, offered as the account actually has it.
 *
 * The dropdown is fed from `GET /flow/v1/options`, which reads Flow's own
 * settings panel — so the values are this account's rather than a list written
 * down once, and the entry Flow is **currently** set to is marked. That last
 * part is what makes an unset field legible: the panel is sticky per project,
 * so "leave it alone" means whatever the last request chose, and until now
 * there was no way to see what that was without opening Flow.
 *
 * The field keeps its own `enum` as well. It is what validates a graph that
 * arrives without a gateway to ask, and what `coerceEnum` reads to turn the
 * dropdown's string back into a number.
 */
export function liveFlowSetting(optionsSource: string) {
  return {
    control: 'searchable-select' as const,
    optionsSource,
    // Scoped to the credential chosen above: the composer is a property of an
    // account, not of this tool, and two gateways are two different projects.
    optionsParams: { credentialId: 'credentialId' },
  };
}

export const promptField = (placeholder: string) =>
  ui(z.string().min(1).max(32_000).describe('What to generate'), {
    control: 'textarea',
    placeholder,
  });

export const sourceImageField = (describe: string) =>
  fileReference({ kinds: ['IMAGE'], label: 'Source image', describe });

/**
 * The file as the gateway can fetch it: a signed, expiring link to this lab's
 * artifact (streamed to the gateway's disk), else inline base64 for a clip
 * small enough — the gateway never reaches lab storage directly.
 */
export async function mediaFor(ctx: ToolContext, artifactId: string): Promise<string> {
  const link = await ctx.shareArtifact(artifactId, { ttlMs: 6 * 3_600_000 });
  if (link) return link;
  return artifactAsDataUri(ctx, artifactId);
}

/** The reference every generation node returns, matching every other tool's. */
export const fileOutputSchema = z.object({
  type: z.literal('file'),
  artifactId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  previewable: z.boolean(),
});

/**
 * Not probed.
 *
 * A health sweep that called the gateway would wake a headless Firefox on the
 * gateway machine every minute. The credential's own **Test** button checks
 * reachability when someone actually wants to know.
 */
export async function unprobedHealth(): Promise<ToolHealth> {
  return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
}

/**
 * The whole generation budget for one node.
 *
 * Flow's Veo runs take minutes; Gemini's can take longer when the account is
 * busy. The tool's own `timeoutMs` is the outer bound and this is the poll
 * deadline inside it, so a node reports a useful message rather than being
 * killed mid-poll.
 */
export const GENERATION_TIMEOUT_MS = 5 * 60_000;
export const TOOL_TIMEOUT_MS = 30 * 60_000;

/**
 * How long a Flow video may stand in the gateway's queue before it starts.
 *
 * The gateway paces Flow video itself — one render per account at a time, in
 * batches of two with a 45–120 s pause between them and an 8.5–12.5 minute
 * rest after — so a job waits behind every render and rest queued ahead of it.
 * One rest is short; a line of a dozen clips across three accounts is not, and
 * an account benched by Google drops out for ~45 minutes. So a generous
 * ceiling, and the render budget above starts only once the job leaves the
 * queue.
 */
export const FLOW_QUEUE_WAIT_MS = 65 * 60_000;
/** Queue and render together, with room for the download. */
export const FLOW_VIDEO_TOOL_TIMEOUT_MS = FLOW_QUEUE_WAIT_MS + GENERATION_TIMEOUT_MS + 5 * 60_000;

/**
 * A question, which the gateway answers synchronously.
 *
 * Its own per-provider request timeout is five minutes; this outlives it by a
 * minute so the node reports the gateway's reason for giving up rather than
 * being killed while it is being told.
 */
export const CHAT_TOOL_TIMEOUT_MS = 6 * 60_000;

/**
 * A deep research report.
 *
 * Gemini's research jobs run for a quarter of an hour routinely and the gateway
 * allows up to two, so the operator sets the budget per run; this ceiling is
 * always above the largest one the node offers.
 */
export const RESEARCH_TOOL_TIMEOUT_MS = 75 * 60_000;

/** A system instruction, folded into the message — see `chat.ts`. */
export const systemField = (placeholder: string) =>
  ui(
    z
      .string()
      .max(20_000)
      .optional()
      .describe(
        'Standing instructions. Prepended to the question, because none of these providers has a separate system prompt.',
      ),
    { control: 'textarea', placeholder },
  );

/**
 * A cited page, in the shape `search.web` already emits.
 *
 * Deliberately the same five field names, so a graph can send a research
 * node's sources into anything that already consumes search results.
 */
export const sourceSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  source: z.string(),
  publishedAt: z.string().nullable(),
});

export function requireArtifact(value: unknown, field: string): string {
  const id =
    typeof value === 'string'
      ? value
      : ((value as Record<string, unknown> | null)?.['artifactId'] ??
        (value as Record<string, unknown> | null)?.['id']);
  if (typeof id !== 'string' || id.trim() === '') {
    throw new ToolPermanentError(`The ${field} input is not a file reference.`, undefined, {
      remediation: `Choose a file for "${field}", or bind it to a file an upstream node produced.`,
    });
  }
  return id;
}

/**
 * The gateway's answer, small enough to keep beside the result.
 *
 * Every gateway node stores what the gateway actually said — the job body,
 * the account, the revised prompt — because "what did the provider return"
 * is the first question asked when an output looks wrong, and the run page
 * already renders `metadata`. Base64 and anything else over a couple of
 * thousand characters is elided: an inline image is megabytes, and a JSON
 * column is not where it belongs.
 */
export function trimmedResponse(value: unknown, limit = 16_000): unknown {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      return node.length > 2_000 ? `${node.slice(0, 200)}… (${node.length} chars elided)` : node;
    }
    if (node === null || typeof node !== 'object') return node;
    if (depth > 6) return '…';
    if (seen.has(node)) return '…';
    seen.add(node);
    if (Array.isArray(node)) return node.slice(0, 50).map((entry) => walk(entry, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
      out[key] = walk(entry, depth + 1);
    }
    return out;
  };
  const trimmed = walk(value, 0);
  const text = JSON.stringify(trimmed);
  if (text !== undefined && text.length > limit) {
    return { truncated: true, preview: text.slice(0, limit) };
  }
  return trimmed;
}

/**
 * The facts every gateway node reports beside its output, in one shape, so a
 * failure or a surprising result can be traced to a provider, an account, a
 * route and the gateway's own words without opening the gateway's log.
 */
export function gatewayMetadata(facts: {
  provider: string;
  route: string;
  account?: string | null | undefined;
  gatewayJobId?: string | null | undefined;
  model?: string | null | undefined;
  response?: unknown;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    provider: facts.provider,
    route: facts.route,
    ...(facts.account ? { account: facts.account } : {}),
    ...(facts.gatewayJobId ? { gatewayJobId: facts.gatewayJobId } : {}),
    ...(facts.model ? { model: facts.model } : {}),
    ...(facts.extra ?? {}),
    ...(facts.response !== undefined ? { gatewayResponse: trimmedResponse(facts.response) } : {}),
  };
}

/**
 * A pause before each Flow *image* submission, because Flow's rate limit is
 * per browser profile — about 14 submissions in ten minutes earns a `403` and
 * a 45-minute bench (integration.md §B5). Video no longer needs it: the gateway
 * queues and paces Flow video itself (integration.md, "What changed
 * 2026-09-11"), but images are not budgeted there. `APIWRAPPER_FLOW_PACING_MS`
 * sets the base (0 disables it, which tests do), jittered ±50%.
 */
export async function paceFlow(ctx: {
  jobId: string;
  signal: AbortSignal;
  reportProgress: (percent: number, message?: string) => Promise<void>;
  logger: { info(message: string): void };
}): Promise<void> {
  const configured = process.env['APIWRAPPER_FLOW_PACING_MS'];
  const base = configured === undefined ? 30_000 : Number(configured);
  if (!Number.isFinite(base) || base <= 0) return;
  const waitMs = Math.round(base * (0.5 + Math.random()));
  ctx.logger.info(`Pacing Flow: waiting ${Math.round(waitMs / 1000)}s before submitting (§B5)`);
  await ctx.reportProgress(7, `Pacing Flow — ${Math.round(waitMs / 1000)}s before submitting`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    function onAbort() {
      clearTimeout(timer);
      reject(new ToolCancelledError(ctx.jobId));
    }
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Said on the wire to every generator, ahead of the prompt.
 *
 * A style guide that named a studio's look ("family-animation-film style")
 * had Flow draw a Disney-looking character into a scene's last frame, and
 * every scene animated from that frame was refused for "interests of
 * third-party content providers" — seven times, on seven accounts. The
 * generator is told outright, whatever the prompt says. Prepended only on the
 * wire; the stored `prompt` stays what was typed. Skipped when the prompt
 * already says it, so the redesign nudge below does not double it.
 */
export const ORIGINALITY_HINT =
  'Original designs only — no existing animated character, studio style, mascot, brand or real person. ';

/**
 * The stronger version, for a scene being rendered again because the last
 * render's frame was refused downstream (`redesign` in the checkpoint's node
 * state, set by the orchestrator — docs/adr/0030).
 */
export const REDESIGN_HINT =
  'The previous render of this scene resembled an existing character and was refused. Redesign every character as clearly original — change the face shape, proportions and colours away from anything recognisable — and keep the action and camera. ';

/**
 * The redesign for a still drawn *from a reference* — a character sheet
 * (ADR 0035). What was refused resembled something in the scene, not the
 * character the sheet fixes; "redesign every character" here would throw away
 * the very consistency the sheet exists for.
 */
export const REFERENCE_REDESIGN_HINT =
  'The previous still drawn from this reference was refused for resembling existing content. Keep the reference character exactly as shown — face, proportions, colours, outfit — and change the setting, props, pose and framing away from anything recognisable. ';

/**
 * The redesign for a **safety** refusal, which is the opposite instruction.
 *
 * Both hints above assume the character is fine and its surroundings are not.
 * When the filter named minors or harmful content, the character *is* what was
 * refused — and `REFERENCE_REDESIGN_HINT`'s "keep the reference character
 * exactly as shown" then guarantees the same verdict. That happened on nova:
 * a new frame, a different account, refused in 2m36s for the same reason.
 * So this one changes the character and says how, because a filter reads a
 * cluster of cues rather than the word "adult".
 */
export const SAFETY_REDESIGN_HINT =
  'The previous render was refused under a policy about harmful content involving minors. Draw every character as unmistakably a grown adult: adult facial structure with a defined jaw and cheekbones, adult body proportions, adult clothing, and visible signs of age. Remove every childlike cue — a round soft face, oversized eyes, a small button nose, hair clips or bows, puffed sleeves, a pinafore or party frock, Mary Jane shoes, and any comparison to a child\'s height. A small or miniature character stays small; smallness is not youth. Keep the action, the camera and the setting. ';

export function withOriginality(
  prompt: string,
  options: { redesign?: boolean; hasReference?: boolean; unsafe?: boolean; fanArt?: boolean } = {},
): string {
  // A safety refusal wins over the originality hints: they contradict it.
  if (options.unsafe) return withSafety(`${SAFETY_REDESIGN_HINT}${ORIGINALITY_HINT}${prompt}`);
  if (options.redesign) return withSafety(`${options.hasReference ? REFERENCE_REDESIGN_HINT : REDESIGN_HINT}${ORIGINALITY_HINT}${prompt}`);
  // A fan-art topic names its characters on purpose (the operator's call for
  // AnimeDrift, 2026-10-02): no "original designs only" in front of them.
  // Once refused it falls back like any other — the rewrite describes the
  // character's look instead of its name, and a redesign makes a lookalike.
  if (options.fanArt) return withSafety(prompt);
  if (/original (design|character)s?\b/i.test(prompt)) return withSafety(prompt);
  return withSafety(`${ORIGINALITY_HINT}${prompt}`);
}

/**
 * The safety context at the end of the prompt, where the operator's Flow guide
 * puts it (`SAFETY_HINT`, `packages/shared/src/content-safety.ts`) — a frame
 * for a scene that is already safe, not a way past a filter. Skipped when the
 * prompt already says it.
 */
export function withSafety(prompt: string): string {
  if (/\bwholesome\b/i.test(prompt)) return prompt;
  return `${prompt.trimEnd()} ${SAFETY_HINT.trim()}`;
}

function nodeStateFlag(previous: Readonly<Record<string, unknown>> | null, key: string): unknown {
  const state = previous?.['nodeState'];
  return state && typeof state === 'object' ? (state as Record<string, unknown>)[key] : undefined;
}

/** Whether the orchestrator asked this attempt to redesign — see `REDESIGN_HINT`. */
export function redesignRequested(previous: Readonly<Record<string, unknown>> | null): boolean {
  return nodeStateFlag(previous, 'redesign') === true;
}

/**
 * Whether the refusal that caused this attempt was a *safety* one, so the
 * redesign must change the character rather than preserve it.
 */
export function unsafeRefusal(previous: Readonly<Record<string, unknown>> | null): boolean {
  return nodeStateFlag(previous, 'unsafe') === true;
}

/**
 * Whether the orchestrator has already tried a new frame for this node and is
 * now asking for the *wording* to be rewritten (rung 2 of ADR 0030's ladder).
 *
 * Only this flag lets an image-to-video node rewrite its prompt at all: with a
 * source image the frame is normally what the filter read, so rewriting first
 * would spend a Gemini call changing words that were never the problem.
 */
export function rewriteAfterFrame(previous: Readonly<Record<string, unknown>> | null): boolean {
  return nodeStateFlag(previous, 'rewriteAfterFrame') === true;
}
