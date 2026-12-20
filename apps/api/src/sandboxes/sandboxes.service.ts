import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { CredentialsService } from '../credentials/credentials.service.js';
import { sandboxerBase, sandboxerToken } from './sandboxer.js';

/**
 * The Coding agents page's side of the sandboxer (docs/coding-agents.md):
 * listing the sandboxes, stopping and extending them, and the Codex
 * sign-in, whose auth.json goes straight into the vault and never to the
 * browser.
 */

export interface SandboxRow {
  id: string;
  running: boolean;
  exists: boolean;
  label: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  previewPort: number | null;
  previewPath: string | null;
  memoryMb: number | null;
}

@Injectable()
export class SandboxesService {
  constructor(private readonly credentials: CredentialsService) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const base = sandboxerBase();
    if (!base) throw new ServiceUnavailableException('The sandboxer is not configured on this lab (SANDBOXER_URL).');
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${sandboxerToken()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ServiceUnavailableException(`The sandboxer is not answering: ${(error as Error).message}`);
    }
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (response.status === 404) throw new NotFoundException(String(parsed['error'] ?? 'Not found'));
    if (!response.ok) throw new ServiceUnavailableException(String(parsed['error'] ?? `HTTP ${response.status}`));
    return parsed as T;
  }

  async status(): Promise<{ configured: boolean; ok: boolean; sandboxes: number; max: number | null; message: string | null }> {
    if (!sandboxerBase()) return { configured: false, ok: false, sandboxes: 0, max: null, message: 'SANDBOXER_URL is not set.' };
    try {
      const health = await this.call<{ sandboxes: number; max: number }>('GET', '/health');
      return { configured: true, ok: true, sandboxes: health.sandboxes, max: health.max, message: null };
    } catch (error) {
      return { configured: true, ok: false, sandboxes: 0, max: null, message: (error as Error).message };
    }
  }

  async list(): Promise<SandboxRow[]> {
    const body = await this.call<{ sandboxes: (SandboxRow & { previewKey?: unknown })[] }>('GET', '/sandboxes');
    // The key stays server-side except inside `previewPath`, which the page needs to open it.
    return body.sandboxes.map(({ previewKey: _key, ...row }) => row);
  }

  async files(id: string): Promise<{ path: string; size: number; modifiedAt: string }[]> {
    return (await this.call<{ files: { path: string; size: number; modifiedAt: string }[] }>('GET', `/sandboxes/${id}/tree`)).files;
  }

  async touch(id: string, hours: number): Promise<void> {
    await this.call('POST', `/sandboxes/${id}/touch`, { keepAliveMinutes: Math.round(hours * 60) });
  }

  async remove(id: string): Promise<void> {
    await this.call('DELETE', `/sandboxes/${id}`);
  }

  async startCodexLogin(): Promise<{ id: string }> {
    return this.call<{ id: string }>('POST', '/logins/codex');
  }

  /**
   * Where the device sign-in has got to. Once Codex has written auth.json it
   * is filed as a `codex` credential — replacing `credentialId`'s file when
   * the operator is re-signing an account — and the sign-in container ends.
   */
  async codexLoginStatus(id: string, credentialId?: string): Promise<{ url: string | null; code: string | null; done: boolean; failed: boolean; credentialId: string | null; account: string | null }> {
    const status = await this.call<{ url: string | null; code: string | null; done: boolean; failed: boolean; authJson: string | null; log: string }>('GET', `/logins/${id}`);
    if (!status.done || !status.authJson) {
      if (status.failed) await this.call('DELETE', `/logins/${id}`).catch(() => undefined);
      return { url: status.url, code: status.code, done: false, failed: status.failed, credentialId: null, account: null };
    }
    const saved = await this.storeCodex(status.authJson, credentialId);
    await this.call('DELETE', `/logins/${id}`).catch(() => undefined);
    return { url: status.url, code: status.code, done: true, failed: false, ...saved };
  }

  async endCodexLogin(id: string): Promise<void> {
    await this.call('DELETE', `/logins/${id}`).catch(() => undefined);
  }

  /** A pasted ~/.codex/auth.json, checked for the shape Codex writes before it is kept. */
  async importCodex(authJson: string, credentialId?: string): Promise<{ credentialId: string; account: string | null }> {
    return this.storeCodex(authJson, credentialId);
  }

  private async storeCodex(authJson: string, credentialId?: string): Promise<{ credentialId: string; account: string | null }> {
    const account = codexAccountOf(authJson);
    if (credentialId) {
      await this.credentials.update(credentialId, { values: { authJson } });
      return { credentialId, account };
    }
    const created = await this.credentials.create({ name: account ?? 'ChatGPT account', type: 'codex', values: { authJson } });
    return { credentialId: created.id, account };
  }
}

/**
 * The account an auth.json belongs to, from the id token's `email` claim —
 * read for its name only, never trusted for anything. Throws on a file that
 * is not a ChatGPT sign-in, so a pasted API key or a truncated file is
 * refused at the door rather than at the first run.
 */
export function codexAccountOf(authJson: string): string | null {
  let parsed: { tokens?: { id_token?: unknown; refresh_token?: unknown }; OPENAI_API_KEY?: unknown };
  try {
    parsed = JSON.parse(authJson) as typeof parsed;
  } catch {
    throw new BadRequestException('That is not auth.json — it is not even JSON.');
  }
  if (!parsed.tokens || typeof parsed.tokens.refresh_token !== 'string') {
    throw new BadRequestException('This auth.json has no ChatGPT sign-in in it (no refresh token). Run `codex login` and choose "Sign in with ChatGPT".');
  }
  const idToken = typeof parsed.tokens.id_token === 'string' ? parsed.tokens.id_token : '';
  const payload = idToken.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown };
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}
