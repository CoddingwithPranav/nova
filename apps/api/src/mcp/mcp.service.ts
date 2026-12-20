import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  auth,
  cleanSchema,
  connect,
  effectivePolicy,
  exposedName,
  isUnauthorized,
  LabOAuthProvider,
  listAllTools,
  mergePolicy,
  resultForModel,
  routeTable,
  type Client,
  type ModelResult,
  type OAuthState,
  type OAuthStore,
  type Route,
  type TransportKind,
} from '@homelab/mcp';
import { createGuardedFetch, loadSsrfPolicy } from '@homelab/http-client';
import { HttpBlockedError } from '@homelab/tool-sdk';
import type { AgentTool } from '@homelab/agent';
import {
  MCP_MAX_TOOLS_PER_TURN,
  mcpCachedToolSchema,
  type CreateMcpServer,
  type McpAuthMode,
  type McpCachedTool,
  type McpConnectOutcome,
  type McpServerDto,
  type McpServerStatus,
  type McpToolPolicy,
  type UpdateMcpServer,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { QueueService } from '../queue/queue.service.js';
import { CONFIG, type AppConfig } from '../config.js';

const STATE_TTL_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 120_000;
const stateKey = (state: string) => `mcp:oauth:state:${state}`;

interface ServerRow {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  auth: string;
  credentialId: string | null;
  toolPolicy: unknown;
  tools: unknown;
  toolsAt: Date | null;
  transport: string | null;
  lastError: string | null;
  createdAt: Date;
}

interface Live {
  client: Client;
  transport: TransportKind;
}

/** What a Nova turn gets: the declarations, and where each one goes. */
export interface McpTurnTools {
  tools: AgentTool[];
  routes: Map<string, Route>;
  /** Server names, for the one paragraph of prompt that mentions them. */
  servers: string[];
}

/**
 * MCP servers, from the panel's side and from Nova's (docs/adr/0039).
 *
 * Every byte goes through the guarded fetch — discovery, registration and the
 * event stream included — so an MCP server is held to the SSRF policy a tool
 * is. Secrets live in a vault row of type `mcp-server`; the server row holds
 * the URL, the switches and the cached tool list, which is what a Nova turn
 * reads: a turn never waits on the network to learn what it may call.
 */
@Injectable()
export class McpService implements OnModuleDestroy {
  private readonly logger = new Logger(McpService.name);
  private readonly fetch = createGuardedFetch({ policy: loadSsrfPolicy() });
  /** Open clients, per process. Connected lazily, dropped on any edit. */
  private readonly live = new Map<string, Promise<Live>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
    private readonly queue: QueueService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.drop(id)));
  }

  // ─── Panel ─────────────────────────────────────────────────────────────────

  async list(): Promise<McpServerDto[]> {
    const rows = await this.prisma.client.mcpServer.findMany({ orderBy: { createdAt: 'asc' } });
    return Promise.all(rows.map((row) => this.toDto(row)));
  }

  async get(id: string): Promise<McpServerDto> {
    return this.toDto(await this.row(id));
  }

  async create(input: CreateMcpServer): Promise<McpConnectOutcome> {
    const exists = await this.prisma.client.mcpServer.findUnique({ where: { name: input.name } });
    if (exists) throw new ConflictException(`A server named "${input.name}" is already connected`);

    const headers = input.headers && Object.keys(input.headers).length > 0 ? input.headers : null;
    const mode: McpAuthMode = input.auth ?? (headers ? 'headers' : 'none');
    const row = await this.prisma.client.mcpServer.create({
      data: { name: input.name, url: input.url, auth: mode },
    });
    if (headers) await this.writeSecrets(row.id, { headers: JSON.stringify(headers) });

    // An operator who said nothing about auth is asking the lab to find out:
    // a server that answers with a challenge is an OAuth server.
    return this.probe(row.id, { detectOAuth: input.auth === undefined });
  }

  async update(id: string, input: UpdateMcpServer): Promise<McpServerDto> {
    const row = await this.row(id);
    const data: Record<string, unknown> = {};
    if (input.name !== undefined && input.name !== row.name) {
      const clash = await this.prisma.client.mcpServer.findUnique({ where: { name: input.name } });
      if (clash) throw new ConflictException(`A server named "${input.name}" is already connected`);
      data['name'] = input.name;
    }
    if (input.url !== undefined) data['url'] = input.url;
    if (input.enabled !== undefined) data['enabled'] = input.enabled;
    if (input.auth !== undefined) data['auth'] = input.auth;
    if (input.toolPolicy) {
      data['toolPolicy'] = mergePolicy(policyOf(row), input.toolPolicy, toolsOf(row));
    }
    if (input.headers) {
      // An empty value keeps what is stored: the panel never sees a secret,
      // so it cannot send one back unchanged.
      const stored = (await this.secrets(row)).headers ?? {};
      const next: Record<string, string> = {};
      for (const [name, value] of Object.entries(input.headers)) {
        const kept = value === '' ? stored[name] : value;
        if (kept !== undefined) next[name] = kept;
      }
      await this.writeSecrets(row.id, { headers: JSON.stringify(next) });
    }

    const updated = await this.prisma.client.mcpServer.update({ where: { id }, data });
    // Where it points or how it signs in changed: the open client is for the
    // old answer. A policy edit alone keeps it.
    if (input.url !== undefined || input.auth !== undefined || input.headers || input.enabled === false) {
      await this.drop(id);
    }
    return this.toDto(updated);
  }

  async remove(id: string): Promise<{ deleted: true }> {
    const row = await this.row(id);
    await this.drop(id);
    await this.prisma.client.mcpServer.delete({ where: { id } });
    if (row.credentialId) await this.credentials.remove(row.credentialId).catch(() => undefined);
    return { deleted: true };
  }

  /** Connects afresh and re-reads the tool list. The panel's Test and Refresh. */
  refresh(id: string): Promise<McpConnectOutcome> {
    return this.probe(id, { detectOAuth: false });
  }

  /**
   * Starts an OAuth authorization and returns where to send the operator.
   *
   * Discovery, dynamic client registration and PKCE are the SDK's; the state
   * value is the lab's, bound to the server in Redis and single-use, because
   * the SDK puts it on the URL but leaves checking it to the caller.
   */
  async authorize(id: string): Promise<{ authorizeUrl: string }> {
    const row = await this.row(id);
    if (row.auth !== 'oauth') {
      await this.prisma.client.mcpServer.update({ where: { id }, data: { auth: 'oauth' } });
    }
    const state = randomBytes(24).toString('base64url');
    await this.queue.redis.set(stateKey(state), id, 'PX', STATE_TTL_MS);

    const provider = await this.provider(row, state);
    // A fresh authorization: tokens the server stopped honouring would
    // otherwise short-circuit the flow into a refresh that fails again.
    await provider.invalidateCredentials('tokens');
    const result = await auth(provider, { serverUrl: row.url, fetchFn: this.fetch });
    if (result === 'AUTHORIZED' || !provider.authorizeUrl) {
      throw new BadRequestException('The server authorized without asking — press Refresh.');
    }
    return { authorizeUrl: provider.authorizeUrl.toString() };
  }

  /** The callback: checks the state, redeems the code, connects. */
  async completeAuthorization(params: URLSearchParams): Promise<{ id: string; outcome: McpConnectOutcome }> {
    const state = params.get('state') ?? '';
    const id = state ? await this.queue.redis.getdel(stateKey(state)) : null;
    if (!id) throw new BadRequestException('This authorization expired or was already used. Press Authorize again.');
    const row = await this.row(id);

    const code = params.get('code');
    if (!code) throw new BadRequestException(params.get('error_description') ?? params.get('error') ?? 'No code came back.');

    const provider = await this.provider(row);
    const iss = params.get('iss');
    await auth(provider, {
      serverUrl: row.url,
      authorizationCode: code,
      ...(iss ? { iss } : {}),
      fetchFn: this.fetch,
    });
    await provider.saveCodeVerifier('');
    await this.drop(id);
    return { id, outcome: await this.probe(id, { detectOAuth: false }) };
  }

  /** `<API_PUBLIC_URL>/mcp/oauth/callback`, keeping any path on the base. */
  redirectUri(): string {
    const base = this.config.API_PUBLIC_URL ?? this.config.BETTER_AUTH_URL;
    return new URL('mcp/oauth/callback', `${base.replace(/\/+$/, '')}/`).toString();
  }

  // ─── Nova ──────────────────────────────────────────────────────────────────

  /**
   * The MCP tools a turn may call, from the cache — no network.
   *
   * `off` tools are left out entirely; `ask` tools are `spends`, so they go
   * through the same confirm card as a render. Capped, in a stable order, so
   * a server with two hundred tools cannot crowd out the lab's own — the
   * panel shows the cap and asks for tools to be switched off rather than
   * letting the tail vanish unexplained.
   */
  async turnTools(reserved: ReadonlySet<string>): Promise<McpTurnTools> {
    const rows = await this.prisma.client.mcpServer
      .findMany({ where: { enabled: true }, orderBy: { name: 'asc' } })
      .catch(() => [] as ServerRow[]);

    const entries: (Route & { exposedAs: string; tool: string; spec: McpCachedTool; policy: McpToolPolicy })[] = [];
    for (const row of rows) {
      const policy = policyOf(row);
      for (const tool of [...toolsOf(row)].sort((a, b) => a.name.localeCompare(b.name))) {
        const chosen = effectivePolicy(tool, policy);
        if (chosen === 'off') continue;
        entries.push({
          exposedAs: exposedName(row.name, tool.name),
          serverId: row.id,
          serverName: row.name,
          tool: tool.name,
          title: tool.title ?? tool.annotations?.title ?? tool.name,
          spec: tool,
          policy: chosen,
        });
      }
    }

    const { routes } = routeTable(entries.slice(0, MCP_MAX_TOOLS_PER_TURN), reserved);
    const tools: AgentTool[] = [];
    for (const entry of entries.slice(0, MCP_MAX_TOOLS_PER_TURN)) {
      if (!routes.has(entry.exposedAs)) continue;
      tools.push({
        name: entry.exposedAs,
        description: `[${entry.serverName} — MCP] ${(entry.spec.description ?? entry.title).slice(0, 1_000)}`,
        parameters: cleanSchema(entry.spec.inputSchema),
        spends: entry.policy === 'ask',
      });
    }
    const servers = [...new Set(tools.map((tool) => routes.get(tool.name)!.serverName))];
    return { tools, routes, servers };
  }

  /**
   * One call, answered to the model — never thrown, the loop's convention.
   * A dropped connection is reconnected once; a 401 marks the server as
   * needing a person and says so.
   */
  async call(route: Route, args: unknown, signal: AbortSignal): Promise<ModelResult> {
    const attempt = async () => {
      const { client } = await this.client(route.serverId);
      return client.callTool(
        { name: route.tool, arguments: (args ?? {}) as Record<string, unknown> },
        { signal, timeout: CALL_TIMEOUT_MS },
      );
    };
    try {
      let result;
      try {
        result = await attempt();
      } catch (error) {
        if (signal.aborted || isUnauthorized(error)) throw error;
        await this.drop(route.serverId);
        result = await attempt();
      }
      return resultForModel(route.serverName, result);
    } catch (error) {
      if (isUnauthorized(error)) {
        await this.note(route.serverId, 'The server asked to be signed in again.');
        return {
          source: `mcp:${route.serverName}`,
          untrusted: true,
          error: `${route.serverName} needs the operator to sign in again (MCP panel → Authorize). Tell them; do not retry.`,
        };
      }
      return {
        source: `mcp:${route.serverName}`,
        untrusted: true,
        error: `${route.serverName} failed: ${describe(error)}`,
      };
    }
  }

  // ─── Connections ───────────────────────────────────────────────────────────

  private async client(id: string): Promise<Live> {
    const open = this.live.get(id);
    if (open) return open;
    const pending = this.open(await this.row(id));
    this.live.set(id, pending);
    pending.catch(() => this.live.delete(id));
    return pending;
  }

  private async open(row: ServerRow): Promise<Live> {
    const secrets = await this.secrets(row);
    const connected = await connect(row.url, {
      fetch: this.fetch,
      ...(row.auth === 'oauth' ? { authProvider: await this.provider(row) } : {}),
      ...(row.auth === 'headers' && secrets.headers ? { headers: secrets.headers } : {}),
      ...(row.transport === 'sse' ? { prefer: 'sse' as const } : {}),
      onToolsChanged: () => void this.reread(row.id),
    });
    connected.client.onclose = () => {
      this.live.delete(row.id);
    };
    return connected;
  }

  private async drop(id: string): Promise<void> {
    const open = this.live.get(id);
    this.live.delete(id);
    if (open) await open.then(({ client }) => client.close()).catch(() => undefined);
  }

  /** Connect, list, cache — and say how it went, in words the panel shows. */
  private async probe(id: string, options: { detectOAuth: boolean }): Promise<McpConnectOutcome> {
    const started = Date.now();
    await this.drop(id);
    try {
      const { client, transport } = await this.client(id);
      const tools = await listAllTools(client);
      const updated = await this.prisma.client.mcpServer.update({
        where: { id },
        data: { tools: tools as never, toolsAt: new Date(), transport, lastError: null },
      });
      return { kind: 'ready', server: await this.toDto(updated), latencyMs: Date.now() - started };
    } catch (error) {
      await this.drop(id);
      const row = await this.row(id);
      if (isUnauthorized(error) && (row.auth === 'oauth' || options.detectOAuth)) {
        const { authorizeUrl } = await this.authorize(id).catch((cause: unknown) => {
          throw new BadRequestException(
            `The server wants a sign-in, but its OAuth discovery failed: ${describe(cause)}. ` +
              'If it takes an API key instead, add it as a header.',
          );
        });
        await this.note(id, null);
        return { kind: 'needs_auth', server: await this.get(id), authorizeUrl };
      }
      const message = isUnauthorized(error)
        ? 'The server refused the credentials (401). Check the header value, or switch to OAuth.'
        : describe(error);
      await this.note(id, message);
      return { kind: 'error', server: await this.get(id), message };
    }
  }

  /** `tools/list_changed`: re-read, keeping the operator's choices. */
  private async reread(id: string): Promise<void> {
    try {
      const { client } = await this.client(id);
      const tools = await listAllTools(client);
      await this.prisma.client.mcpServer.update({ where: { id }, data: { tools: tools as never, toolsAt: new Date() } });
    } catch (error) {
      this.logger.warn(`Could not re-read the tools of MCP server ${id}: ${describe(error)}`);
    }
  }

  private async note(id: string, lastError: string | null): Promise<void> {
    await this.prisma.client.mcpServer.update({ where: { id }, data: { lastError } }).catch(() => undefined);
  }

  // ─── Secrets ───────────────────────────────────────────────────────────────

  private async provider(row: ServerRow, state?: string): Promise<LabOAuthProvider> {
    return new LabOAuthProvider({
      store: this.oauthStore(row.id),
      redirectUrl: this.redirectUri(),
      ...(state ? { state } : {}),
    });
  }

  /** The OAuth state, as JSON documents in the server's vault row. */
  private oauthStore(serverId: string): OAuthStore {
    return {
      read: async () => {
        const row = await this.row(serverId);
        const values = row.credentialId
          ? await this.credentials.resolve(row.credentialId, 'mcp-server', { renew: false }).catch(() => ({}))
          : {};
        const read = (key: string) => parse((values as Record<string, string>)[key]);
        const state: OAuthState = {};
        const clients = read('oauthClient');
        const tokens = read('oauthTokens');
        const discovery = read('oauthDiscovery');
        const verifier = (values as Record<string, string>)['oauthVerifier'];
        if (clients) state.clients = clients as OAuthState['clients'];
        if (tokens) state.tokens = tokens as OAuthState['tokens'];
        if (discovery) state.discovery = discovery as OAuthState['discovery'];
        if (verifier) state.verifier = verifier;
        return state;
      },
      write: async (patch) => {
        const secrets: Record<string, string> = {};
        const metadata: Record<string, string> = {};
        if ('clients' in patch) secrets['oauthClient'] = JSON.stringify(patch.clients ?? {});
        if ('tokens' in patch) secrets['oauthTokens'] = JSON.stringify(patch.tokens ?? {});
        if ('verifier' in patch) secrets['oauthVerifier'] = patch.verifier ?? '';
        if ('discovery' in patch) metadata['oauthDiscovery'] = JSON.stringify(patch.discovery ?? null);
        await this.writeSecrets(serverId, secrets, metadata);
      },
    };
  }

  private async secrets(row: ServerRow): Promise<{ headers?: Record<string, string> }> {
    if (!row.credentialId) return {};
    const values = await this.credentials
      .resolve(row.credentialId, 'mcp-server', { renew: false })
      .catch(() => ({}) as Record<string, string>);
    const headers = parse(values['headers']);
    return headers ? { headers: headers as Record<string, string> } : {};
  }

  /** Writes into the server's vault row, creating it the first time. */
  private async writeSecrets(
    serverId: string,
    secrets: Record<string, string>,
    metadata: Record<string, string> = {},
  ): Promise<void> {
    const row = await this.row(serverId);
    let credentialId = row.credentialId;
    if (!credentialId) {
      const created = await this.credentials.create({
        type: 'mcp-server',
        name: `mcp-${row.id}`,
        description: `Secrets for the MCP server "${row.name}". Managed from Nova's MCP panel.`,
        values: {},
      });
      credentialId = created.id;
      await this.prisma.client.mcpServer.update({ where: { id: serverId }, data: { credentialId } });
    }
    await this.credentials.annotate(credentialId, { secrets, metadata });
  }

  // ─── Rows ──────────────────────────────────────────────────────────────────

  private async row(id: string): Promise<ServerRow> {
    const row = await this.prisma.client.mcpServer.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('No such MCP server');
    return row;
  }

  private async toDto(row: ServerRow): Promise<McpServerDto> {
    const policy = policyOf(row);
    const secrets = row.auth === 'headers' ? await this.secrets(row) : {};
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      enabled: row.enabled,
      auth: row.auth as McpAuthMode,
      headerNames: Object.keys(secrets.headers ?? {}),
      status: statusOf(row),
      transport: row.transport,
      lastError: row.lastError,
      tools: toolsOf(row).map((tool) => ({
        ...tool,
        policy: effectivePolicy(tool, policy),
        exposedAs: exposedName(row.name, tool.name),
      })),
      toolsAt: row.toolsAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

function toolsOf(row: Pick<ServerRow, 'tools'>): McpCachedTool[] {
  if (!Array.isArray(row.tools)) return [];
  return row.tools.flatMap((entry) => {
    const parsed = mcpCachedToolSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function policyOf(row: Pick<ServerRow, 'toolPolicy'>): Record<string, McpToolPolicy> {
  const value = row.toolPolicy;
  if (typeof value !== 'object' || value === null) return {};
  const out: Record<string, McpToolPolicy> = {};
  for (const [name, policy] of Object.entries(value)) {
    if (policy === 'off' || policy === 'ask' || policy === 'auto') out[name] = policy;
  }
  return out;
}

function statusOf(row: ServerRow): McpServerStatus {
  if (!row.enabled) return 'disabled';
  if (row.lastError && /sign(ed)? in|authori[sz]e/i.test(row.lastError)) return 'needs_auth';
  if (row.lastError) return 'error';
  if (row.toolsAt) return 'ready';
  return row.auth === 'oauth' ? 'needs_auth' : 'unknown';
}

function parse(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** An error in the words the panel shows. The SSRF guard says it is the guard. */
function describe(error: unknown): string {
  if (error instanceof HttpBlockedError) {
    return (
      `${error.message}. The lab's SSRF guard refused it — a server on your own network needs its ` +
      'host in HTTP_ALLOWED_HOSTS.'
    );
  }
  const status = (error as { data?: { status?: number } })?.data?.status;
  const message = error instanceof Error ? error.message : String(error);
  return status ? `HTTP ${status}${message ? ` — ${message}` : ''}` : message;
}
