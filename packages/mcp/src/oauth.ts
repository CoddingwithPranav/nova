import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';

/**
 * What an MCP server's OAuth grant keeps between requests.
 *
 * Client registrations and tokens are keyed by the authorization server's
 * issuer (SEP-2352): a server that moves its authorization server must not be
 * handed a client id another one issued. `_` is the key when the SDK gives no
 * issuer, which is the pre-discovery path.
 */
export interface OAuthState {
  clients?: Record<string, StoredOAuthClientInformation>;
  tokens?: Record<string, StoredOAuthTokens>;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
}

/** Where the state lives. The API's is the vault row; tests use memory. */
export interface OAuthStore {
  read(): Promise<OAuthState>;
  write(patch: Partial<OAuthState>): Promise<void>;
}

export interface LabOAuthProviderOptions {
  store: OAuthStore;
  /** `<API_PUBLIC_URL>/mcp/oauth/callback`. */
  redirectUrl: string;
  /**
   * The CSRF value for this authorization. Minted by the caller, which binds
   * it to the server id before the redirect and checks it on the callback —
   * the SDK puts it on the URL but does not validate it.
   */
  state?: string;
}

const NO_ISSUER = '_';

/**
 * The lab as an OAuth client of an MCP server's authorization server.
 *
 * `redirectToAuthorization` does not redirect anything — the API is a server
 * and the person is on the dashboard — it keeps the URL so the route can hand
 * it to the panel, which opens it in a popup.
 */
export class LabOAuthProvider implements OAuthClientProvider {
  authorizeUrl: URL | null = null;

  constructor(private readonly options: LabOAuthProviderOptions) {}

  get redirectUrl(): string {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Home Lab — Nova',
      redirect_uris: [this.options.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      // A confidential web server's callback, not a loopback — the SDK's
      // heuristic would guess from the URL, and a laptop's localhost URL
      // would make it guess `native`.
      application_type: 'web',
    } as OAuthClientMetadata;
  }

  state(): string {
    return this.options.state ?? '';
  }

  async clientInformation(ctx?: OAuthClientInformationContext) {
    const { clients } = await this.options.store.read();
    return clients?.[ctx?.issuer ?? NO_ISSUER];
  }

  async saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext) {
    const { clients } = await this.options.store.read();
    await this.options.store.write({ clients: { ...clients, [ctx?.issuer ?? NO_ISSUER]: info } });
  }

  async tokens(ctx?: OAuthClientInformationContext) {
    const { tokens } = await this.options.store.read();
    return tokens?.[ctx?.issuer ?? NO_ISSUER] ?? (ctx?.issuer ? undefined : firstOf(tokens));
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext) {
    const stored = (await this.options.store.read()).tokens;
    await this.options.store.write({ tokens: { ...stored, [ctx?.issuer ?? NO_ISSUER]: tokens } });
  }

  redirectToAuthorization(url: URL): void {
    this.authorizeUrl = url;
  }

  async saveCodeVerifier(verifier: string) {
    await this.options.store.write({ verifier });
  }

  async codeVerifier(): Promise<string> {
    const { verifier } = await this.options.store.read();
    if (!verifier) throw new Error('No authorization is in progress for this server. Press Authorize again.');
    return verifier;
  }

  async saveDiscoveryState(discovery: OAuthDiscoveryState) {
    await this.options.store.write({ discovery });
  }

  async discoveryState() {
    return (await this.options.store.read()).discovery;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    const patch: Partial<OAuthState> = {};
    if (scope === 'all' || scope === 'client') patch.clients = {};
    if (scope === 'all' || scope === 'tokens') patch.tokens = {};
    if (scope === 'all' || scope === 'verifier') patch.verifier = '';
    if (scope === 'all' || scope === 'discovery') patch.discovery = undefined as never;
    await this.options.store.write(patch);
  }
}

function firstOf<T>(map: Record<string, T> | undefined): T | undefined {
  return map ? Object.values(map)[0] : undefined;
}
