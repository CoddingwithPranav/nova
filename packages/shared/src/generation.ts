import { z } from 'zod';

/**
 * Settings → Generation (docs/flow-accounts.md). Flow runs without limits
 * (operator, 2026-10-31: "no more constraint or blocker"): no daily or hourly
 * caps, gaps, jitter, quiet hours, render or scheduled-run limits, and no
 * scene that stops walking accounts. An account is used until Flow itself says
 * it is out of credits, at its limit, or "unusual activity" - the gateway
 * reads those messages. What is left here is the nightly account check.
 */
export const generationSettingsSchema = z.object({
  /** The nightly account check: on, and its hour (local). */
  accountCheckEnabled: z.boolean(),
  accountCheckHour: z.number().int().min(0).max(23),
  timeZone: z.string().min(1).max(64),
});
export type GenerationSettings = z.infer<typeof generationSettingsSchema>;

export const DEFAULT_GENERATION_SETTINGS: GenerationSettings = {
  accountCheckEnabled: true,
  accountCheckHour: 1,
  timeZone: 'Asia/Kolkata',
};
