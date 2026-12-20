import type { ToolContext } from '@homelab/tool-sdk';
import { askAntigravity } from '@homelab/antigravity';

/**
 * The one seam every growth-reasoning call in this package goes through
 * (`insights.learn`, `insights.optimise-channel`, `insights.review-portfolio`,
 * `insights.growth-strategist`). Today it is a thin wrapper over
 * `askAntigravity` — the point of having it is that swapping in a different
 * model brain for these specific calls later is a change to this one
 * function, not to every call site. Not wired to anything but Antigravity
 * yet; see "Future: a pluggable reasoning model" in the growth-engine plan.
 */
export async function reasonAboutGrowth(
  ctx: ToolContext,
  input: {
    prompt: string;
    model?: string;
    credentialId?: string;
    webSearch?: boolean;
    /** Data URIs — a thumbnail or frame to look at alongside the prompt. */
    images?: string[];
    /** Data URIs of video — a frame some graphs still save as a one-frame MP4. */
    videos?: string[];
  },
): Promise<{ text: string; accountId: string }> {
  const result = await askAntigravity(ctx, {
    prompt: input.prompt,
    model: input.model,
    webSearch: input.webSearch ?? true,
    credentialId: input.credentialId,
    images: (input.images ?? []).map((url) => ({ type: 'image_url' as const, image_url: { url } })),
    ...(input.videos?.length ? { video: input.videos.map((url) => ({ type: 'video_url' as const, video_url: { url } })) } : {}),
  });
  return { text: result.text, accountId: result.accountId };
}
