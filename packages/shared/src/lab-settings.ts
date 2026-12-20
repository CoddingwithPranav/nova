import { z } from 'zod';
import { DEFAULT_RECOVERY_SETTINGS, recoverySettingsSchema, type RecoverySettings } from './account-recovery.js';
import { DEFAULT_GENERATION_SETTINGS, generationSettingsSchema } from './generation.js';
import { voiceSettingsSchema, type VoiceSettings } from './nova-voice.js';
import { SOCIAL_PLATFORMS, socialPlatformSchema, type SocialPlatform } from './social.js';
import { DEFAULT_THEME_ID, themeById } from './themes.js';
import { PARTICLE_PRESETS, TOPIC_VISUALS } from './topic-video.js';

/**
 * Lab settings an operator changes from the dashboard, not from `.env`.
 *
 * Stored one row per section in `lab_setting`. A missing row, or a field a
 * row does not have, falls back to its default here — so a fresh lab needs no
 * seed, and a section added later needs no migration of the old rows.
 */

/**
 * One account's own limits, over the defaults. A field left out inherits the
 * default, so an override can raise the daily cap on a mature channel and
 * keep the lab-wide gap.
 */
export const accountPacingSchema = z.object({
  minGapMinutes: z.number().int().min(0).max(1440).optional(),
  maxPerDay: z.number().int().min(0).max(50).optional(),
});

export const publishingSettingsSchema = z.object({
  /** No social account posts twice within this many minutes. 0 turns it off. The default for every account. */
  minGapMinutes: z.number().int().min(0).max(1440),
  /** At most this many posts per account in any 24 hours. 0 turns it off. The default for every account. */
  maxPerDay: z.number().int().min(0).max(50),
  /**
   * No two posts anywhere in the lab — on any account, any platform — closer
   * than this. The per-account gap alone let a run's four publishers go out
   * back to back, one per platform, which is still a burst from one operator.
   * 0 turns it off.
   */
  labGapMinutes: z.number().int().min(0).max(1440),
  /**
   * The order one run's publishers post in, each `labGapMinutes` after the
   * last. A publisher waits while one earlier in this list, in the same run,
   * has not finished — so the order and the spacing are both decided here,
   * never on a node (ADR 0026). A platform left out goes last.
   */
  order: z
    .array(socialPlatformSchema)
    .max(SOCIAL_PLATFORMS.length)
    .refine((list) => new Set(list).size === list.length, 'Each platform may appear once'),
  /**
   * Per-account overrides, keyed by the credential id a publisher posts as
   * (`input.account`). One `facebook-pages` credential covers every Page it
   * manages, so its override covers them together.
   */
  accounts: z.record(z.string().min(1), accountPacingSchema),
});

/**
 * What each platform tolerates, looked up 2026-09-14 — the platform's own hard
 * cap where it publishes one, and the rate its spam systems start to act on.
 *
 * Two different things. A **hard cap** is what the API refuses past
 * (HTTP 429 / error 9), so a limit above it can never be reached. The
 * **spam thresholds** are far lower and are where accounts actually get
 * restricted: Meta restricted this lab's app on 2026-09-13 at four posts in a
 * second, nowhere near its 100-a-day cap. They are advisory — nothing refuses
 * a high number; the Settings page says so and asks before saving a
 * dangerous one. `safe` is the most a day that stays clear; `danger` is
 * where platform guidance and creator reports put spam flags.
 */
export interface PlatformPostingLimits {
  label: string;
  /** Posts per day that stay within what the platform treats as normal. */
  safe: number;
  /** Posts per day from which accounts are commonly flagged or suppressed. */
  danger: number;
  /** The platform's own cap per account per 24 h, or null where none is published. */
  hardCap: number | null;
  /** One line on where the numbers come from. */
  basis: string;
  sources: readonly string[];
}

export const PLATFORM_POSTING_LIMITS: Record<'google-youtube' | 'instagram' | 'facebook-pages' | 'tiktok', PlatformPostingLimits> = {
  'google-youtube': {
    label: 'YouTube',
    safe: 3,
    danger: 10,
    hardCap: null,
    basis:
      'YouTube limits uploads per 24 h but publishes no number; newer channels report hitting "Daily upload limit reached" around 10–20. Its spam policy targets mass-produced, repetitive uploads and uploads on a fixed clock.',
    sources: [
      'https://support.google.com/youtube/answer/2801973',
      'https://support.google.com/youtube/thread/163394510',
    ],
  },
  instagram: {
    label: 'Instagram',
    safe: 3,
    danger: 8,
    hardCap: 100,
    basis:
      'Meta caps API publishing at 100 posts per 24 h, but new accounts are action-blocked far below it — 2–3 a day is the common guidance for a new account, 9–12 for an established one.',
    sources: [
      'https://developers.facebook.com/docs/instagram-platform/content-publishing/',
      'https://www.socialchamp.com/blog/instagram-limits/',
    ],
  },
  'facebook-pages': {
    label: 'Facebook',
    safe: 3,
    danger: 10,
    hardCap: 30,
    basis:
      'Meta caps the Reels API at 30 per Page per 24 h. Meta\'s spam enforcement acts much sooner on bursts — the lab\'s app was restricted on 2026-09-13 for four posts in one second.',
    sources: ['https://developers.facebook.com/docs/video-api/guides/reels-publishing'],
  },
  tiktok: {
    label: 'TikTok',
    safe: 4,
    danger: 10,
    hardCap: 15,
    basis:
      'TikTok caps Direct Post at "typically around 15 posts per day" per creator, shared with manual posts. 1–4 a day is the sustainable rate; 15–20 is the pattern its systems treat as spam.',
    sources: [
      'https://developers.tiktok.com/doc/content-sharing-guidelines',
      'https://www.getphyllo.com/post/tiktok-api-rate-limits-in-2026-quotas-errors-workarounds',
    ],
  },
};

/** The gap thresholds, the same for every platform: never three in an hour, hours apart is normal. */
export const PUBLISHING_GAP_RISK = { caution: 60, danger: 20 } as const;

export type PublishingRisk = 'ok' | 'caution' | 'danger';

export interface PublishingRiskReport {
  risk: PublishingRisk;
  /** Why, in a sentence the page can show. */
  reason: string | null;
  /** The platform numbers the verdict was measured against; null for the lab-wide default. */
  limits: PlatformPostingLimits | null;
}

/**
 * How risky a pair of limits is on one platform — or, with no platform (the
 * default every account inherits), against the strictest platform, since the
 * default applies to all of them.
 */
export function publishingRiskReport(maxPerDay: number, minGapMinutes: number, credentialType?: string): PublishingRiskReport {
  const limits = credentialType && credentialType in PLATFORM_POSTING_LIMITS
    ? PLATFORM_POSTING_LIMITS[credentialType as keyof typeof PLATFORM_POSTING_LIMITS]
    : null;
  const all = Object.values(PLATFORM_POSTING_LIMITS);
  const safe = limits?.safe ?? Math.min(...all.map((entry) => entry.safe));
  const danger = limits?.danger ?? Math.min(...all.map((entry) => entry.danger));
  const where = limits ? limits.label : 'the strictest platform';

  if (maxPerDay === 0) return { risk: 'danger', reason: 'No daily limit on this account.', limits };
  if (limits?.hardCap != null && maxPerDay > limits.hardCap) {
    return { risk: 'danger', reason: `Above ${limits.label}'s own cap of ${limits.hardCap} a day — posts past it are refused, and pushing at it is what gets accounts flagged.`, limits };
  }
  if (maxPerDay >= danger) return { risk: 'danger', reason: `${maxPerDay} a day is where ${where} commonly flags accounts as spam (from ${danger}).`, limits };
  if (minGapMinutes === 0) return { risk: 'danger', reason: 'No gap between posts on this account.', limits };
  if (minGapMinutes < PUBLISHING_GAP_RISK.danger) {
    return { risk: 'danger', reason: `Posts ${minGapMinutes} minutes apart is a burst — three in an hour is the pattern spam systems catch.`, limits };
  }
  if (maxPerDay > safe) return { risk: 'caution', reason: `Above the ${safe} a day ${where} treats as normal — fine for an established account, risky for a new one.`, limits };
  if (minGapMinutes < PUBLISHING_GAP_RISK.caution) {
    return { risk: 'caution', reason: `Under an hour between posts; hours apart is what looks human.`, limits };
  }
  return { risk: 'ok', reason: null, limits };
}

/** The verdict alone. */
export function publishingRisk(maxPerDay: number, minGapMinutes: number, credentialType?: string): PublishingRisk {
  return publishingRiskReport(maxPerDay, minGapMinutes, credentialType).risk;
}

/** One account's use of its allowance, for Settings → Publishing. */
export interface PublishingUsage {
  credentialId: string;
  /** Posts in the last 24 hours, in flight included. */
  last24h: number;
  lastAt: string | null;
  /** When it may post again, or null when it may post now. */
  nextSlotAt: string | null;
  /** Its daily limit in force — the override or the default. 0 is no limit. */
  cap: number;
  /** When a full day has room again; null while it is under its limit. A post due before then is skipped. */
  fullUntil: string | null;
}

/** What a run of one workflow would meet at its publishers, right now — for the warning before running or approving. */
export interface PublishingPreview {
  nodeId: string;
  nodeLabel: string;
  platform: SocialPlatform;
  credentialId: string | null;
  accountLabel: string | null;
  used: number;
  cap: number;
  fullUntil: string | null;
  /**
   * The platform or the channel is switched off in Settings.
   *
   * Unlike a full account, this is certain rather than likely: a cap may clear
   * before the run reaches its publisher, a switch will not clear on its own.
   */
  switchedOff: boolean;
  /** This post will not be made — switched off, or the account is at its limit. */
  willSkip: boolean;
  /** The sentence to show, or null when there is nothing to warn about. */
  warning: string | null;
}

/**
 * What a publisher skipped at its account's daily cap says — the same words
 * on the node, in the push alert and in the warning before a run, so the
 * operator reads one sentence for one fact.
 */
export function dailyLimitMessage(
  args: { platform: string; account?: string | null; used: number; cap: number; resetsAt: Date | string },
  when: 'skipped' | 'will-skip' = 'skipped',
): string {
  const who = args.account ? `${args.platform} "${args.account}"` : args.platform;
  const at = typeof args.resetsAt === 'string' ? args.resetsAt : args.resetsAt.toISOString();
  const resets = `${at.slice(0, 16).replace('T', ' ')} UTC`;
  return when === 'skipped'
    ? `Daily limit reached for ${who} (${args.used}/${args.cap} in 24 h). Not posted in this run; the account can post again after ${resets}.`
    : `Daily limit reached for ${who} (${args.used}/${args.cap} in 24 h) — this run's ${args.platform} post will be skipped. It can post again after ${resets}.`;
}

/** A post waiting to go out, for Settings → Publishing and the Automations list. */
export interface UpcomingPost {
  jobId: string;
  platform: SocialPlatform;
  accountLabel: string | null;
  workflowId: string | null;
  workflowName: string | null;
  workflowRunId: string | null;
  nodeId: string | null;
  /** When it may go, or null when it is due now. */
  scheduledFor: string | null;
  /** Why it waits — "Held for pacing: …" or "Waiting: YouTube posts first …". */
  blockedReason: string | null;
}

/** The limits one account actually posts under: its overrides over the defaults. */
export function effectivePacing(
  settings: PublishingSettings,
  account: string,
): { minGapMinutes: number; maxPerDay: number; overridden: boolean } {
  const own = settings.accounts[account];
  return {
    minGapMinutes: own?.minGapMinutes ?? settings.minGapMinutes,
    maxPerDay: own?.maxPerDay ?? settings.maxPerDay,
    overridden: own !== undefined && (own.minGapMinutes !== undefined || own.maxPerDay !== undefined),
  };
}

export const storageSettingsSchema = z.object({
  /**
   * Delete a run's intermediate files — scene clips, last frames, unmixed
   * tracks — once it has completed, keeping only what reached its review or
   * publisher (ADR 0027).
   */
  deleteIntermediates: z.boolean(),
  /**
   * Move finished files to the archive tier — the connected Google Drive —
   * once they are this many days old. Only a file that is `kept` or is the
   * video or thumbnail of a published post qualifies: hot enough to have been
   * shared already, cold enough that a slower read-back is acceptable.
   * 0 turns archiving off. Nothing happens without a Drive credential.
   */
  archiveAfterDays: z.number().int().min(0).max(3650),
});

export const notificationSettingsSchema = z.object({
  /** A provider's content filter refused a prompt, after the node's own rewrites. */
  contentRefused: z.boolean(),
  /** The AI gateway stopped answering while work waited on it, and when it came back. */
  gatewayOutage: z.boolean(),
  /** An account signed out, or a quota or rate limit stopped work. */
  accountIssues: z.boolean(),
  /**
   * Any other failure that ended a job — a bad model answer, a permanent tool
   * error — with Retry and Ignore buttons on the message. The refusal, outage
   * and account alerts above already cover their own causes; this is the rest.
   */
  jobFailures: z.boolean(),
});

/**
 * Which platforms and which channels the lab may post to right now.
 *
 * The *operational* switch, and deliberately not `Tool.enabled`. Disabling a
 * tool makes every saved graph naming it invalid, which is right when a tool
 * is going away and wrong for "no Instagram this week": the operator wants the
 * automations left alone and the post not to happen. So a switched-off
 * publisher is skipped at admission with `SWITCHED_OFF` — Job CANCELLED, node
 * SKIPPED, run still completes — exactly as an account at its daily cap is.
 *
 * Absent means **on**, for both maps. A platform added to the lab later, or a
 * channel connected after this row was written, must publish without anyone
 * having to come here and turn it on; and a row lost or hand-mangled must fail
 * towards the lab working rather than towards a silence nobody notices.
 */
export const platformSettingsSchema = z.object({
  /** Keyed by `SocialPlatform`. A platform off stops every channel on it. */
  enabled: z.record(z.string(), z.boolean()),
  /** Keyed by credential id — one channel. Off stops that channel alone. */
  accounts: z.record(z.string(), z.boolean()),
});

/** How often a topic is researched. `manual` runs only when someone presses Research now. */
export const TOPIC_CADENCES = ['daily', 'every-3-days', 'weekly', 'manual'] as const;
export type TopicCadence = (typeof TOPIC_CADENCES)[number];

/**
 * How a topic's daily video uses its four scenes (docs/ideas-studio.md,
 * Automation): `story` tells one story in four beats, each scene carrying on
 * from the last one's final frame; `showcase` cuts between four different
 * variations — another animal, cake, landscape — each rendered from text;
 * `set` is a showcase on one fixed set (the same jar and plate), drawn once
 * and animated four times, so the props cannot drift between scenes.
 */
export const TOPIC_FORMATS = ['story', 'showcase', 'set'] as const;
export type TopicFormat = (typeof TOPIC_FORMATS)[number];

/**
 * Whether a topic's characters must be invented (`original`, every topic until
 * 2026-10-02) or may be existing, named ones (`fan-art`, the operator's call
 * for AnimeDrift). Fan art lifts only the originality rules; every safety rule
 * stays — a named character is still drawn as an adult.
 */
export const TOPIC_ORIGINALITY = ['original', 'fan-art'] as const;
export type TopicOriginality = (typeof TOPIC_ORIGINALITY)[number];

/**
 * One research topic on the Ideas page (docs/ideas-studio.md): any subject,
 * not a channel, researched on its own cadence. Stored as `ideas.niches` —
 * the name in the data predates topics and stays, like `nicheKey` on the
 * ideas it files (CLAUDE.md, names that live in data).
 */
/** How many earlier ideas a topic keeps on record. */
export const PREVIOUS_TOPIC_IDEAS = 5;

/** One idea a topic had before a reel replaced it — archived, never deleted. */
export const previousTopicIdeaSchema = z.object({
  label: z.string().max(60),
  niche: z.string().max(500),
  direction: z.string().max(6000).default(''),
  format: z.enum(TOPIC_FORMATS),
  cast: z.string().max(2000).optional(),
  series: z.string().max(64).optional(),
  changedAt: z.string().datetime(),
  /** The reel that replaced it. */
  reelUrl: z.string().max(2000).optional(),
});
export type PreviousTopicIdea = z.infer<typeof previousTopicIdeaSchema>;

export const ideaNicheSchema = z.object({
  /** Stable key the stored ideas are filed under. Lower-case, dashes. */
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'A key is lower-case letters, digits and dashes'),
  label: z.string().trim().min(1).max(60),
  /** What to research, in a line or two — the research question. */
  niche: z.string().trim().min(3).max(500),
  /** An optional standing brief every idea follows. */
  direction: z.string().max(6000).default(''),
  language: z.string().trim().max(40).default('English'),
  region: z.string().length(2).default('IN'),
  enabled: z.boolean().default(true),
  cadence: z.enum(TOPIC_CADENCES).default('daily'),
  /** Story or showcase — which template "Automate it" installs. Absent in a topic saved before formats: a story, as it was. */
  format: z.enum(TOPIC_FORMATS).default('story'),
  /** The Flow model its scenes render with; Omni when unset — the operator's default for every video (2026-10-03). */
  videoModel: z.string().trim().min(1).max(60).optional(),
  originality: z.enum(TOPIC_ORIGINALITY).default('original'),
  /**
   * A recurring cast, word for word — every character's fixed look and the art
   * style. Given, every video's character sheet and every scene uses exactly
   * this; absent, each video fixes its own cast before its scenes are written.
   */
  cast: z.string().trim().max(2000).optional(),
  /**
   * How long each video runs, in seconds — a reel-led topic's source length
   * (operator, 2026-10-24: "make the duration dynamic based on the source
   * reel"). Sets a story's scene count and its beats (`reelLengthOf`).
   * Absent: four scenes at 30–40 s, as every topic was.
   */
  seconds: z.number().int().min(5).max(180).optional(),
  /** Burn each scene's spoken line (or a short caption) into the video — on when the source reel had captions. */
  captions: z.boolean().optional(),
  /** How the source drew its captions, in words ("bold centred captions on every beat") — picks the style (`captionStyleOf`). */
  captionLook: z.string().trim().max(200).optional(),
  /**
   * A soundtrack for every video, described as a style ("a high-energy
   * instrumental dance beat, no vocals"): generated fresh each run and laid
   * under the stitched scenes in place of their own sound. Absent: the
   * scenes keep the sound the video model gave them.
   */
  musicBed: z.string().trim().max(400).optional(),
  /**
   * Each scene starts from a still drawn first, rather than from text: what a
   * subject is made of holds when the video model is handed a picture of it.
   * The operator's CrystalCut, 2026-10-03: "the fruits do not look like glass,
   * they are normal" — a "frosted glass orange" from text came out an orange.
   */
  stills: z.boolean().optional(),
  /**
   * A narrator's voice (a Kokoro voice id, `hm_omega`): the scenes are
   * rendered with nobody speaking and the narrator tells the story over them,
   * captioned, in the topic's language. Absent: the scenes speak for
   * themselves.
   */
  narrator: z.string().trim().max(40).optional(),
  /**
   * How the scenes are made (the operator's call, 2026-10-04): `flow` renders
   * them on Flow; `particles` draws each as a Gemini still and animates it
   * locally with a particle effect, narrated over a music bed — no Flow credit.
   * Absent in a topic saved before the switch: Flow, as it was.
   */
  visual: z.enum(TOPIC_VISUALS).optional(),
  /** The particle look when the scene writer's own pick is not one; bokeh when unset. */
  particles: z.enum(PARTICLE_PRESETS).optional(),
  /**
   * Where its daily video is posted, automatically and straight after the
   * cut (operator's call, 2026-10-07): a `youtube-studio` channel and a
   * `facebook-studio` Page credential id, posted through the gateway as the
   * operator. Absent: the phone copy only, as before.
   */
  youtubeChannel: z.string().trim().max(64).optional(),
  facebookPage: z.string().trim().max(64).optional(),
  /**
   * How a topic with a channel posts. `review` holds every video for the
   * operator's approval and posts nothing on its own; the first approval
   * posts that video and turns the topic to `auto` (operator, 2026-10-18:
   * "verify is just a one-time process, for the automation to automate").
   * Absent means `auto`, so every topic that posted before still does.
   */
  posting: z.enum(['review', 'auto']).optional(),
  /** This topic's hour, local to the section's time zone; the section's when unset. */
  hourLocal: z.number().int().min(0).max(23).optional(),
  /** How many ideas this topic asks for; the section's when unset. */
  count: z.number().int().min(3).max(20).optional(),
  /**
   * The workflow "Automate it" installed for this topic: each run takes the
   * topic's next unused idea and makes its video (docs/ideas-studio.md).
   */
  automationWorkflowId: z.string().max(64).optional(),
  /**
   * The memory key its cast sheet and location map are kept under
   * (`character:<series>`, `place:<series>`). Absent: the topic key, as
   * every topic had. A reel that changes the topic's idea sets it to the key
   * that reel's run drew under, so the next video is the cast and place the
   * operator just approved, and the old idea's sheet stays as history
   * (docs/ideas-studio.md, Change a channel's idea).
   */
  series: z.string().trim().min(1).max(64).optional(),
  /** The ideas this topic had before a reel changed it, newest first. */
  previous: z.array(previousTopicIdeaSchema).max(PREVIOUS_TOPIC_IDEAS).optional(),
});
export type IdeaNiche = z.infer<typeof ideaNicheSchema>;

/**
 * The ideas research (docs/ideas-studio.md): each enabled topic on its own
 * cadence, after its hour in `timeZone`, one `ideas.research` Job at a time;
 * the worker records each list for the Ideas page. `hourLocal` and `count`
 * here are the defaults a topic without its own uses.
 */
export const ideasSettingsSchema = z.object({
  enabled: z.boolean(),
  /** The hour of the day, local to `timeZone`, after which today's research may run. */
  hourLocal: z.number().int().min(0).max(23),
  timeZone: z.string().min(1).max(64),
  /** How many ideas a topic asks for unless it says otherwise. */
  count: z.number().int().min(3).max(20),
  niches: z.array(ideaNicheSchema).max(20),
});

/**
 * How Nova treats the gate in front of a spending call.
 *
 * `autoApprove` answers every "Go ahead?" card with yes. Off by default: the
 * gate exists because a model can be argued into things (ADR 0037), so turning
 * it off is the operator's choice to make, once, knowingly — never a default.
 * It does not skip a choice between accounts or options: that is a question,
 * not an approval.
 */
/**
 * The lab-wide emergency stop. Off means no new job is admitted and no
 * schedule fires — "Stop all automations" in the dashboard header flips it
 * off and cancels every run and job in flight in the same action; turning it
 * back on only lets new work through again, it never resurrects what was
 * cancelled. Absent means **on**, the same convention as `platforms`: a lab
 * with no row for this section must run, not sit silently stopped.
 */
export const automationSettingsSchema = z.object({
  enabled: z.boolean(),
});

export const novaSettingsSchema = z.object({
  autoApprove: z.boolean(),
  /**
   * Answer the card with yes for harmless calls only — nothing published,
   * sent or scarce spent (`isLowRiskCall` in the API). On by default: the
   * operator asked for it, and what it covers cannot cost anything.
   */
  autoApproveSafe: z.boolean(),
});

/**
 * A place the operator has saved: where "home" is, and anywhere else worth
 * asking the weather or the time for. Stored with its coordinates and zone,
 * so a tool never has to geocode a name twice or guess which Springfield.
 */
export const placeSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'A place id is lower-case letters, digits and dashes'),
  name: z.string().trim().min(1).max(80),
  region: z.string().max(80).optional(),
  country: z.string().max(80).optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** An IANA zone, validated with the Intl constructor rather than a list. */
  timezone: z.string().min(1).max(64),
});
export type Place = z.infer<typeof placeSchema>;

/**
 * Settings → Places. The lab runs on a server, so "where am I" cannot come
 * from its address — it comes from here, or from a browser that was asked.
 */
export const placesSettingsSchema = z.object({
  homeId: z.string().nullable(),
  places: z.array(placeSchema).max(30),
});
export type PlacesSettings = z.infer<typeof placesSettingsSchema>;

/** The home place, or the first one, or none. */
export function homePlace(settings: PlacesSettings): Place | undefined {
  return settings.places.find((place) => place.id === settings.homeId) ?? settings.places[0];
}

/**
 * The lab's theme, shared by every screen that shows it — the dashboard and
 * the phone. Each still caches it locally for its first paint, and the phone
 * may follow its own system dark/light instead; choosing a theme anywhere
 * writes it here.
 */
export const appearanceSettingsSchema = z.object({
  theme: z.string().refine((id) => Boolean(themeById(id)), 'Not one of the lab\'s themes'),
});
export type AppearanceSettings = z.infer<typeof appearanceSettingsSchema>;

/**
 * A channel's own explicit growth target (operator's call, 2026-10-09):
 * "1,000 subs in a month" is pressure to do the existing safe growth-engine
 * things more deliberately, read by `insights.growth-strategist` — never a
 * license for a tool to spend more or skip an approval gate on its own.
 */
export const growthGoalSchema = z.object({
  credentialId: z.string().min(1).max(64),
  metric: z.enum(['subscribers', 'monetization', 'views', 'revenue']),
  target: z.number().min(0),
  byDate: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Not a date'),
  notes: z.string().max(280).optional(),
});
export type GrowthGoal = z.infer<typeof growthGoalSchema>;

export const growthSettingsSchema = z.object({
  goals: z.array(growthGoalSchema).max(50),
});
export type GrowthSettings = z.infer<typeof growthSettingsSchema>;

export const labSettingsSchema = z.object({
  publishing: publishingSettingsSchema,
  platforms: platformSettingsSchema,
  storage: storageSettingsSchema,
  notifications: notificationSettingsSchema,
  ideas: ideasSettingsSchema,
  voice: voiceSettingsSchema,
  nova: novaSettingsSchema,
  places: placesSettingsSchema,
  appearance: appearanceSettingsSchema,
  generation: generationSettingsSchema,
  recovery: recoverySettingsSchema,
  automation: automationSettingsSchema,
  growth: growthSettingsSchema,
});

export type PublishingSettings = z.infer<typeof publishingSettingsSchema>;
export type AccountPacing = z.infer<typeof accountPacingSchema>;
export type PlatformSettings = z.infer<typeof platformSettingsSchema>;
export type StorageSettings = z.infer<typeof storageSettingsSchema>;
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
export type IdeasSettings = z.infer<typeof ideasSettingsSchema>;
export type NovaSettings = z.infer<typeof novaSettingsSchema>;
export type AutomationSettings = z.infer<typeof automationSettingsSchema>;
export type { VoiceSettings };
export type LabSettings = z.infer<typeof labSettingsSchema>;
export type LabSettingsSection = keyof LabSettings;

export const LAB_SETTINGS_SECTIONS = ['publishing', 'platforms', 'storage', 'notifications', 'ideas', 'voice', 'nova', 'places', 'appearance', 'generation', 'recovery', 'automation', 'growth'] as const satisfies readonly LabSettingsSection[];

export const DEFAULT_LAB_SETTINGS: LabSettings = {
  publishing: {
    minGapMinutes: 10,
    maxPerDay: 2,
    labGapMinutes: 10,
    order: ['YOUTUBE', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK'],
    accounts: {},
  },
  platforms: { enabled: {}, accounts: {} },
  storage: { deleteIntermediates: true, archiveAfterDays: 7 },
  notifications: {
    contentRefused: true,
    gatewayOutage: true,
    accountIssues: true,
    jobFailures: true,
  },
  // Parsed from the schema rather than restated, so the defaults live in one
  // place — `nova-voice.ts`, next to the reasoning for each of them.
  voice: voiceSettingsSchema.parse({}),
  nova: { autoApprove: false, autoApproveSafe: true },
  places: { homeId: null, places: [] },
  appearance: { theme: DEFAULT_THEME_ID },
  generation: DEFAULT_GENERATION_SETTINGS,
  recovery: DEFAULT_RECOVERY_SETTINGS,
  automation: { enabled: true },
  growth: { goals: [] },
  ideas: {
    enabled: true,
    hourLocal: 6,
    timeZone: 'Asia/Kolkata',
    count: 10,
    // No topics shipped: the lab starts with a clean list and the operator
    // adds their own on the Ideas page (asked for 2026-09-27).
    niches: [],
  },
};

/** A partial update: any section, any subset of its fields. */
export const labSettingsUpdateSchema = z.object({
  publishing: publishingSettingsSchema.partial().optional(),
  platforms: platformSettingsSchema.partial().optional(),
  storage: storageSettingsSchema.partial().optional(),
  notifications: notificationSettingsSchema.partial().optional(),
  ideas: ideasSettingsSchema.partial().optional(),
  voice: voiceSettingsSchema.partial().optional(),
  nova: novaSettingsSchema.partial().optional(),
  places: placesSettingsSchema.partial().optional(),
  appearance: appearanceSettingsSchema.partial().optional(),
  generation: generationSettingsSchema.partial().optional(),
  recovery: recoverySettingsSchema.partial().optional(),
  automation: automationSettingsSchema.partial().optional(),
  growth: growthSettingsSchema.partial().optional(),
});
export type LabSettingsUpdate = z.infer<typeof labSettingsUpdateSchema>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Keeps only the section fields the request actually sent.
 *
 * Zod 4 applies a field's `.default()` inside `.partial()`, so
 * `{ voice: { engine: 'cloud' } }` parsed to a whole voice section, and the
 * section merge wrote those defaults over what was stored — switching the
 * engine forgot the account, picking a voice switched the engine back. A field's own
 * value is kept as parsed (a nested object is always sent whole).
 */
export function presentOnly(parsed: LabSettingsUpdate, raw: unknown): LabSettingsUpdate {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [section, fields] of Object.entries(parsed)) {
    const sent = raw[section];
    if (fields === undefined || !isPlainObject(sent) || !isPlainObject(fields)) continue;
    out[section] = Object.fromEntries(Object.entries(fields).filter(([field]) => field in sent));
  }
  return out as LabSettingsUpdate;
}

/** The request body of a settings save: validated, then stripped of the defaults it never sent. */
export const labSettingsPatchSchema = z.unknown().transform((raw, ctx): LabSettingsUpdate => {
  const parsed = labSettingsUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path, input: raw });
    return z.NEVER;
  }
  return presentOnly(parsed.data, raw);
});

/**
 * The settings in force, from whatever rows exist.
 *
 * Each stored field is validated on its own: one bad value falls back to its
 * default rather than discarding the whole section — a row hand-edited in the
 * database must not quietly turn the publishing guard off.
 */
export function resolveLabSettings(rows: ReadonlyArray<{ key: string; value: unknown }>): LabSettings {
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  return {
    publishing: publishingSection(stored.get('publishing')),
    platforms: platformsSection(stored.get('platforms')),
    storage: section(storageSettingsSchema, DEFAULT_LAB_SETTINGS.storage, stored.get('storage')),
    notifications: section(notificationSettingsSchema, DEFAULT_LAB_SETTINGS.notifications, stored.get('notifications')),
    ideas: ideasSection(stored.get('ideas')),
    voice: section(voiceSettingsSchema, DEFAULT_LAB_SETTINGS.voice, stored.get('voice')),
    nova: section(novaSettingsSchema, DEFAULT_LAB_SETTINGS.nova, stored.get('nova')),
    places: placesSection(stored.get('places')),
    appearance: section(appearanceSettingsSchema, DEFAULT_LAB_SETTINGS.appearance, stored.get('appearance')),
    generation: section(generationSettingsSchema, DEFAULT_LAB_SETTINGS.generation, stored.get('generation')),
    recovery: recoverySection(stored.get('recovery')),
    automation: section(automationSettingsSchema, DEFAULT_LAB_SETTINGS.automation, stored.get('automation')),
    growth: section(growthSettingsSchema, DEFAULT_LAB_SETTINGS.growth, stored.get('growth')),
  };
}

/**
 * The recovery section, its per-provider switches validated one at a time:
 * absent means on, and a mangled entry falls towards the lab recovering.
 */
function recoverySection(value: unknown): RecoverySettings {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const auto: Record<string, boolean> = {};
  if (raw['auto'] && typeof raw['auto'] === 'object') {
    for (const [provider, on] of Object.entries(raw['auto'] as Record<string, unknown>)) {
      if (typeof on === 'boolean') auto[provider] = on;
    }
  }
  const max = recoverySettingsSchema.shape.maxAttempts.safeParse(raw['maxAttempts']);
  const backoff = recoverySettingsSchema.shape.backoffMinutes.safeParse(raw['backoffMinutes']);
  return {
    auto,
    maxAttempts: max.success ? max.data : DEFAULT_RECOVERY_SETTINGS.maxAttempts,
    backoffMinutes: backoff.success ? backoff.data : DEFAULT_RECOVERY_SETTINGS.backoffMinutes,
  };
}

/**
 * The places section, each place validated on its own: one mangled row drops
 * that place, not the operator's whole list. A home that points at nothing
 * falls back to null.
 */
function placesSection(value: unknown): PlacesSettings {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const seen = new Set<string>();
  const places: Place[] = [];
  for (const entry of Array.isArray(raw['places']) ? raw['places'] : []) {
    const parsed = placeSchema.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    places.push(parsed.data);
  }
  const homeId = typeof raw['homeId'] === 'string' && seen.has(raw['homeId']) ? raw['homeId'] : null;
  return { homeId, places: places.slice(0, 30) };
}

/**
 * The ideas section, its topics validated one at a time: one mangled entry
 * drops that topic alone, not every other topic's research.
 */
function ideasSection(value: unknown): IdeasSettings {
  const base = section(ideasSettingsSchema, DEFAULT_LAB_SETTINGS.ideas, value);
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>)['niches'] : undefined;
  if (!Array.isArray(raw)) return base;
  const seen = new Set<string>();
  const niches: IdeaNiche[] = [];
  for (const entry of raw) {
    const parsed = ideaNicheSchema.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.key)) continue;
    seen.add(parsed.data.key);
    niches.push(parsed.data);
  }
  return { ...base, niches };
}

/**
 * The publishing section, with its overrides validated one account at a time:
 * `section` validates a field whole, and one mistyped entry must not drop
 * every other account's limits back to the defaults.
 */
function publishingSection(value: unknown): PublishingSettings {
  const base = section(publishingSettingsSchema, { ...DEFAULT_LAB_SETTINGS.publishing, accounts: {} }, value);
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>)['accounts'] : undefined;
  const accounts: Record<string, AccountPacing> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [account, entry] of Object.entries(raw as Record<string, unknown>)) {
      const parsed = accountPacingSchema.safeParse(entry);
      if (!account || !parsed.success) continue;
      const clean: AccountPacing = {
        ...(parsed.data.minGapMinutes !== undefined ? { minGapMinutes: parsed.data.minGapMinutes } : {}),
        ...(parsed.data.maxPerDay !== undefined ? { maxPerDay: parsed.data.maxPerDay } : {}),
      };
      if (Object.keys(clean).length > 0) accounts[account] = clean;
    }
  }
  return { ...base, order: publishingOrder(base.order), accounts };
}

/**
 * The platforms section, validated one entry at a time.
 *
 * `section` validates a field whole, so a single mistyped entry would drop
 * every *other* switch back to its default. Here that would mean a typo
 * silently turning three channels back on, which is the failure this section
 * exists to prevent.
 */
function platformsSection(value: unknown): PlatformSettings {
  const read = (raw: unknown, keyIsPlatform: boolean): Record<string, boolean> => {
    const out: Record<string, boolean> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (!key || typeof entry !== 'boolean') continue;
      if (keyIsPlatform && !SOCIAL_PLATFORMS.includes(key as SocialPlatform)) continue;
      out[key] = entry;
    }
    return out;
  };
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return { enabled: read(record['enabled'], true), accounts: read(record['accounts'], false) };
}

/** Whether the lab may post to this platform at all. Absent means on. */
export function platformEnabled(settings: PlatformSettings, platform: SocialPlatform): boolean {
  return settings.enabled[platform] !== false;
}

/** Whether the lab may post to this one channel. Absent means on. */
export function accountEnabled(settings: PlatformSettings, credentialId: string): boolean {
  return settings.accounts[credentialId] !== false;
}

/**
 * Whether a publisher may run: its platform on, and its channel on.
 *
 * A publisher with no account resolved yet is judged on its platform alone —
 * the account check has nothing to read, and refusing on that would stop a
 * post for a reason the operator never set.
 */
export function publisherEnabled(
  settings: PlatformSettings,
  platform: SocialPlatform,
  credentialId: string | null | undefined,
): boolean {
  if (!platformEnabled(settings, platform)) return false;
  return credentialId ? accountEnabled(settings, credentialId) : true;
}

/** Why a publisher was skipped, for the job, the node and the push alert. */
export function switchedOffMessage(input: {
  platform: string;
  account: string | null;
  /** Whether it was the platform that is off, rather than the one channel. */
  wholePlatform: boolean;
}): string {
  return input.wholePlatform
    ? `${input.platform} is switched off in Settings → Publishing, so this post was skipped.`
    : `${input.account ? `"${input.account}"` : 'That channel'} is switched off in Settings → Publishing, so this ${input.platform} post was skipped.`;
}

/** Why a publisher's account is benched, for the job, the node and the push alert. */
export function accountBannedMessage(input: { platform: string; account: string | null; banReason: string | null }): string {
  const who = input.account ? `"${input.account}"` : `This ${input.platform} account`;
  return `${who} is benched (${input.banReason ?? 'policy risk'}) — clear the ban in Settings once it is resolved, so this post was skipped.`;
}

/** Every platform, in the operator's order with any they left out at the end. */
export function publishingOrder(order: readonly SocialPlatform[]): SocialPlatform[] {
  const seen = new Set<SocialPlatform>();
  const out: SocialPlatform[] = [];
  for (const platform of [...order, ...DEFAULT_LAB_SETTINGS.publishing.order, ...SOCIAL_PLATFORMS]) {
    if (seen.has(platform)) continue;
    seen.add(platform);
    out.push(platform);
  }
  return out;
}

function section<T extends Record<string, unknown>>(
  schema: z.ZodObject<z.ZodRawShape>,
  defaults: T,
  value: unknown,
): T {
  if (!value || typeof value !== 'object') return { ...defaults };
  const record = value as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(defaults)) {
    // A field the row does not carry keeps its default and is never assigned.
    // Testing `safeParse` alone is not enough: a schema written with
    // `.default()` parses `undefined` *successfully*, so an absent field would
    // overwrite a real default with undefined. Nothing caught this until a
    // section whose fields carry defaults existed.
    if (!(key in record) || record[key] === undefined) continue;
    const field = schema.shape[key] as z.ZodType | undefined;
    if (field && field.safeParse(record[key]).success) merged[key] = record[key];
  }
  return merged as T;
}
