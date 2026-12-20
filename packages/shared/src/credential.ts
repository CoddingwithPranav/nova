import { z } from 'zod';

/**
 * Credentials: what the platform stores on a user's behalf so a workflow can
 * reach an external service without the secret ever entering the graph.
 *
 * A workflow node stores a credential **id**. The plaintext is decrypted in the
 * worker, at the moment the tool asks for it, and never reaches the graph JSON,
 * a Job row, an export, or any API response (docs/credentials.md).
 */

// ─── The catalogue ───────────────────────────────────────────────────────────

/**
 * A credential's *type* is its contract, not its vendor: it names the shape of
 * the fields and therefore which tools can use it. A tool asks for a type; the
 * selector offers the saved credentials of that type.
 *
 * The catalogue lives here, in code, rather than in a table. A table would be a
 * second place a provider's fields are described — one that drifts from the
 * tools that read them the first time a field is renamed. Same argument as
 * ADR 0008, one level down.
 */
export const credentialFieldSpecSchema = z.object({
  name: z.string(),
  label: z.string(),
  /**
   * Secret fields are sealed and never returned. Non-secret ones (an SMTP host,
   * a port, a base URL) are stored in the clear so the settings form can show
   * and edit them without making the operator retype the password beside them.
   */
  secret: z.boolean(),
  required: z.boolean().default(true),
  placeholder: z.string().optional(),
  help: z.string().optional(),
  /** A closed set renders as a select rather than a text input. */
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  default: z.string().optional(),
  /**
   * Written by a flow rather than typed by a person — an OAuth access token,
   * its refresh token.
   *
   * The settings form does not render an input for one. A managed field shown
   * as an empty text box invites someone to paste something into it, and
   * whatever they paste will be overwritten by the next token refresh without
   * explanation.
   */
  managed: z.boolean().default(false),
});
export type CredentialFieldSpec = z.infer<typeof credentialFieldSpecSchema>;

/**
 * How a credential of this type is obtained.
 *
 * `fields` is a person pasting a key. `oauth2` is a redirect to the provider,
 * a consent screen, and a callback that writes tokens nobody ever sees — which
 * is the only way to reach YouTube, and later Instagram and TikTok, because
 * none of them issues a long-lived key at all. `external` is a grant this
 * panel cannot conduct, connected on the feature's own page instead — see the
 * `auth` field below.
 */
export const oauthSpecSchema = z.object({
  authorizeUrl: z.string(),
  tokenUrl: z.string(),
  /** What the consent screen asks for. Kept minimal — each one is a grant. */
  scopes: z.array(z.string()).min(1),
  /**
   * Google's word for "issue a refresh token". Without it the grant lasts an
   * hour, which is useless for a workflow that runs on a schedule.
   */
  accessType: z.string().optional(),
  /**
   * Forcing the consent screen. Google reissues a refresh token *only* on
   * first consent, so a re-connect without `prompt=consent` returns an access
   * token and no refresh token — and the credential silently stops working an
   * hour later.
   */
  prompt: z.string().optional(),
  /** Extra authorize-URL parameters a provider requires. */
  extraAuthParams: z.record(z.string(), z.string()).optional(),
  usesPkce: z.boolean().default(false),
  /**
   * What the provider calls the client id. TikTok alone says `client_key`, on
   * the authorize URL and on every token request, and answers a request that
   * says `client_id` with a bare "invalid client".
   */
  clientIdParam: z.string().default('client_id'),
  /** Google separates scopes with a space; Meta and TikTok with a comma. */
  scopeSeparator: z.string().default(' '),
  /**
   * How the grant is kept alive — no two providers agree.
   *
   * - `refresh`: the standard refresh-token grant (Google, TikTok).
   * - `instagram`: no refresh token at all. The code buys a one-hour token,
   *   exchanged at once (`ig_exchange_token`) for a 60-day one, which is then
   *   renewed by presenting *itself* (`ig_refresh_token`) — so a lapsed token
   *   cannot be renewed and needs a person.
   * - `facebook`: the code buys a short user token, exchanged
   *   (`fb_exchange_token`) for a 60-day one. What the nodes use are the Page
   *   tokens read with it, and a Page token obtained from a long-lived user
   *   token **does not expire** — so there is nothing to refresh.
   */
  tokenStyle: z.enum(['refresh', 'instagram', 'facebook']).default('refresh'),
  /** Where a short-lived token is traded for a long-lived one (Instagram). */
  longLivedUrl: z.string().optional(),
  /** Where a long-lived token renews itself, when that is not `tokenUrl`. */
  refreshUrl: z.string().optional(),
  /**
   * How early to renew. Two minutes for an hour-long token; days for a 60-day
   * one, because Instagram refuses to renew a token that has already lapsed.
   */
  refreshSkewMs: z.number().int().min(0).optional(),
});
export type OAuthSpec = z.infer<typeof oauthSpecSchema>;

export const credentialTypeSpecSchema = z.object({
  type: z.string(),
  label: z.string(),
  description: z.string(),
  /** A brand mark id the dashboard knows, or a lucide icon name. */
  icon: z.string(),
  docsUrl: z.string().optional(),
  /** Shown in the settings panel so a first-time setup needs no other tab. */
  setupSteps: z.array(z.string()).default([]),
  fields: z.array(credentialFieldSpecSchema),
  /**
   * Defaulted, so every credential type that existed before OAuth did keeps
   * working untouched — the property that made this an addition rather than a
   * migration.
   *
   * `external` means **this panel cannot connect it**, and must link to the
   * page that can rather than showing a Connect button that would fail.
   * Antigravity is the case: its OAuth client id and secret are compiled into
   * `@cortexkit/antigravity-auth-core`, its redirect is fixed at
   * `http://localhost:51121/oauth-callback` rather than the lab's own
   * callback, and one consent can add several accounts at once. Every one of
   * those breaks an assumption `oauthSpecSchema` is built on, and forcing it
   * through would break the generic flow for the providers that do fit.
   */
  auth: z.enum(['fields', 'oauth2', 'external']).default('fields'),
  /**
   * Where an `external` type is connected. A dashboard route, so the
   * Integrations card can link straight to it.
   */
  externalSetupPath: z.string().optional(),
  oauth: oauthSpecSchema.optional(),
  /**
   * Whether the scheduler treats credentials of this type as interchangeable
   * workers, one job at a time per slot.
   *
   * Only true where a second account genuinely buys a second worker. Adding a
   * second Groq key does not: the free tier is per account but the node holds
   * no exclusive session, so there is nothing to ration. Kaggle does, because
   * a run occupies the account's notebook for its whole duration.
   *
   * Defaulted false, so every existing type is untouched.
   */
  pooled: z.boolean().default(false),
  /**
   * The independent capacities one credential of this type fronts, for a
   * pooled type whose slots are not one number.
   *
   * An AI gateway runs a Gemini call and a Flow render together but never two
   * Flow renders, so each lane has its own slot count on the row
   * (`poolLanes`). A tool names its lane in `resources.lane`; a lane with no
   * entry on the row falls back to `poolSlots`. Empty for every other type.
   */
  lanes: z
    .array(
      z.object({
        name: z.string().min(1),
        label: z.string(),
        /** What a fresh credential gets, before a Test suggests better. */
        defaultSlots: z.number().int().min(0).max(16),
        help: z.string().optional(),
      }),
    )
    .default([]),
});
export type CredentialTypeSpec = z.infer<typeof credentialTypeSpecSchema>;

/**
 * A credential's slots for one lane: its own `poolLanes` entry, else the
 * type's declared default for that lane, else its plain `poolSlots`. One
 * function, because the scheduler and the System page must agree.
 */
export function laneSlotsFor(
  row: { type: string; poolSlots: number; poolLanes: unknown },
  lane: string | null,
): number {
  if (lane && row.poolLanes && typeof row.poolLanes === 'object' && !Array.isArray(row.poolLanes)) {
    const declared = (row.poolLanes as Record<string, unknown>)[lane];
    if (typeof declared === 'number' && Number.isFinite(declared)) {
      return Math.max(0, Math.floor(declared));
    }
  }
  // `poolSlots: 0` takes a credential out of rotation entirely — the documented
  // way to bench an account — and a lane default must not put it back. Seen
  // live: a benched credential pointing at a down tunnel took every Flow
  // render and answered 530 for each.
  if (row.poolSlots <= 0) return 0;
  if (lane) {
    const fallback = credentialTypeSpec(row.type)?.lanes.find((entry) => entry.name === lane);
    if (fallback) return fallback.defaultSlots;
  }
  return row.poolSlots;
}

/** `{ lane: slots }`, the shape `poolLanes` holds. */
export const poolLanesSchema = z.record(z.string().min(1), z.number().int().min(0).max(16));
export type PoolLanes = z.infer<typeof poolLanesSchema>;

/**
 * The catalogue as written, before defaults are applied.
 *
 * Declared as the schema's *input* type and parsed below rather than typed as
 * the output directly. That is what lets a new field with a default — `auth`,
 * `managed` — be added without editing all six entries that predate it, and it
 * validates the catalogue at import time, so a malformed entry fails at
 * process start rather than when someone opens the settings page.
 */
const CATALOGUE: readonly z.input<typeof credentialTypeSpecSchema>[] = [
  {
    type: 'groq',
    label: 'Groq',
    description: 'Fast inference for open models. Used by the AI nodes.',
    icon: 'groq',
    docsUrl: 'https://console.groq.com/keys',
    setupSteps: [
      'Sign in at console.groq.com.',
      'Open API Keys and create a new key.',
      'Paste it below — Groq shows the key only once.',
    ],
    fields: [
      {
        name: 'apiKey',
        label: 'API key',
        secret: true,
        required: true,
        placeholder: 'gsk_…',
      },
    ],
  },
  {
    type: 'gemini',
    label: 'Google AI Studio (Gemini)',
    description:
      'Gemini over the API, with an AI Studio key. Chat, JSON and text-to-speech — the Flash ' +
      'and Flash TTS models are in the free tier; nothing paid is chosen for you.',
    icon: 'gemini',
    docsUrl: 'https://aistudio.google.com/apikey',
    setupSteps: [
      'Sign in at aistudio.google.com with the Google account — a Google AI Pro subscription is a different thing and does not include a key.',
      'Open "Get API key" and create one; no billing is needed for the free tier.',
      'Paste it below. Press Test: it lists the models the key can use and how many speak.',
      'Free-tier limits are per project and per day. A 429 from a node is that limit — the scheduler retries after the wait Google names.',
      'Read docs/guide/platform-compliance.md before publishing what these make.',
    ],
    fields: [
      {
        name: 'apiKey',
        label: 'API key',
        secret: true,
        required: true,
        placeholder: 'AIza…',
      },
    ],
  },
  {
    type: 'kokoro',
    label: 'Kokoro TTS (self-hosted)',
    description:
      'An open-weight text-to-speech server the lab runs itself — English, Hindi and seven other ' +
      'languages, on a CPU, with no quota and nothing leaving the machine.',
    icon: 'kokoro',
    docsUrl: 'https://github.com/remsky/Kokoro-FastAPI',
    setupSteps: [
      'It runs as the `kokoro` service in the compose stack — `pnpm infra:up` locally, and a deploy on the server.',
      'The base URL is http://localhost:8880 under `pnpm dev` and http://kokoro:8880 on the server (inside the compose network).',
      'A private hostname must be in HTTP_ALLOWED_HOSTS, or the SSRF guard refuses it at connect time. deploy.sh adds `kokoro`; local .env carries `localhost`.',
      'Press Test: it reads the voice list. Hindi voices are hf_alpha, hf_beta, hm_omega and hm_psi.',
    ],
    fields: [
      {
        name: 'baseUrl',
        label: 'Base URL',
        secret: false,
        required: true,
        default: 'http://localhost:8880',
        placeholder: 'http://kokoro:8880',
        help: 'Where Kokoro-FastAPI listens. No trailing slash.',
      },
      {
        name: 'apiKey',
        label: 'Bearer token',
        secret: true,
        required: false,
        help: 'Kokoro-FastAPI has none by default; only if you put one in front of it.',
      },
    ],
  },
  {
    type: 'discord',
    label: 'Discord',
    description: 'A bot that posts approvals for review and reads the buttons.',
    icon: 'discord',
    docsUrl: 'https://discord.com/developers/applications',
    setupSteps: [
      'Open the Discord Developer Portal and create an application, then a bot under it.',
      'Copy the bot token and paste it below. It is shown once.',
      'Under Installation, invite the bot to your server with the "Send Messages" and "Attach Files" permissions.',
      'No privileged intent is needed. If you turned on Server Members for an earlier version, you can turn it off again.',
      'Right-click the review channel with Developer Mode on, Copy Channel ID, and paste it below.',
    ],
    fields: [
      {
        name: 'botToken',
        label: 'Bot token',
        secret: true,
        required: true,
        help: 'Bot → Reset Token in the Developer Portal.',
      },
      {
        // Not a secret: a channel id is visible to everyone in the server and
        // grants nothing on its own. Storing it in the clear keeps it editable
        // without retyping the token beside it.
        name: 'channelId',
        label: 'Default channel id',
        secret: false,
        required: true,
        placeholder: '1234567890123456789',
        help: 'Where reviews are posted unless a node names another channel.',
      },
    ],
  },
  {
    type: 'kaggle',
    label: 'Kaggle',
    description:
      "Runs the image, video and speech generation nodes on Kaggle's GPUs.",
    icon: 'kaggle',
    docsUrl: 'https://www.kaggle.com/settings/api',
    // A generation occupies the account's notebook for its whole duration, so
    // a second account really is a second worker — which is what `pooled`
    // means here, and why Groq is not pooled despite also being per-account.
    pooled: true,
    setupSteps: [
      'Open kaggle.com/settings/api while signed in.',
      'Under "Legacy API Credentials", choose "Create Legacy API Key". A kaggle.json downloads.',
      'Paste the "username" and "key" from that file below.',
      'Verify your phone on Kaggle if you have not — GPU notebooks are unavailable until you do.',
      'Add a second Kaggle account the same way to run two generations at once.',
    ],
    fields: [
      {
        name: 'username',
        label: 'Username',
        // Not a secret: it is half of the Basic auth pair, but on its own it is
        // just a public Kaggle handle, and it appears in every notebook URL the
        // run view links to. Storing it in the clear keeps it editable.
        secret: false,
        required: true,
        help: 'Your Kaggle handle, not your email address.',
      },
      { name: 'key', label: 'API key', secret: true, required: true },
    ],
  },
  {
    type: 'serper',
    label: 'Serper (Google Search)',
    description: "Google's index behind a small JSON API. Used by the Web Search node.",
    icon: 'serper',
    docsUrl: 'https://serper.dev',
    setupSteps: [
      'Sign up at serper.dev — no card is required.',
      'Copy the API key from the dashboard.',
      'The free grant is 2,500 searches, given once rather than monthly.',
    ],
    fields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  },
  {
    type: 'tavily',
    label: 'Tavily',
    description: 'Search that returns extracted prose, shaped for feeding a model.',
    icon: 'tavily',
    docsUrl: 'https://app.tavily.com',
    setupSteps: [
      'Sign up at tavily.com and copy the key from the dashboard.',
      'A basic search costs one credit; this node never asks for the two-credit advanced depth.',
    ],
    fields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  },
  {
    type: 'smtp',
    label: 'Email (SMTP)',
    description:
      'Any mailbox that speaks SMTP — Gmail with an app password, Fastmail, Proton Bridge, a company relay.',
    icon: 'mail',
    setupSteps: [
      'For Gmail: enable 2-step verification, then create an App Password — your normal password will not work.',
      'Use port 465 with implicit TLS, or 587 with STARTTLS.',
      'The From address must be one the account is allowed to send as.',
    ],
    fields: [
      { name: 'host', label: 'SMTP host', secret: false, required: true, placeholder: 'smtp.gmail.com' },
      { name: 'port', label: 'Port', secret: false, required: true, default: '465' },
      {
        name: 'security',
        label: 'Security',
        secret: false,
        required: true,
        default: 'tls',
        options: [
          { value: 'tls', label: 'Implicit TLS (usually port 465)' },
          { value: 'starttls', label: 'STARTTLS (usually port 587)' },
        ],
      },
      { name: 'user', label: 'Username', secret: false, required: true },
      {
        name: 'password',
        label: 'Password',
        secret: true,
        required: true,
        help: 'For Gmail this is an App Password, not your account password.',
      },
      {
        name: 'from',
        label: 'Default From address',
        secret: false,
        required: true,
        placeholder: 'you@example.com',
      },
    ],
  },
  {
    type: 'maileroo',
    label: 'Maileroo',
    description: 'Transactional email over an HTTP API. Used by the Maileroo node.',
    icon: 'maileroo',
    docsUrl: 'https://maileroo.com/docs',
    setupSteps: [
      'Add and verify your sending domain in the Maileroo dashboard.',
      'Create a sending API key.',
      'The From address must be on the verified domain.',
    ],
    fields: [
      { name: 'apiKey', label: 'API key', secret: true, required: true },
      {
        name: 'from',
        label: 'Default From address',
        secret: false,
        required: true,
        placeholder: 'you@your-verified-domain.com',
      },
    ],
  },
  {
    type: 'cloudflare',
    label: 'Cloudflare Workers AI',
    description: 'Open models on Cloudflare, with a shared daily allowance.',
    icon: 'cloudflare',
    docsUrl: 'https://developers.cloudflare.com/workers-ai/get-started/rest-api/',
    setupSteps: [
      'Copy your account id from the Cloudflare dashboard.',
      'Create an API token with the Workers AI permission.',
      'The free allowance is 10,000 neurons a day and does not overspend — requests fail rather than bill.',
    ],
    fields: [
      { name: 'accountId', label: 'Account id', secret: false, required: true },
      { name: 'apiToken', label: 'API token', secret: true, required: true },
    ],
  },
  {
    type: 'pexels',
    label: 'Pexels',
    description: 'Free stock photos and video. Used by the Pexels node.',
    icon: 'pexels',
    docsUrl: 'https://www.pexels.com/api/',
    setupSteps: [
      'Request an API key at pexels.com/api — approval is immediate.',
      'The free tier allows 200 requests an hour and 20,000 a month.',
      'Credit the photographer and link to Pexels wherever you use an asset.',
    ],
    fields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  },
  {
    type: 'unsplash',
    label: 'Unsplash',
    description: 'Free stock photos. Used by the Unsplash node.',
    icon: 'unsplash',
    docsUrl: 'https://unsplash.com/oauth/applications',
    setupSteps: [
      'Register an application at unsplash.com/developers and copy the Access Key.',
      'A demo application allows 50 requests an hour; production access raises it to 5,000.',
      'Crediting the photographer and Unsplash with links is a condition of the API terms.',
    ],
    fields: [{ name: 'accessKey', label: 'Access key', secret: true, required: true }],
  },
  {
    type: 'github',
    label: 'GitHub',
    description: 'Read repositories and open issues. Optional — most reads work without one.',
    icon: 'github',
    docsUrl: 'https://github.com/settings/tokens',
    setupSteps: [
      'Reading public data works with no token, at 60 requests an hour.',
      'A fine-grained token raises that to 5,000 and is required for code search.',
      'Creating issues needs Issues: write; triggering a workflow needs Actions: write.',
    ],
    fields: [{ name: 'token', label: 'Personal access token', secret: true, required: true }],
  },
  {
    type: 'jina',
    label: 'Jina Reader',
    description: 'Turns a web page into clean markdown. Optional — the unkeyed tier works.',
    icon: 'jina',
    docsUrl: 'https://jina.ai/reader/',
    setupSteps: [
      'Reading works with no key at all, at about 20 requests a minute.',
      'A free key at jina.ai raises that to 500 and comes with 10 million tokens.',
    ],
    fields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  },
  {
    type: 'google-api-key',
    label: 'Google API key (read-only)',
    description:
      'Reads public YouTube data without spending an OAuth grant. Used by the YouTube Research node.',
    icon: 'youtube',
    docsUrl: 'https://console.cloud.google.com/apis/credentials',
    setupSteps: [
      'In Google Cloud, enable the YouTube Data API v3 on your project.',
      'Create an API key under Credentials, and restrict it to that API.',
      'A key reads public data only — publishing and analytics need the OAuth connection instead.',
    ],
    fields: [{ name: 'apiKey', label: 'API key', secret: true, required: true }],
  },
  {
    type: 'google-youtube',
    label: 'YouTube (Google)',
    description:
      'Publishes videos and reads analytics for one channel. Used by the YouTube nodes.',
    icon: 'youtube',
    docsUrl: 'https://console.cloud.google.com/apis/credentials',
    auth: 'oauth2',
    setupSteps: [
      'In Google Cloud, create a project and enable both the YouTube Data API v3 and the YouTube Analytics API.',
      'Create an OAuth client of type "Web application".',
      'Add this lab\'s callback as an authorised redirect URI — it is shown beside this form.',
      'Paste the client id and secret below, save, then press Connect to grant access.',
      'While the consent screen is in Testing, add your own Google account as a test user or the grant expires after seven days.',
      'A channel connected before earnings were added must press Connect again: the revenue scope is only granted at consent, and without it every revenue read is refused.',
    ],
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: [
        // Upload is its own scope and is the narrowest that can publish.
        'https://www.googleapis.com/auth/youtube.upload',
        // Needed for playlists, thumbnails and metadata updates.
        'https://www.googleapis.com/auth/youtube',
        // Analytics is a separate API with a separate, read-only grant.
        'https://www.googleapis.com/auth/yt-analytics.readonly',
        // Revenue is a *third* grant, on top of the analytics one. Without it
        // every monetary metric is refused; with it, a channel outside the
        // Partner Program answers 403 — which is how the lab knows a channel
        // is not monetised without a separate question to ask
        // (docs/tools/youtube-revenue.md).
        'https://www.googleapis.com/auth/yt-analytics-monetary.readonly',
      ],
      // Without `offline` Google issues no refresh token, and the credential
      // stops working an hour later — on a schedule, that means overnight.
      accessType: 'offline',
      // Google reissues a refresh token only on first consent. Forcing the
      // screen is what makes re-connecting actually repair a broken grant
      // rather than appearing to and failing an hour afterwards.
      // `select_account` is what lets a second channel be connected at all:
      // without it Google silently reuses whichever account the browser is
      // signed into, and "Connect another account" connects the same one.
      prompt: 'consent select_account',
    },
    fields: [
      { name: 'clientId', label: 'OAuth client id', secret: false, required: true },
      { name: 'clientSecret', label: 'OAuth client secret', secret: true, required: true },
      // Written by the callback and by every refresh. Never typed by hand, so
      // never rendered as an input someone could paste into.
      { name: 'accessToken', label: 'Access token', secret: true, required: false, managed: true },
      { name: 'refreshToken', label: 'Refresh token', secret: true, required: false, managed: true },
    ],
  },
  {
    type: 'instagram',
    label: 'Instagram',
    description:
      'Publishes Reels and reads their insights for one Instagram professional account. Connect one credential per account.',
    icon: 'instagram',
    docsUrl: 'https://developers.facebook.com/apps/',
    auth: 'oauth2',
    setupSteps: [
      'Switch the Instagram account to Professional (Creator or Business) in the Instagram app.',
      'At developers.facebook.com, create an app, add the "Instagram" product and choose "API setup with Instagram login".',
      'Under "Instagram business login", add this lab\'s callback as an OAuth redirect URI — it is shown beside this form.',
      'Under App roles → Roles, add the Instagram account as an Instagram Tester, then accept the invite in Instagram (Settings → Website permissions → Tester invites).',
      'Paste the Instagram app id and secret below, save, then press Connect.',
    ],
    oauth: {
      authorizeUrl: 'https://www.instagram.com/oauth/authorize',
      tokenUrl: 'https://api.instagram.com/oauth/access_token',
      longLivedUrl: 'https://graph.instagram.com/access_token',
      refreshUrl: 'https://graph.instagram.com/refresh_access_token',
      scopes: [
        'instagram_business_basic',
        'instagram_business_content_publish',
        'instagram_business_manage_insights',
      ],
      scopeSeparator: ',',
      tokenStyle: 'instagram',
      // Always ask who is signing in. Without it Instagram reuses the session
      // the browser already has, and a second account cannot be connected.
      extraAuthParams: { force_reauth: 'true' },
      // A 60-day token that Instagram will not renew once it has lapsed:
      // renew a week early, so a quiet fortnight never kills the credential.
      refreshSkewMs: 7 * 24 * 60 * 60 * 1000,
    },
    fields: [
      { name: 'clientId', label: 'Instagram app id', secret: false, required: true },
      { name: 'clientSecret', label: 'Instagram app secret', secret: true, required: true },
      { name: 'accessToken', label: 'Access token', secret: true, required: false, managed: true },
    ],
  },
  {
    type: 'facebook-pages',
    label: 'Facebook Pages',
    description:
      'Publishes Reels to the Facebook Pages you manage and reads their insights. One connection covers every Page; each node picks one.',
    icon: 'facebook',
    docsUrl: 'https://developers.facebook.com/apps/',
    auth: 'oauth2',
    setupSteps: [
      'At developers.facebook.com, open (or create) your app and add the "Manage everything on your Page" use case, or the Facebook Login product.',
      'Add this lab\'s callback as a Valid OAuth Redirect URI — it is shown beside this form.',
      'You must be an admin of each Page, and have a role on the app while it is in Development mode.',
      'Paste the app id and secret below (App settings → Basic), save, then press Connect and tick every Page you want to publish to.',
      'Added a Page later? Press Connect again — the Page list is read when you connect.',
    ],
    oauth: {
      authorizeUrl: 'https://www.facebook.com/v26.0/dialog/oauth',
      tokenUrl: 'https://graph.facebook.com/v26.0/oauth/access_token',
      scopes: [
        'pages_show_list',
        'pages_read_engagement',
        'pages_manage_posts',
        'read_insights',
        // Pages owned by a business portfolio are missing from /me/accounts
        // without it, which reads as "no Pages found".
        'business_management',
      ],
      scopeSeparator: ',',
      tokenStyle: 'facebook',
      // Re-ask for Pages each time, so a Page ticked off at the first connect
      // can be added by connecting again.
      extraAuthParams: { auth_type: 'rerequest' },
    },
    fields: [
      { name: 'clientId', label: 'Meta app id', secret: false, required: true },
      { name: 'clientSecret', label: 'Meta app secret', secret: true, required: true },
      {
        name: 'configId',
        label: 'Login configuration id',
        secret: false,
        required: false,
        help: 'Only for a "Facebook Login for Business" app — its configuration id replaces the scope list. Leave blank otherwise.',
      },
      { name: 'accessToken', label: 'User token', secret: true, required: false, managed: true },
      { name: 'pageTokens', label: 'Page tokens', secret: true, required: false, managed: true },
    ],
  },
  {
    type: 'tiktok',
    label: 'TikTok',
    description:
      'Posts videos and reads their stats for one TikTok account. Until your app passes TikTok\'s audit, every post is private (only you can see it).',
    icon: 'tiktok',
    docsUrl: 'https://developers.tiktok.com/apps/',
    auth: 'oauth2',
    setupSteps: [
      'At developers.tiktok.com, create an app and add the Login Kit and Content Posting API products; enable Direct Post.',
      'Add the scopes user.info.basic, user.info.stats, video.publish and video.list.',
      'Add this lab\'s callback as a Login Kit redirect URI — it must be https, so connect TikTok on the deployed lab.',
      'While the app is unaudited, add your TikTok account as a target user (Sandbox → Target users).',
      'Paste the client key and secret below, save, then press Connect.',
    ],
    oauth: {
      authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
      tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
      scopes: ['user.info.basic', 'user.info.stats', 'video.publish', 'video.list'],
      scopeSeparator: ',',
      clientIdParam: 'client_key',
      tokenStyle: 'refresh',
      // Show the login page even when the browser is signed in, so a second
      // account can be chosen.
      extraAuthParams: { disable_auto_auth: '1' },
    },
    fields: [
      { name: 'clientId', label: 'Client key', secret: false, required: true },
      { name: 'clientSecret', label: 'Client secret', secret: true, required: true },
      { name: 'accessToken', label: 'Access token', secret: true, required: false, managed: true },
      { name: 'refreshToken', label: 'Refresh token', secret: true, required: false, managed: true },
    ],
  },
  {
    type: 'youtube-studio',
    label: 'YouTube channel (gateway)',
    description:
      'One YouTube channel, posted to through YouTube Studio itself by the AI gateway, signed in as you. ' +
      'Holds no secret: it names the gateway account (a Firefox profile) and the channel. ' +
      'Used by the YouTube Studio nodes; pacing, daily caps and the channel switches key on it.',
    icon: 'youtube',
    docsUrl: 'https://studio.youtube.com/',
    setupSteps: [
      'Sign in to YouTube in a Firefox profile and import it from Settings → Gateway (or sign in there).',
      'Settings → Gateway → Add channels lists every channel each signed-in Google account manages and creates one of these per channel you tick.',
      'By hand: the gateway account is the profile id from GET /youtube/v1/accounts; the channel id (UC…) is in GET /youtube/v1/channels.',
    ],
    fields: [
      { name: 'gatewayAccount', label: 'Gateway account', secret: false, required: true, help: 'The Firefox profile id the gateway knows this Google account by.' },
      { name: 'channelId', label: 'Channel id', secret: false, required: true, placeholder: 'UC…' },
      { name: 'channelTitle', label: 'Channel name', secret: false, required: false },
    ],
  },
  {
    type: 'facebook-studio',
    label: 'Facebook Page (gateway)',
    description:
      'One Facebook Page, posted to through Meta Business Suite by the AI gateway, signed in as you. ' +
      'Holds no secret: it names the gateway account (a Firefox profile) and the Page. ' +
      'Used by the Business Suite nodes; pacing, daily caps and the channel switches key on it.',
    icon: 'facebook',
    docsUrl: 'https://business.facebook.com/',
    setupSteps: [
      'Sign in to Facebook inside the Firefox profile that already holds your Google account, then import it from Settings → Gateway.',
      'Settings → Gateway → Add channels lists every Page that login manages and creates one of these per Page you tick.',
      'By hand: the gateway account is the profile id from GET /facebook/v1/accounts; the Page id is in GET /facebook/v1/pages.',
    ],
    fields: [
      { name: 'gatewayAccount', label: 'Gateway account', secret: false, required: true, help: 'The Firefox profile id the gateway knows this Facebook login by.' },
      { name: 'pageId', label: 'Page id', secret: false, required: true },
      { name: 'pageName', label: 'Page name', secret: false, required: false },
    ],
  },
  {
    type: 'api-wrapper',
    label: 'AI gateway',
    description:
      'The self-hosted FastAPI gateway that drives personal Google Flow, Gemini, Qwen, ' +
      'ChatGPT and Google AI Mode accounts. One credential serves every gateway node — ' +
      'chat, deep research, image, video and music.',
    icon: 'api-wrapper',
    docsUrl: 'https://github.com/',
    // One gateway holds one browser session per provider, so a generation
    // occupies it for its whole duration — the same argument as Kaggle. A
    // second gateway (another machine, another set of accounts) is a second
    // worker, and `poolSlots` on each row is what the scheduler counts.
    pooled: true,
    // From the gateway's own concurrency table (docs/integration.md §A6):
    // ChatGPT one reply per account, Gemini two requests per account, Qwen one
    // for the whole gateway, Flow one video per account (the gateway paces
    // each account's batches and rests itself), Google AI Mode one query.
    // Press Test and the lab reads the account roster and suggests these.
    lanes: [
      { name: 'gemini', label: 'Gemini', defaultSlots: 2, help: 'Two per signed-in Google account.' },
      { name: 'gemini-music', label: 'Gemini music', defaultSlots: 1, help: 'One track at a time for the whole gateway. Each is made in the Gemini app in its own Firefox, under the gateway\'s browser cap: a lofi mix sending five at once had four fail "every slot busy" while one played (nova, 2026-10-19).' },
      { name: 'flow', label: 'Flow', defaultSlots: 1, help: 'One per signed-in Google account. The gateway paces each account itself — batches, pauses, rests — so a slot here is one video in flight.' },
      { name: 'chatgpt', label: 'ChatGPT', defaultSlots: 1, help: 'One per signed-in account.' },
      { name: 'qwen', label: 'Qwen', defaultSlots: 1, help: 'One for the whole gateway.' },
      { name: 'health', label: 'Checks', defaultSlots: 4, help: 'Gateway health reads — cheap, and every content run starts with one.' },
      { name: 'youtube', label: 'YouTube Studio', defaultSlots: 3, help: 'Uploads, edits and analytics reads through Studio, across every channel. The gateway runs one write at a time per Google account and paces them itself — one slot here for the whole lab let a channel-art edit hold every channel\'s upload (nova, 2026-10-19).' },
      { name: 'facebook', label: 'Business Suite', defaultSlots: 3, help: 'Reels and reads through Meta Business Suite, across every Page. The gateway runs one write at a time per Facebook login and paces them itself.' },
      { name: 'tiktok-ads', label: 'TikTok Ads Creative Studio', defaultSlots: 1, help: 'One Firefox session, one account. Ad video generation and inspiration capture share this lane.' },
    ],
    setupSteps: [
      'On a deployed lab the gateway container is seeded automatically; add one by hand only for a gateway elsewhere (`pnpm gateway:up` on a laptop, or a desktop behind `scripts/gateway-tunnel.sh`).',
      'Sign in to the Firefox-driven providers you intend to use — gemini.google.com, labs.google, chat.qwen.ai, chatgpt.com.',
      'For Google AI Mode, load the gateway\'s Chrome extension and set BROWSER_AGENT_TOKEN on both sides.',
      'Set WRAPPER_API_KEY in the gateway\'s .env unless it is on trusted loopback, and paste it below.',
      'Give the base URL below, e.g. http://127.0.0.1:8000 — no trailing path.',
      'A gateway on a private address needs its host in HTTP_ALLOWED_HOSTS, or the SSRF guard refuses it.',
      'Press Test: it reads which providers are signed in and suggests slots per lane. A Flow render and a Gemini track then run side by side; two Flow renders never do.',
    ],
    fields: [
      {
        name: 'baseUrl',
        label: 'Base URL',
        // Not a secret: it is an address, it appears in every error message the
        // nodes produce, and keeping it readable is what lets it be corrected
        // without re-entering the key.
        secret: false,
        required: true,
        placeholder: 'http://127.0.0.1:8000',
        help: 'Where the gateway listens. No trailing slash and no wrapper prefix.',
      },
      {
        name: 'apiKey',
        label: 'API key',
        secret: true,
        // The gateway allows an empty WRAPPER_API_KEY on trusted loopback, and
        // demanding one here would make the documented local setup unusable.
        required: false,
        help: "The gateway's WRAPPER_API_KEY, sent as the x-api-key header. Leave empty if it has none.",
      },
    ],
  },
  {
    type: 'antigravity',
    label: 'Google Antigravity',
    description:
      'One signed-in Google account with Antigravity access, reached over Google\'s private ' +
      'Cloud Code Assist transport. Add a row per account — each is a worker, and the lab ' +
      'never moves a request from one to another.',
    icon: 'antigravity',
    docsUrl: 'https://antigravity.google',
    // Connected on the Antigravity page, not here: the OAuth client is
    // `auth-core`'s own and its redirect is a fixed localhost port, so the
    // lab's generic `credentials/oauth/callback` flow cannot conduct it.
    auth: 'external',
    externalSetupPath: '/antigravity',
    // One account answers one generation at a time. This is not a policy the
    // lab invented — Google treats concurrent traffic on one consumer account
    // as what it looks like — so a second account is genuinely a second
    // worker, and `poolSlots` on each row is what the scheduler counts
    // (docs/adr/0018). There are no lanes: a Gemini turn and a Claude turn on
    // one account contend for the same session.
    pooled: true,
    lanes: [],
    setupSteps: [
      'This is an unofficial client for a private Google API. Google may change it, block it, or restrict the account.',
      'Open Antigravity in the lab and press Connect Google. Each account you connect becomes its own credential here.',
      'Signing in locally completes on 127.0.0.1:51121, which Google\'s OAuth client fixes and nothing can change.',
      'On a deployed lab there is no local browser, so the page shows the authorization URL and takes the redirected URL back — set ANTIGRAVITY_LOCAL_CALLBACK=false there.',
      'Press Test: a quota read is the only check that proves the account can actually generate, because signing in successfully does not.',
      'Leave slots at 1 unless Google says otherwise. Two generations at once on one account is the thing this rations.',
    ],
    // Every field is written by the connect flow, so none renders an input.
    // The refresh token is the only secret; the projects are addresses Google
    // resolved and are shown so a failing account can be recognised.
    fields: [
      {
        name: 'email',
        label: 'Google account',
        secret: false,
        required: false,
        managed: true,
        help: 'Which account this row is. Read from the grant.',
      },
      {
        name: 'refreshToken',
        label: 'Refresh token',
        secret: true,
        required: true,
        managed: true,
        help: 'Reusable until Google invalidates it. Treat a backup of it as a password.',
      },
      {
        name: 'projectId',
        label: 'Project',
        secret: false,
        required: false,
        managed: true,
        help: 'The Antigravity project Google resolved for this account.',
      },
      {
        name: 'managedProjectId',
        label: 'Managed project',
        secret: false,
        required: false,
        managed: true,
        help: 'Set for a Workspace or business account, which Antigravity places in one.',
      },
    ],
  },
  {
    type: 'http-bearer',
    label: 'HTTP bearer token',
    description: 'A generic token sent as `Authorization: Bearer …`. Used by the HTTP Request node.',
    icon: 'key-round',
    setupSteps: [],
    fields: [{ name: 'token', label: 'Token', secret: true, required: true }],
  },
  {
    type: 'google-drive',
    label: 'Google Drive (archive)',
    description:
      'Cold storage for finished videos. Kept and published files older than a week are moved here and read back on demand; MinIO stays the live store.',
    icon: 'google-drive',
    docsUrl: 'https://console.cloud.google.com/apis/credentials',
    auth: 'oauth2',
    setupSteps: [
      'In Google Cloud, enable the Google Drive API on the same project the YouTube credential uses — the OAuth client can be the same one.',
      'Paste the client id and secret below, save, then press Connect and choose the Google account whose Drive holds the space.',
      'The lab creates one folder, "Home Lab archive", and writes only inside it. It cannot see the rest of the Drive.',
      'Set how old a file must be before it moves in Settings → Storage.',
    ],
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: [
        // `drive.file`, not `drive`: the lab sees only files it created. A
        // token that could read the operator's whole Drive is a liability
        // with no use here.
        'https://www.googleapis.com/auth/drive.file',
      ],
      accessType: 'offline',
      prompt: 'consent select_account',
    },
    fields: [
      { name: 'clientId', label: 'OAuth client id', secret: false, required: true },
      { name: 'clientSecret', label: 'OAuth client secret', secret: true, required: true },
      { name: 'accessToken', label: 'Access token', secret: true, required: false, managed: true },
      { name: 'refreshToken', label: 'Refresh token', secret: true, required: false, managed: true },
      // Written by the archive service the first time it needs the folder,
      // so a reconnect to the same Drive finds the same folder rather than
      // making a second one.
      { name: 'folderId', label: 'Archive folder id', secret: false, required: false, managed: true },
    ],
  },
  {
    // Written and read only by the MCP panel (Nova's header, Settings → MCP):
    // one row per server, holding whatever that server needs sent — custom
    // headers, or the OAuth client registration and tokens its own
    // authorization server issued. Each is a JSON document in one sealed
    // field, because an MCP server's shape is its own and not a form.
    type: 'mcp-server',
    label: 'MCP server',
    description: "Secrets for an MCP server Nova calls tools on. Managed from Nova's MCP panel.",
    icon: 'plug',
    auth: 'external',
    externalSetupPath: '/settings?tab=mcp',
    setupSteps: [],
    fields: [
      { name: 'headers', label: 'Headers', secret: true, required: false, managed: true },
      { name: 'oauthClient', label: 'OAuth client', secret: true, required: false, managed: true },
      { name: 'oauthTokens', label: 'OAuth tokens', secret: true, required: false, managed: true },
      { name: 'oauthVerifier', label: 'PKCE verifier', secret: true, required: false, managed: true },
      { name: 'oauthDiscovery', label: 'OAuth discovery', secret: false, required: false, managed: true },
    ],
  },
  {
    type: 'http-basic',
    label: 'HTTP basic auth',
    description: 'A username and password sent as `Authorization: Basic …`.',
    icon: 'key-round',
    setupSteps: [],
    fields: [
      { name: 'username', label: 'Username', secret: false, required: true },
      { name: 'password', label: 'Password', secret: true, required: true },
    ],
  },
  {
    type: 'claude-code',
    label: 'Claude Code (subscription)',
    description:
      'Your Claude Pro or Max subscription, for the Claude Code node — the official CLI, run in a sandbox (docs/coding-agents.md).',
    icon: 'sparkles',
    docsUrl: 'https://code.claude.com/docs/en/authentication',
    // One agent run per account at a time: two sessions on one subscription
    // share its rate limit, and the second only makes the first slower.
    pooled: true,
    setupSteps: [
      'On any computer where Claude Code is installed, run: claude setup-token',
      'Sign in with the Claude account whose subscription the lab should use, and approve.',
      'Copy the long-lived token it prints (it starts sk-ant-oat) and paste it below. It is shown once.',
      'Add a second account the same way to run two agents at once.',
    ],
    fields: [
      {
        name: 'token',
        label: 'Setup token',
        secret: true,
        required: true,
        placeholder: 'sk-ant-oat01-…',
        help: 'From `claude setup-token`. Valid for a year; the lab never sees your password.',
      },
    ],
  },
  {
    type: 'codex',
    label: 'Codex (ChatGPT subscription)',
    description:
      'Your ChatGPT Plus or Pro plan, for the Codex node — the official CLI, run in a sandbox (docs/coding-agents.md).',
    icon: 'chatgpt',
    docsUrl: 'https://learn.chatgpt.com/docs/auth/ci-cd-auth',
    auth: 'external',
    externalSetupPath: '/coding-agents',
    // Codex rotates its tokens and writes them back to auth.json; two runs
    // sharing one file race the rotation and one of them signs the other out.
    pooled: true,
    setupSteps: [
      'Open Coding agents and choose "Sign in with ChatGPT": the lab shows a link and a one-time code.',
      'Open the link, sign in with the ChatGPT account whose plan the lab should use, and enter the code.',
      'Device sign-in must be allowed in ChatGPT → Settings → Security first.',
      'Or paste the contents of ~/.codex/auth.json from a computer where `codex login` has been run.',
    ],
    fields: [
      {
        name: 'authJson',
        label: 'auth.json',
        secret: true,
        required: true,
        help: 'The whole file. The lab keeps the copy Codex refreshes after every run.',
      },
    ],
  },
];

export const CREDENTIAL_TYPES: readonly CredentialTypeSpec[] = CATALOGUE.map((spec) =>
  credentialTypeSpecSchema.parse(spec),
);

const BY_TYPE = new Map(CREDENTIAL_TYPES.map((spec) => [spec.type, spec]));

export function credentialTypeSpec(type: string): CredentialTypeSpec | undefined {
  return BY_TYPE.get(type);
}

export function isKnownCredentialType(type: string): boolean {
  return BY_TYPE.has(type);
}

/** Field names that are sealed, for a type. The rest are stored in the clear. */
export function secretFieldNames(type: string): string[] {
  return (BY_TYPE.get(type)?.fields ?? []).filter((f) => f.secret).map((f) => f.name);
}

export function publicFieldNames(type: string): string[] {
  return (BY_TYPE.get(type)?.fields ?? []).filter((f) => !f.secret).map((f) => f.name);
}

export function isOAuthCredentialType(type: string): boolean {
  return BY_TYPE.get(type)?.auth === 'oauth2';
}

/**
 * Marks a credential "Connect another account" created and that has not yet
 * connected. The API names the row with it and renames it after whoever
 * consents; the dashboard reads it to tell a row the provider never called
 * back on from one that was simply never pressed.
 */
export const OAUTH_PENDING_SUFFIX = '(connecting…)';

/** A row made to connect another account that the provider has not answered. */
export function isPendingOAuthConnection(credential: { name: string; metadata: Record<string, string> }): boolean {
  return credential.name.endsWith(OAUTH_PENDING_SUFFIX) && !credential.metadata['connectedAt'];
}

/**
 * The scopes a connected credential is missing against what its type asks
 * for now.
 *
 * A scope is granted at consent and never afterwards, so a type that gains a
 * scope — YouTube gained the revenue one — leaves every already-connected
 * account short of it, silently: the token still works for everything else and
 * the missing grant surfaces as a 403 from one node, weeks later. This is what
 * lets the Integrations page say "press Connect again" at the moment it
 * matters. Empty for an unconnected row, whose scopes are not yet known.
 */
export function missingOAuthScopes(credential: { type: string; metadata: Record<string, string> }): string[] {
  const spec = BY_TYPE.get(credential.type);
  const granted = credential.metadata['scope'];
  if (!spec?.oauth || !granted || !credential.metadata['connectedAt']) return [];
  const have = new Set(granted.split(/[\s,]+/).filter(Boolean));
  return spec.oauth.scopes.filter((scope) => !have.has(scope));
}

/**
 * How long before expiry a token is treated as already expired.
 *
 * Two minutes, because the alternative is a token that passes the check here
 * and is rejected by the provider a moment later, mid-upload. Refreshing
 * slightly early costs one extra exchange; refreshing slightly late costs a
 * failed publish.
 */
export const OAUTH_EXPIRY_SKEW_MS = 120_000;

/** Whether a stored OAuth credential needs refreshing before it is used. */
export function oauthNeedsRefresh(
  metadata: Record<string, string>,
  now = Date.now(),
  skewMs = OAUTH_EXPIRY_SKEW_MS,
): boolean {
  const expiresAt = metadata['expiresAt'];
  // No recorded expiry means nothing is known about the token's life, and the
  // safe reading is "refresh it" rather than "it is probably fine".
  if (!expiresAt) return true;
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return true;
  return at - skewMs <= now;
}

// ─── API payloads ────────────────────────────────────────────────────────────

export const createCredentialSchema = z.object({
  name: z.string().min(1).max(80),
  type: z.string().refine(isKnownCredentialType, 'Unknown credential type'),
  description: z.string().max(300).optional(),
  /** See `credentialDtoSchema.category`. */
  category: z.string().max(40).optional(),
  /**
   * Every field the type declares, secret and not. The service splits them:
   * secret ones are sealed, the rest are stored as readable metadata.
   */
  values: z.record(z.string(), z.string()),
  /** See `credentialDtoSchema.poolSlots`. Defaults to one for a pooled type. */
  poolSlots: z.number().int().min(0).max(16).optional(),
  /** See `credentialDtoSchema.poolLanes`. Defaults to the type's lane defaults. */
  poolLanes: poolLanesSchema.optional(),
});
export type CreateCredentialInput = z.infer<typeof createCredentialSchema>;

export const updateCredentialSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  description: z.string().max(300).nullable().optional(),
  /** See `credentialDtoSchema.category`. Null clears it. */
  category: z.string().max(40).nullable().optional(),
  /**
   * Partial. A secret field that is absent keeps its stored value, which is
   * what lets someone change an SMTP port without retyping the password.
   */
  values: z.record(z.string(), z.string()).optional(),
  poolSlots: z.number().int().min(0).max(16).optional(),
  poolLanes: poolLanesSchema.nullable().optional(),
});
export type UpdateCredentialInput = z.infer<typeof updateCredentialSchema>;

export const CREDENTIAL_STATUSES = ['UNTESTED', 'OK', 'FAILED'] as const;
export const credentialStatusSchema = z.enum(CREDENTIAL_STATUSES);
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

/**
 * What the API returns. Every field is listed explicitly rather than spread
 * from the row, so a column added later cannot leak by default — which is the
 * failure mode a `...row` would have.
 */
export const credentialDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  description: z.string().nullable(),
  /**
   * What this account is for — "sabzi", "cartoon". Groups several channels on
   * one platform so they can be compared. Descriptive; it never routes a
   * publish.
   */
  category: z.string().nullable(),
  /**
   * The first eight hex of a SHA-256 of the sealed plaintext — enough for an
   * operator to confirm they pasted the right key, and not a prefix of the
   * secret itself.
   */
  hint: z.string(),
  /** Names only, never values. Powers "this credential is missing `password`". */
  secretFields: z.array(z.string()),
  /** Non-secret field values, safe to show and edit. */
  metadata: z.record(z.string(), z.string()),
  status: credentialStatusSchema,
  lastTestedAt: z.iso.datetime().nullable(),
  lastTestError: z.string().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  /**
   * How many jobs may run against this credential at once.
   *
   * Only meaningful for a *pooled* type — one whose credentials the scheduler
   * treats as interchangeable workers. Two Kaggle accounts at one slot each is
   * two parallel generations; zero takes an account out of the rotation
   * without deleting it, which is what you want while one is rate limited
   * (docs/adr/0018).
   */
  poolSlots: z.number().int().nonnegative(),
  /**
   * Slots per lane, for a type that declares lanes. A lane absent here uses
   * `poolSlots`. Null for every other type (docs/adr/0021).
   */
  poolLanes: poolLanesSchema.nullable(),
  /**
   * Set when this account is benched for a policy risk (`policy-guard.ts`, a
   * confirmed strike/termination) — null means it is free to post. There is
   * no auto-release; it clears only through `POST /credentials/:id/unban`.
   */
  bannedAt: z.iso.datetime().nullable(),
  banReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type CredentialDto = z.infer<typeof credentialDtoSchema>;

export const testCredentialResultSchema = z.object({
  status: credentialStatusSchema,
  message: z.string(),
  checkedAt: z.iso.datetime(),
  /** For a type with lanes: what the provider says it can run at once. Applied by the operator, never automatically. */
  suggestedPoolLanes: poolLanesSchema.optional(),
});
export type TestCredentialResult = z.infer<typeof testCredentialResultSchema>;
