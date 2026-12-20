import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { open, seal, loadKeyring, type Keyring } from '@homelab/credentials';
import { isTerminalRunStatus, type WorkflowRunStatus } from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { EventsService } from '../events/events.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { sign, verifyBearer, verifyHmac } from './signature.js';

/**
 * Public webhook endpoints.
 *
 * These back the only unauthenticated route in the system besides `/health`,
 * which is why the token is high-entropy and rotatable, the method list is an
 * allowlist, signature verification is available, and every refusal answers the
 * same way (docs/triggers.md).
 */

export interface WebhookRequest {
  token: string;
  method: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  rawBody: Buffer | undefined;
  path: string;
  wait: boolean;
}

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/** Requests per minute per token, before a 429. */
const RATE_LIMIT_PER_MINUTE = 60;
/** A SYNC caller never waits longer than this, whatever the row says. */
const MAX_WAIT_MS = 120_000;

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly keyring: Keyring = loadKeyring();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly events: EventsService,
    private readonly workflows: WorkflowsService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  // ─── The public route ──────────────────────────────────────────────────────

  async receive(request: WebhookRequest): Promise<WebhookResult> {
    const endpoint = await this.db.webhookEndpoint.findUnique({
      where: { token: request.token },
      include: { workflow: true },
    });

    // An unknown token and a disabled one answer identically, and identically
    // to a bad signature. A distinguishable 404 would turn this route into an
    // oracle for guessing which tokens exist.
    if (!endpoint || !endpoint.enabled) {
      throw new UnauthorizedException('Unknown or disabled webhook');
    }

    if (!endpoint.methods.includes(request.method.toUpperCase())) {
      return {
        status: 405,
        body: { error: `This webhook accepts ${endpoint.methods.join(', ')}` },
      };
    }

    if (!(await this.withinRateLimit(endpoint.token))) {
      return { status: 429, body: { error: 'Too many requests' } };
    }

    this.assertAuthentic(endpoint, request);

    const payload = {
      body: request.body ?? null,
      headers: redactHeaders(request.headers),
      query: request.query,
      method: request.method.toUpperCase(),
      path: request.path,
      receivedAt: new Date().toISOString(),
    };

    const run = await this.workflows.run(
      endpoint.workflowId,
      { trigger: 'WEBHOOK', payload, priority: endpoint.priority },
      // No user: the caller is anonymous by construction. The run is owned by
      // the workflow rather than by whoever poked the URL.
      undefined,
    );

    // Fire and forget: a failed counter update must never fail a delivery.
    void this.db.webhookEndpoint
      .update({
        where: { id: endpoint.id },
        data: { lastCalledAt: new Date(), callCount: { increment: 1 } },
      })
      .catch(() => undefined);

    this.logger.log(`Webhook ${endpoint.id} started run ${run.runId}`);

    const wantsWait = request.wait || endpoint.responseMode === 'SYNC';
    if (!wantsWait) {
      return {
        status: 202,
        body: { runId: run.runId, status: 'QUEUED', statusUrl: `/runs/${run.runId}` },
      };
    }

    return this.waitForRun(run.runId, Math.min(endpoint.waitTimeoutMs, MAX_WAIT_MS));
  }

  /**
   * Holds the request until the run reaches a terminal state.
   *
   * Subscribes to the existing event stream rather than polling, and reads the
   * database once at the end — the event is a notification, the row is the
   * truth (ADR 0002, ADR 0003).
   */
  private async waitForRun(runId: string, timeoutMs: number): Promise<WebhookResult> {
    const settled = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        subscription.unsubscribe();
        resolve(false);
      }, timeoutMs);

      const subscription = this.events.asObservable().subscribe((event) => {
        if (
          event.type === 'workflow.run' &&
          event.workflowRunId === runId &&
          isTerminalRunStatus(event.status as WorkflowRunStatus)
        ) {
          clearTimeout(timer);
          subscription.unsubscribe();
          resolve(true);
        }
      });
    });

    if (!settled) {
      // 202, not 504. The run is perfectly valid — the caller merely stopped
      // waiting — and a 5xx invites a retry that would fire the workflow twice.
      return {
        status: 202,
        body: {
          runId,
          status: 'RUNNING',
          statusUrl: `/runs/${runId}`,
          note: 'Still running; the result was not waited for.',
        },
      };
    }

    const run = await this.db.workflowRun.findUnique({
      where: { id: runId },
      include: { nodeRuns: true },
    });
    if (!run) return { status: 202, body: { runId, status: 'UNKNOWN' } };

    // The outputs of the nodes nothing depends on — the workflow's answer.
    const outputs: Record<string, unknown> = {};
    for (const nodeRun of run.nodeRuns) {
      if (nodeRun.status === 'COMPLETED') outputs[nodeRun.nodeId] = nodeRun.output ?? null;
    }

    return {
      status: run.status === 'COMPLETED' ? 200 : 422,
      body: {
        runId,
        status: run.status,
        durationMs:
          run.finishedAt && run.startedAt
            ? run.finishedAt.getTime() - run.startedAt.getTime()
            : null,
        error: run.error,
        outputs,
      },
    };
  }

  private assertAuthentic(
    endpoint: {
      authMode: string;
      secretCiphertext: Uint8Array | null;
      secretIv: Uint8Array | null;
      secretAuthTag: Uint8Array | null;
      secretKeyId: string | null;
      signatureHeader: string;
      timestampHeader: string;
      toleranceSec: number;
      id: string;
    },
    request: WebhookRequest,
  ): void {
    if (endpoint.authMode === 'NONE') return;

    const secret = this.openSecret(endpoint);
    if (!secret) {
      throw new UnauthorizedException('This webhook requires a secret that is not configured');
    }

    const check =
      endpoint.authMode === 'BEARER'
        ? verifyBearer(request.headers['authorization'], secret)
        : verifyHmac({
            // Without the exact bytes there is nothing to verify against.
            raw: request.rawBody ?? Buffer.alloc(0),
            secret,
            provided: request.headers[endpoint.signatureHeader.toLowerCase()],
            timestamp: request.headers[endpoint.timestampHeader.toLowerCase()],
            toleranceSec: endpoint.toleranceSec,
            now: new Date(),
          });

    if (!check.ok) {
      // The reason is logged, never returned: telling a caller *why* their
      // signature failed helps them iterate towards a valid one.
      this.logger.warn(`Webhook ${endpoint.id} rejected: ${check.reason}`);
      throw new UnauthorizedException('Signature verification failed');
    }
  }

  private openSecret(endpoint: {
    id: string;
    secretCiphertext: Uint8Array | null;
    secretIv: Uint8Array | null;
    secretAuthTag: Uint8Array | null;
    secretKeyId: string | null;
  }): string | null {
    if (
      !endpoint.secretCiphertext ||
      !endpoint.secretIv ||
      !endpoint.secretAuthTag ||
      !endpoint.secretKeyId
    ) {
      return null;
    }

    const opened = open(
      {
        ciphertext: Buffer.from(endpoint.secretCiphertext),
        iv: Buffer.from(endpoint.secretIv),
        authTag: Buffer.from(endpoint.secretAuthTag),
        keyId: endpoint.secretKeyId,
        hint: '',
      },
      { id: endpoint.id, type: 'webhook' },
      this.keyring,
    );
    return opened['secret'] ?? null;
  }

  /** Redis INCR with a one-minute window, rather than a new dependency. */
  private async withinRateLimit(token: string): Promise<boolean> {
    try {
      const key = `homelab:webhook-rate:${token}`;
      const count = await this.queue.redis.incr(key);
      if (count === 1) await this.queue.redis.expire(key, 60);
      return count <= RATE_LIMIT_PER_MINUTE;
    } catch {
      // Redis being down must not take the webhooks down with it. Failing open
      // on the *rate limit* is the right direction; authentication above
      // still applies.
      return true;
    }
  }

  // ─── Management ────────────────────────────────────────────────────────────

  async list(workflowId: string) {
    const rows = await this.db.webhookEndpoint.findMany({
      where: { workflowId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => toDto(row));
  }

  /**
   * Creates an endpoint, returning the token and any generated secret **once**.
   * The secret is sealed immediately and cannot be read back afterwards — the
   * same rule the credential vault follows.
   */
  async create(
    workflowId: string,
    input: {
      nodeId: string;
      methods?: string[];
      authMode?: 'NONE' | 'HMAC_SHA256' | 'BEARER';
      responseMode?: 'ASYNC' | 'SYNC';
      waitTimeoutMs?: number;
    },
  ) {
    const workflow = await this.db.workflow.findUnique({ where: { id: workflowId } });
    if (!workflow) throw new NotFoundException(`No workflow ${workflowId}`);

    const existing = await this.db.webhookEndpoint.findUnique({
      where: { workflowId_nodeId: { workflowId, nodeId: input.nodeId } },
    });
    if (existing) {
      throw new BadRequestException(
        'This node already has a webhook URL. Rotate it instead of creating a second one.',
      );
    }

    const id = randomBytes(12).toString('hex');
    const token = randomBytes(16).toString('hex');
    const authMode = input.authMode ?? 'NONE';
    const secret = authMode === 'NONE' ? null : randomBytes(32).toString('base64url');

    const sealed = secret ? seal({ secret }, { id, type: 'webhook' }, this.keyring) : null;

    const row = await this.db.webhookEndpoint.create({
      data: {
        id,
        workflowId,
        nodeId: input.nodeId,
        token,
        methods: input.methods ?? ['POST'],
        authMode,
        ...(sealed ? sealedColumns(sealed) : {}),
        responseMode: input.responseMode ?? 'ASYNC',
        ...(input.waitTimeoutMs ? { waitTimeoutMs: input.waitTimeoutMs } : {}),
      },
    });

    // Shown once, exactly like an API key.
    return { ...toDto(row), token, secret };
  }

  /** New token and new secret. The old ones stop working immediately. */
  async rotate(id: string) {
    const existing = await this.db.webhookEndpoint.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`No webhook ${id}`);

    const token = randomBytes(16).toString('hex');
    const secret =
      existing.authMode === 'NONE' ? null : randomBytes(32).toString('base64url');
    const sealed = secret ? seal({ secret }, { id, type: 'webhook' }, this.keyring) : null;

    const row = await this.db.webhookEndpoint.update({
      where: { id },
      data: {
        token,
        rotatedAt: new Date(),
        ...(sealed ? sealedColumns(sealed) : {}),
      },
    });

    return { ...toDto(row), token, secret };
  }

  async update(id: string, input: { enabled?: boolean; responseMode?: 'ASYNC' | 'SYNC' }) {
    const row = await this.db.webhookEndpoint
      .update({ where: { id }, data: input })
      .catch(() => null);
    if (!row) throw new NotFoundException(`No webhook ${id}`);
    return toDto(row);
  }

  async remove(id: string): Promise<void> {
    const deleted = await this.db.webhookEndpoint.delete({ where: { id } }).catch(() => null);
    if (!deleted) throw new NotFoundException(`No webhook ${id}`);
  }

  /** An example call, for the UI to show. Never includes the secret. */
  exampleSignature(raw: string, secret: string, timestamp: string): string {
    return sign(Buffer.from(raw), secret, timestamp);
  }
}

/**
 * The envelope as Prisma's `Bytes` columns want it.
 *
 * A Node `Buffer` is a view onto a pooled allocation, which does not satisfy
 * the generated `Uint8Array<ArrayBuffer>` type; copying gives a standalone
 * view and removes any chance of the pool being read back later.
 */
function sealedColumns(sealed: {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyId: string;
}) {
  return {
    secretCiphertext: Uint8Array.from(sealed.ciphertext),
    secretIv: Uint8Array.from(sealed.iv),
    secretAuthTag: Uint8Array.from(sealed.authTag),
    secretKeyId: sealed.keyId,
  };
}

/** Explicit field list: the sealed columns must never reach a response. */
function toDto(row: {
  id: string;
  workflowId: string;
  nodeId: string;
  token: string;
  enabled: boolean;
  methods: string[];
  authMode: string;
  signatureHeader: string;
  timestampHeader: string;
  toleranceSec: number;
  responseMode: string;
  waitTimeoutMs: number;
  lastCalledAt: Date | null;
  callCount: number;
  rotatedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    workflowId: row.workflowId,
    nodeId: row.nodeId,
    /** The URL is not a secret in the sense the signature is, but it is the
     *  only thing standing between the internet and this workflow when auth is
     *  NONE — so it is shown to the operator and never logged. */
    url: `/webhooks/${row.token}`,
    enabled: row.enabled,
    methods: row.methods,
    authMode: row.authMode,
    signatureHeader: row.signatureHeader,
    timestampHeader: row.timestampHeader,
    toleranceSec: row.toleranceSec,
    responseMode: row.responseMode,
    waitTimeoutMs: row.waitTimeoutMs,
    lastCalledAt: row.lastCalledAt?.toISOString() ?? null,
    callCount: row.callCount,
    rotatedAt: row.rotatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Strips headers that carry credentials before the payload is persisted.
 *
 * The whole header set is written into `Job.input` so a node can bind to it,
 * and from there it is rendered on the job detail page and included in an
 * export. An `authorization` header sitting in that row would be a stored
 * credential nobody meant to keep.
 */
function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const dropped = new Set([
    'authorization',
    'cookie',
    'x-api-key',
    'proxy-authorization',
    'x-homelab-signature',
  ]);
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!dropped.has(name.toLowerCase())) kept[name] = value;
  }
  return kept;
}
