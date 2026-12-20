import type { PrismaClient } from '@homelab/db';
import type { Redis } from '@homelab/queue';
import { refusalReason } from '@homelab/gateway-providers';
import { FailureCode } from '@homelab/tool-sdk';
import { POST_STATUS_LABELS, resolveLabSettings, type NotificationSettings, type PostStatus } from '@homelab/shared';
import { createLogger } from './logger.js';
import type { PushSender } from './push.js';
import type { AccountProblem } from './account-check.js';
import type { FlowCapacityLow } from './account-watch.js';

/**
 * Telling the operator, on the phone, about the failures that need them.
 *
 * Four kinds, each a toggle in Settings → Publishing → Alerts: content
 * refused, gateway down/back, account issues, and everything else that ended
 * a job. Every kind sends one push notification to every phone signed in
 * (`accountIssues` only rings a phone with account alerts turned on — the
 * same filter the account-check/watch pushes already used before this moved
 * off Discord, 2026-10-09: the phone covers what Discord used to, and a
 * second channel saying the same thing was redundant).
 *
 * Deduplicated in Redis with `SET NX` and a TTL, because every worker runs a
 * processor and each would otherwise send its own copy. Like the approval
 * notifier, it never throws: an alert that could not be sent must not change
 * what happens to the job.
 */
/** Why a post was not made. Picks the alert's words and its dedupe key. */
export type PublishSkipReason = 'daily-limit' | 'switched-off' | 'banned';

export interface FailureNotifier {
  /** A job reached FAILED. */
  jobFailed(jobId: string, errorCode: string): Promise<void>;
  /** A job failed transiently and will retry. */
  jobRetrying(jobId: string, errorCode: string): Promise<void>;
  /** The nightly account check found accounts that need a person. */
  accountCheck(problems: AccountProblem[], checked: number): Promise<void>;
  /** Accounts found signed out or flagged between checks — by a run, or the keep-alive. */
  accountsWentBad(problems: AccountProblem[]): Promise<void>;
  /** A job was parked on an outage for the first time. */
  jobParked(jobId: string, errorCode: string): Promise<void>;
  /** The watcher saw the upstream answer again and released parked jobs. */
  outageEnded(details: { resumed: number; since: Date | null; gateways: string[] }): Promise<void>;
  /** A provider on a reachable gateway reports every account signed out. */
  providerSignedOut(provider: string, detail: string | null): Promise<void>;
  /** Flow has work waiting and almost none of its accounts can take it, for a while now. */
  flowCapacityLow(low: FlowCapacityLow, gateway: string): Promise<void>;
  /** A publisher was skipped because its account had reached its daily cap (ADR 0026). */
  /**
   * A post that was not made: an account at its daily cap, or a platform or
   * channel switched off. `reason` picks the words and the dedupe key,
   * because the two clear differently and need different advice.
   */
  publishSkipped(jobId: string, message: string, reason?: PublishSkipReason): Promise<void>;
  /**
   * The platform itself flagged a post — locked private, API-blocked, or
   * removed. One alert per post per status (deduped for weeks, not hours:
   * this never needs re-sending). Returns whether it actually sent, so the
   * policy guard's sweep can count what is genuinely new.
   */
  policyRisk(post: PolicyRiskPost): Promise<boolean>;
  /** Three or more flagged posts on one account inside two weeks — a pattern, not a bad clip. */
  accountPolicyRisk(details: AccountPolicyRisk): Promise<void>;
  /** A channel's public page changed standing — terminated, gone, or back. Once per channel per state. */
  channelStanding(details: ChannelStandingChange): Promise<void>;
}

export interface ChannelStandingChange {
  credentialId: string;
  accountLabel: string;
  state: 'live' | 'terminated' | 'gone';
  /** YouTube's own words, when it showed them. */
  message: string | null;
  url: string;
}

export interface PolicyRiskPost {
  id: string;
  platform: string;
  title: string;
  url: string | null;
  status: string;
  credentialId: string | null;
  accountLabel: string;
}

export interface AccountPolicyRisk {
  credentialId: string;
  accountLabel: string;
  platform: string;
  count: number;
  windowDays: number;
}

export interface FailureNotifierDeps {
  prisma: PrismaClient;
  redis: Redis;
  /** The phone (docs/mobile.md) — the only channel an alert goes out on. */
  push?: PushSender;
}

const HOUR_MS = 60 * 60 * 1000;
/** Open for as long as an outage may be waited out, so one outage is one alert. */
export const OUTAGE_ALERT_KEY = 'alert:gateway-down';

/** A notice's shape before it becomes one push message: title plus whatever detail lines belong under it. */
interface Notice {
  title: string;
  description: string;
  url?: string;
  /** The phone's Accounts screen, when that is where tapping it should go. */
  screen?: 'accounts';
  fields?: { name: string; value: string }[];
}

export function createFailureNotifier(deps: FailureNotifierDeps): FailureNotifier {
  const logger = createLogger('alerts');

  async function settings(): Promise<NotificationSettings> {
    const rows = await deps.prisma.labSetting.findMany({ where: { key: 'notifications' } });
    return resolveLabSettings(rows).notifications;
  }

  /** Claims `key` for `ttlMs` — true the first time. */
  async function once(key: string, ttlMs: number): Promise<boolean> {
    try {
      return (await deps.redis.set(key, String(Date.now()), 'PX', ttlMs, 'NX')) === 'OK';
    } catch {
      return false;
    }
  }

  /**
   * Sends once per `dedupeKey` per `ttlMs`; always swallows. Returns whether
   * it actually sent, so a caller that needs to know can.
   */
  async function alert(
    kind: 'contentRefused' | 'gatewayOutage' | 'accountIssues' | 'jobFailures',
    notice: Notice,
    dedupe?: { key: string; ttlMs: number },
  ): Promise<boolean> {
    try {
      const config = await settings();
      if (!config[kind]) return false;
      if (dedupe) {
        const claimed = await deps.redis.set(dedupe.key, String(Date.now()), 'PX', dedupe.ttlMs, 'NX');
        if (claimed !== 'OK') return false;
      }
      const body = [notice.description, ...(notice.fields ?? []).map((field) => `${field.name}: ${field.value}`)]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 600);
      const data: Record<string, string> | undefined = notice.screen
        ? { screen: notice.screen }
        : notice.url
          ? { url: notice.url }
          : undefined;
      const sent = await deps.push?.send(
        { title: notice.title, body, ...(data ? { data } : {}) },
        // Only the account-issues kind is gated on the phone's own toggle —
        // the one this channel already had before every other alert moved
        // onto it. The rest go to every phone, as every alert did on Discord.
        kind === 'accountIssues' ? { accountAlert: true } : {},
      );
      logger.info('Sent a push alert', { kind, title: notice.title });
      return Boolean(sent);
    } catch (error) {
      logger.warn('Could not send a push alert', {
        kind,
        title: notice.title,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function describe(jobId: string) {
    const job = await deps.prisma.job.findUnique({
      where: { id: jobId },
      include: { nodeRun: { include: { run: { include: { workflow: { select: { name: true } } } } } } },
    });
    if (!job) return null;
    const run = job.nodeRun?.run ?? null;
    const input = (job.input ?? {}) as Record<string, unknown>;
    const nodeMetadata = (job.nodeRun?.metadata ?? {}) as Record<string, unknown>;
    return {
      job,
      /** Set once the orchestrator has already re-rendered the frame's source scene (ADR 0030). */
      frameRegenerated: Boolean(nodeMetadata['frameRegenerated']),
      /** Set once the wording was rewritten too — rung 2, the last one. */
      wordingRewritten: Boolean(nodeMetadata['wordingRewritten']),
      /** Why the filter refused: a safety refusal needs a different edit. */
      refusalReason: refusalReason(job.error),
      where: run
        ? `${run.workflow.name} · node ${job.nodeRun!.nodeId}`
        : `Job ${job.id} (${job.toolId})`,
      url: run ? dashboardUrl(`/runs/${run.id}`) : dashboardUrl(`/jobs/${job.id}`),
      prompt: typeof input['prompt'] === 'string' ? input['prompt'] : null,
    };
  }

  /**
   * What the automatic recovery already tried, so the alert asks for the edit
   * that is actually left rather than repeating advice the run has spent
   * eight minutes acting on (ADR 0030).
   */
  function ladderStory(about: { frameRegenerated: boolean; wordingRewritten: boolean; refusalReason: string }): string {
    const safety = about.refusalReason === 'safety';
    const frame = safety
      ? 'The character sheet and the opening still were redrawn with an instruction to draw everyone as plainly adult'
      : 'The scene the frame came from was rendered again with an originality instruction';
    if (!about.wordingRewritten) return `${frame}, and this scene was still refused.`;
    const edit = safety
      ? 'Edit the cast on the character sheet node: give the character a stated adult age, adult facial structure and adult clothing, and take out every childlike cue — a filter reads the cluster, not the word "adult".'
      : 'Edit the scene prompts or the cast, then retry the failed nodes.';
    return `${frame}; then the prompt was rewritten and submitted again. Both were refused, so the subject itself is what the filter objects to. ${edit}`;
  }

  const notifier: FailureNotifier = {
    async jobFailed(jobId, errorCode) {
      if (errorCode === FailureCode.CONTENT_REFUSED) {
        const about = await describe(jobId).catch(() => null);
        if (!about) return;
        await alert('contentRefused', {
          title: `Content refused — ${about.where}`,
          description: about.job.error ?? 'The provider refused the content.',
          ...(about.url ? { url: about.url } : {}),
          fields: [
            { name: 'Tool', value: about.job.toolId },
            ...(about.prompt ? [{ name: 'Prompt', value: about.prompt }] : []),
            ...(about.wordingRewritten || about.frameRegenerated
              ? [
                  {
                    name: 'What happened',
                    value: ladderStory(about),
                  },
                ]
              : about.job.remediation
                ? [{ name: 'What to do', value: about.job.remediation }]
                : []),
          ],
        });
        return;
      }
      if (errorCode === FailureCode.UPSTREAM_DOWN || errorCode === FailureCode.SIGNED_OUT) {
        // Only reachable once an outage has outlasted its limit.
        const about = await describe(jobId).catch(() => null);
        if (!about) return;
        await alert('gatewayOutage', {
          title: `Gave up waiting — ${about.where}`,
          description: `The upstream was still unavailable after the full wait, so this node failed. ${about.job.error ?? ''}`,
          ...(about.url ? { url: about.url } : {}),
          fields: [{ name: 'What to do', value: 'Once the gateway is back, retry this job or "Retry failed nodes" on the run.' }],
        });
        return;
      }
      if (errorCode === FailureCode.RATE_LIMITED) {
        await notifier.jobRetrying(jobId, errorCode);
        return;
      }

      // Everything else that ended a job: a permanent tool error, a model that
      // answered wrong. Until now these were silent — the alerts above each
      // cover one cause, and a failure that fit none of them reached nobody.
      // Once per job; a retry that fails again is a new job and a new message.
      const about = await describe(jobId).catch(() => null);
      if (!about) return;
      await alert(
        'jobFailures',
        {
          title: `Failed — ${about.where}`,
          description: about.job.error ?? 'The job failed.',
          ...(about.url ? { url: about.url } : {}),
          fields: [
            { name: 'Tool', value: about.job.toolId },
            ...(about.job.errorCode ? [{ name: 'Code', value: about.job.errorCode }] : []),
            ...(about.job.remediation ? [{ name: 'What to do', value: about.job.remediation }] : []),
          ],
        },
        // Deduped by *cause*, not by job: one message an hour for the same
        // tool failing the same way. Per-job dedupe let a scheduler that
        // re-queued a broken earnings read every minute post the identical
        // alert dozens of times in a night — the channel became noise, and
        // the one alert that mattered was in the middle of it.
        { key: `alert:failed:${about.job.toolId}:${causeKey(about.job.error)}`, ttlMs: HOUR_MS },
      );
    },

    async jobRetrying(jobId, errorCode) {
      if (errorCode === FailureCode.ACCOUNT_FLAGGED) {
        const about = await describe(jobId).catch(() => null);
        if (!about) return;
        const account = /\(account ([^)]+)\)/.exec(about.job.error ?? '')?.[1] ?? 'an account';
        await alert(
          'accountIssues',
          {
            title: `Flow flagged ${account} — "unusual activity"`,
            description:
              `${about.job.error ?? ''}\n\n` +
              'The account is benched for a day (Settings → Generation) and the scene moves on or waits. ' +
              'Nothing to do yet; if it is still flagged tomorrow, sign it in again from Settings → Gateway.',
            screen: 'accounts',
            fields: [{ name: 'Where', value: about.where }],
          },
          // One line per account per day: a flag lasts, and so would the noise.
          { key: `alert:flagged:${account}`, ttlMs: 24 * HOUR_MS },
        );
        return;
      }
      if (errorCode !== FailureCode.RATE_LIMITED) return;
      const about = await describe(jobId).catch(() => null);
      if (!about) return;
      await alert(
        'accountIssues',
        {
          title: `Rate-limited — ${providerOf(about.job.toolId)}`,
          description: about.job.error ?? 'The provider rate-limited the gateway.',
          ...(about.url ? { url: about.url } : {}),
          fields: [
            { name: 'Where', value: about.where },
            ...(about.job.remediation ? [{ name: 'What to do', value: about.job.remediation }] : []),
          ],
        },
        { key: `alert:rate:${providerOf(about.job.toolId)}`, ttlMs: HOUR_MS },
      );
    },

    async jobParked(jobId, errorCode) {
      const about = await describe(jobId).catch(() => null);
      if (!about) return;
      if (errorCode === FailureCode.SIGNED_OUT) {
        await notifier.providerSignedOut(providerOf(about.job.toolId), about.job.error);
        return;
      }
      await alert(
        'gatewayOutage',
        {
          title: 'AI gateway unreachable — work is waiting',
          description:
            `${about.job.error ?? 'The gateway did not answer.'}\n\n` +
            'Waiting nodes spend no attempts. They resume on their own within about a minute of the gateway answering, for up to six hours.',
          ...(about.url ? { url: about.url } : {}),
          fields: [
            { name: 'First to wait', value: about.where },
            ...(about.job.remediation ? [{ name: 'What to do', value: about.job.remediation }] : []),
          ],
        },
        { key: OUTAGE_ALERT_KEY, ttlMs: 7 * HOUR_MS },
      );
    },

    async outageEnded({ resumed, since, gateways }) {
      // Only after a "down" went out: an outage nobody was told about needs
      // no all-clear, and a blip the first retry rode out is not news.
      const opened = await deps.redis.del(OUTAGE_ALERT_KEY).catch(() => 0);
      if (!opened) return;
      const minutes = since ? Math.max(1, Math.round((Date.now() - since.getTime()) / 60_000)) : null;
      await alert('gatewayOutage', {
        title: 'AI gateway is back',
        description: `${resumed} waiting node${resumed === 1 ? '' : 's'} resumed${minutes ? ` after ${minutes} min` : ''}.`,
        ...(gateways.length > 0 ? { fields: [{ name: 'Gateway', value: gateways.join('\n') }] } : {}),
      });
    },

    async accountCheck(problems, checked) {
      const label: Record<string, string> = {
        signed_out: 'signed out',
        flagged: 'flagged by Flow',
        no_project: 'no Flow project',
        page: 'would not load',
        error: 'could not be checked',
      };
      const lines = problems.map((p) => `• ${p.provider} · ${p.email ?? p.account} — ${label[p.state] ?? p.state}`);
      await alert(
        'accountIssues',
        {
          title: `Account check: ${problems.length} of ${checked} need attention`,
          description: `${lines.slice(0, 20).join('\n')}${lines.length > 20 ? `\n…and ${lines.length - 20} more` : ''}\n\nSign them in from Settings → Gateway, or from the phone's Accounts screen.`,
          screen: 'accounts',
        },
        { key: `alert:account-check:${new Date().toISOString().slice(0, 10)}`, ttlMs: 20 * HOUR_MS },
      );
    },

    async accountsWentBad(problems) {
      // Once per account and state for 12 h: the row is what the phone reads,
      // this is only the tap on the shoulder.
      const fresh: AccountProblem[] = [];
      for (const p of problems) if (await once(`alert:account-bad:${p.provider}/${p.account}/${p.state}`, 12 * HOUR_MS)) fresh.push(p);
      if (fresh.length === 0) return;
      const label = (p: AccountProblem) => `${p.provider} · ${p.email ?? p.account} — ${p.state === 'flagged' ? 'flagged by Flow' : 'signed out'}`;
      await alert('accountIssues', {
        title: `${fresh.length} account${fresh.length === 1 ? '' : 's'} went bad while working`,
        description: `${fresh.slice(0, 20).map((p) => `• ${label(p)}`).join('\n')}\n\nSign in from Settings → Gateway, or the phone's Accounts screen.`,
        screen: 'accounts',
      });
    },

    async providerSignedOut(provider, detail) {
      await alert(
        'accountIssues',
        {
          title: `${provider} is signed out on the AI gateway`,
          description:
            `${detail ?? 'Every account is signed out.'}\n\n` +
            'Fix it from Settings → Gateway → Sign in; waiting nodes resume on their own when the gateway reports ready.',
          screen: 'accounts',
        },
        { key: `alert:signed-out:${provider.toLowerCase()}`, ttlMs: HOUR_MS },
      );
    },

    async flowCapacityLow(low, gateway) {
      const lines = low.unusable.slice(0, 12).map((row) => `• ${row.email ?? row.account} — ${row.reason}`);
      const more = low.unusable.length > 12 ? `\n…and ${low.unusable.length - 12} more` : '';
      const text = `${low.usable} of ${low.total} Flow accounts usable, ${low.queued} video(s) waiting`;
      await alert(
        'accountIssues',
        {
          title: `Flow is down to ${low.usable} usable account${low.usable === 1 ? '' : 's'} · ${gateway}`,
          description:
            `${text}.\n\n${lines.join('\n')}${more}\n\n` +
            'An account whose browser failed to start is retried by the gateway on its own; ' +
            'only the signed-out and out-of-credit ones need you (Settings → Gateway).',
          screen: 'accounts',
        },
        { key: 'alert:flow-capacity-low', ttlMs: HOUR_MS },
      );
    },

    async publishSkipped(jobId, message, reason = 'daily-limit') {
      const about = await describe(jobId).catch(() => null);
      if (!about) return;
      const switchedOff = reason === 'switched-off';
      const banned = reason === 'banned';
      await alert(
        'accountIssues',
        {
          title: `Post skipped — ${banned ? 'account benched' : switchedOff ? 'switched off' : 'daily limit'} · ${about.where}`,
          description: message,
          ...(about.url ? { url: about.url } : {}),
          fields: [
            {
              name: 'What to do',
              value: banned
                ? 'This account is benched for a policy risk and will not post again until a person clears it in Settings once the issue is resolved.'
                : switchedOff
                  ? 'Nothing, if that was deliberate. This one clears only when a person turns it back on — switch the platform or the channel on again in Settings → Publishing, and the next run posts.'
                  : 'Nothing, if the limit is right: the next run posts once the day has room. To post more on this account, raise its limit in Settings → Publishing.',
            },
          ],
        },
        // One per job: a skip happens once.
        { key: `alert:${reason}:${jobId}`, ttlMs: 24 * HOUR_MS },
      );
    },

    async policyRisk(post) {
      // `once` rather than `alert`'s own dedupe: this needs to know whether
      // it actually claimed the key, to tell the sweep what is genuinely
      // new, and the key never expires in practice (30 days is "forever" for
      // a status that does not change back on its own).
      const fresh = await once(`alert:policy:${post.id}:${post.status}`, 30 * 24 * HOUR_MS);
      if (!fresh) return false;
      const described = POST_STATUS_LABELS[post.status as Exclude<PostStatus, 'LIVE'>];
      const label = described?.label ?? post.status;
      await alert('accountIssues', {
        title: `${label} — ${post.accountLabel} · ${post.platform}`,
        description:
          `"${post.title}" is now ${label.toLowerCase()} on ${post.platform}.\n\n` +
          (described?.hint ?? 'The platform changed this post\'s standing.'),
        ...(post.url ? { url: post.url } : {}),
      });
      return true;
    },

    async accountPolicyRisk({ credentialId, accountLabel, platform, count, windowDays }) {
      await alert(
        'accountIssues',
        {
          title: `Account at risk — ${accountLabel} · ${platform}`,
          description:
            `${count} posts on this account were locked, API-blocked or removed by the platform in the last ${windowDays} days.\n\n` +
            'That pattern — not any one clip — is what gets an account suspended. Review every flagged post on the Performance page and this ' +
            "account's own standing (YouTube Studio's Channel status, or Meta's Account quality) before it posts again.",
          ...(dashboardUrl('/performance') ? { url: dashboardUrl('/performance')! } : {}),
        },
        // Once a week per account: the pattern does not need re-saying daily.
        { key: `alert:policy-account:${credentialId}`, ttlMs: 7 * 24 * HOUR_MS },
      );
    },

    async channelStanding({ credentialId, accountLabel, state, message, url }) {
      const notice: Notice =
        state === 'terminated'
          ? {
              title: `Channel terminated — ${accountLabel}`,
              description:
                `${message ?? 'YouTube removed this channel.'}\n\n` +
                'Nothing more will be posted to it. Studio\'s appeal page names the policy; the owner has a year to appeal, ' +
                'and may not use or create another channel meanwhile (YouTube\'s circumvention rule).',
              url,
            }
          : state === 'gone'
            ? {
                title: `Channel gone — ${accountLabel}`,
                description: `${message ?? 'YouTube no longer has this channel.'}\n\nNothing more will be posted to it.`,
                url,
              }
            : {
                title: `Channel back — ${accountLabel}`,
                description: 'YouTube shows this channel again (an appeal accepted?). Posting to it is allowed again.',
                url,
              };
      await alert('accountIssues', notice, { key: `alert:channel-standing:${credentialId}:${state}`, ttlMs: 30 * 24 * HOUR_MS });
    },
  };
  return notifier;
}

/** `apiwrapper.flow.image-to-video` → `Flow`. */
export function providerOf(toolId: string): string {
  const parts = toolId.split('.');
  const name = parts[0] === 'apiwrapper' ? (parts[1] ?? parts[0]) : (parts[0] ?? toolId);
  const known: Record<string, string> = {
    flow: 'Flow',
    gemini: 'Gemini',
    qwen: 'Qwen',
    chatgpt: 'ChatGPT',
  };
  return known[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * A link into the dashboard, when the lab knows its own public address.
 * `DASHBOARD_PUBLIC_URL`, else `API_PUBLIC_URL` without its `/api` — the
 * deployment serves both from one origin.
 */
export function dashboardUrl(path: string): string | null {
  const explicit = process.env['DASHBOARD_PUBLIC_URL']?.trim();
  const api = process.env['API_PUBLIC_URL']?.trim();
  const base = explicit || (api ? api.replace(/\/api\/?$/, '') : '');
  if (!/^https?:\/\//.test(base)) return null;
  return `${base.replace(/\/+$/, '')}${path}`;
}

/** A stable key for "the same failure": the message with anything id-shaped or numeric stripped. */
export function causeKey(error: string | null | undefined): string {
  return (error ?? 'unknown')
    .toLowerCase()
    // A cuid, not hex: `c` plus base36. "12+ letters-and-digits with at
    // least one digit" is every job, run and gateway id and never a word.
    .replace(/\b(?=[a-z0-9]*\d)[a-z0-9]{12,}\b/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}
