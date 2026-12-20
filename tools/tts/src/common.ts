import { z } from 'zod';
import { ToolPermanentError, ToolTransientError } from '@homelab/tool-sdk';
import { isTransientStatus, rateLimitWait } from '@homelab/shared';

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
 * One output shape for every speech node, so a template can swap Gemini for
 * Kokoro — or the reverse — without rebinding the node after it.
 */
export const ttsOutputSchema = z.object({
  audio: fileOutputSchema,
  /** Exact from a WAV header; null for an MP3, which carries no cheap length. */
  durationSeconds: z.number().nullable(),
  characters: z.number().int(),
  model: z.string(),
  voice: z.string(),
});
export type TtsOutput = z.infer<typeof ttsOutputSchema>;

/** The text field both nodes share. Generous: a Short's script is under 1,000 characters. */
export const MAX_TEXT = 5_000;

/**
 * Classifies a speech provider's refusal. Mirrors the transcription node's:
 * a key problem goes to a person, a rate limit to the scheduler with the wait
 * the provider named, and anything else about the request is permanent — a
 * retry would send the same text to the same model.
 */
export function classifyStatus(
  provider: string,
  status: number,
  headers: Record<string, string>,
  stated: string | undefined,
): never {
  if (status === 401 || status === 403) {
    throw new ToolPermanentError(stated ?? `${provider} rejected the key`, undefined, {
      remediation: `Check the ${provider} credential in Settings → Integrations and press Test.`,
    });
  }
  if (status === 429) {
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `${provider} is rate limiting speech — retry in about ${Math.ceil(wait.waitMs / 1000)}s${stated ? ` (${stated})` : ''}`,
      undefined,
      { retryAfterMs: wait.waitMs },
    );
  }
  if (isTransientStatus(status)) {
    throw new ToolTransientError(stated ?? `${provider} answered ${status}`);
  }
  throw new ToolPermanentError(stated ?? `${provider} answered ${status}`, undefined, {
    remediation: /model/i.test(stated ?? '')
      ? 'Pick a different model on this node.'
      : 'Check the text and the voice on this node.',
  });
}

/** Whatever field a provider puts its message in. */
export function statedError(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const body = payload as { error?: unknown; detail?: unknown; message?: unknown };
  const error = body.error ?? body.detail;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return typeof body.message === 'string' ? body.message : undefined;
}
