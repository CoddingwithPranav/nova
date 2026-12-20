import { z } from 'zod';
import { gatewaySessionSchema } from './gateway.js';

/**
 * The Antigravity workspace's contracts.
 *
 * The API validates with these, the dashboard compiles against them, and the
 * worker never sees them — a conversation is an interactive thing and not a
 * Job. Everything a *node* needs lives in its own tool schema instead.
 */

export const ANTIGRAVITY_ROLES = ['user', 'assistant', 'tool'] as const;
export type AntigravityRole = (typeof ANTIGRAVITY_ROLES)[number];

export const ANTIGRAVITY_MESSAGE_STATUSES = ['complete', 'stopped'] as const;
export type AntigravityMessageStatus = (typeof ANTIGRAVITY_MESSAGE_STATUSES)[number];

export const REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type ReasoningEffortName = (typeof REASONING_EFFORTS)[number];

/** One part of a multimodal turn. Mirrors OpenAI's content-part union. */
export const antigravityContentPartSchema = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string() }) }),
]);
export type AntigravityContentPart = z.infer<typeof antigravityContentPartSchema>;

export const antigravityContentSchema = z.union([
  z.string(),
  z.array(antigravityContentPartSchema).min(1),
]);

export const antigravityToolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
  /**
   * Gemini's signature for the thinking behind the call, when it sends one.
   *
   * Stored with the call because it has to go back with it: Gemini 3 answers
   * `400 INVALID_ARGUMENT` to a function call handed back without one. Zod
   * strips what it does not declare, so leaving this out of the schema was
   * enough on its own to lose it between the model and the next request.
   *
   * Optional, because every call stored before this existed has none, and a
   * transcript that failed to parse would be worse than one that falls back
   * to Google's documented bypass.
   */
  thoughtSignature: z.string().optional(),
});
export type AntigravityToolCall = z.infer<typeof antigravityToolCallSchema>;

export const antigravityMessageSchema = z.object({
  id: z.string(),
  position: z.number().int().nonnegative(),
  role: z.enum(ANTIGRAVITY_ROLES),
  content: antigravityContentSchema,
  status: z.enum(ANTIGRAVITY_MESSAGE_STATUSES),
  toolCalls: z.array(antigravityToolCallSchema).nullable(),
  toolCallId: z.string().nullable(),
  name: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type AntigravityMessageDto = z.infer<typeof antigravityMessageSchema>;

export const antigravityConversationSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The account every turn runs on. Fixed once the first message is sent. */
  credentialId: z.string(),
  model: z.string(),
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  messages: z.array(antigravityMessageSchema),
});
export type AntigravityConversationDto = z.infer<typeof antigravityConversationSchema>;

/** The list view, which never carries transcripts. */
export const antigravityConversationSummarySchema = antigravityConversationSchema
  .omit({ messages: true })
  .extend({
    messageCount: z.number().int().nonnegative(),
    /** Whether the account it is pinned to still exists. */
    accountPresent: z.boolean(),
  });
export type AntigravityConversationSummary = z.infer<typeof antigravityConversationSummarySchema>;

export const createAntigravityConversationSchema = z.object({
  credentialId: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
});

export const updateAntigravityConversationSchema = z.object({
  title: z.string().min(1).max(72).optional(),
  /**
   * Changeable only while the conversation is empty. An Antigravity session is
   * per account, so moving a started conversation would silently begin a new
   * one and present it as the same thread.
   */
  credentialId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  /** Unlike the account and model, this is a property of the question. */
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
});

/** What one turn may carry beyond its text. */
export const antigravityTurnSchema = z.object({
  content: antigravityContentSchema,
  webSearch: z.boolean().optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  /**
   * OpenAI-style function declarations, held in the browser and sent per turn.
   *
   * The lab stores none of them and executes none of them: if the model asks
   * for one, the conversation pauses and a person pastes the result. That is
   * the whole design — there is no evaluator here, and no shell.
   */
  tools: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type AntigravityTurn = z.infer<typeof antigravityTurnSchema>;

export const antigravityToolResultSchema = z.object({
  name: z.string().min(1),
  result: z.string().min(1),
  webSearch: z.boolean().optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  tools: z.array(z.record(z.string(), z.unknown())).optional(),
});

/** An account as the workspace shows it. Never a token. */
export const antigravityAccountSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  label: z.string().nullable(),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  projectId: z.string().nullable(),
  managedProjectId: z.string().nullable(),
  verificationRequired: z.boolean(),
  verificationUrl: z.string().nullable(),
  accountIneligible: z.boolean(),
  cooldownUntil: z.number().nullable(),
  cooldownReason: z.string().nullable(),
  addedAt: z.number(),
  lastUsed: z.number(),
  /** How many node jobs may run on it at once. Zero is interactive-only. */
  poolSlots: z.number().int().nonnegative(),
});
export type AntigravityAccountDto = z.infer<typeof antigravityAccountSchema>;

export const antigravityQuotaBucketSchema = z.object({
  group: z.string(),
  bucket: z.string(),
  remainingPercent: z.number().nullable(),
  resetsAt: z.string().nullable(),
});

export const antigravityReadinessSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  ready: z.boolean(),
  cooldownUntil: z.number().nullable(),
  buckets: z.array(antigravityQuotaBucketSchema),
  error: z.string().optional(),
});
export type AntigravityReadiness = z.infer<typeof antigravityReadinessSchema>;

export const antigravityModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  reasoningEfforts: z.array(z.enum(REASONING_EFFORTS)),
  /**
   * Whether the model can drive an agent turn — tool calling, text out.
   *
   * Nova picks the first model that says yes. Optional so a client compiled
   * against the older shape still parses, defaulting to true because the
   * registry is overwhelmingly text models and refusing them all would be the
   * worse failure.
   */
  agentic: z.boolean().default(true),
});

/**
 * A login in flight.
 *
 * `localCallback` is the field the page actually branches on: true and the
 * redirect will be caught here, so it polls; false and it must ask for the
 * redirected URL. Google's OAuth client fixes the redirect to
 * `http://localhost:51121/oauth-callback`, which only a browser on this
 * machine can reach — so on a deployed lab it is always false.
 */
export const antigravityLoginSchema = z.object({
  id: z.string(),
  authorizationUrl: z.string(),
  expiresAt: z.number(),
  /** Absent for a gateway-hosted login: the gateway is catching the redirect, not this machine. */
  localCallback: z.boolean().optional(),
  /**
   * The browser the gateway opened the consent page in, when `via: 'gateway'`.
   * The page shows it over noVNC and polls the login until Google redirects.
   */
  session: gatewaySessionSchema.optional(),
});
export type AntigravityLogin = z.infer<typeof antigravityLoginSchema>;

export const antigravityLoginStatusSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('pending'),
    authorizationUrl: z.string(),
    expiresAt: z.number(),
  }),
  z.object({ status: z.literal('success'), account: antigravityAccountSchema }),
  z.object({ status: z.literal('failed'), error: z.string() }),
]);
export type AntigravityLoginStatus = z.infer<typeof antigravityLoginStatusSchema>;

export const antigravityCallbackSchema = z.object({ callbackUrl: z.string().min(1).max(4096) });

/**
 * Where the consent page opens.
 *
 * `browser` is the operator's own — the original two routes, which need a
 * browser on the API's machine or a URL pasted back. `gateway` opens it in
 * the AI gateway's stock Firefox and catches the redirect beside it, which
 * is the only route that works unattended on a deployed lab: Google fixes
 * the redirect at `localhost:51121`, so it reaches no other machine.
 */
export const antigravityLoginRequestSchema = z.object({
  via: z.enum(['browser', 'gateway']).default('browser'),
  /** The gateway to borrow a browser from. The lab's only one when empty. */
  credentialId: z.string().min(1).max(64).optional(),
  /**
   * The Firefox profile to open it in. One already signed in to Google makes
   * consent a single click; empty opens a fresh profile, which will ask for
   * the password.
   */
  profile: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'A profile is lower-case letters, digits and dashes')
    .max(80)
    .optional(),
});
export type AntigravityLoginInput = z.infer<typeof antigravityLoginRequestSchema>;

/** One Google profile the gateway could sign in with. */
export const antigravityLoginProfileSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
});
export type AntigravityLoginProfile = z.infer<typeof antigravityLoginProfileSchema>;

export const antigravityImageImportSchema = z.object({ url: z.string().min(1).max(2048) });
